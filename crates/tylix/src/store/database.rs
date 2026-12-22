//! STORE_DRIVER=database (`createDatabaseStore`): values in `tylix_store`,
//! messages in `tylix_events`, which subscribers poll every 250 ms. Same
//! tables, indexes, statements and value encoding (JSON text) as Node;
//! expired values are swept at most once a minute, after a write.
//!
//! On a read-only database (`TYLIX_DB_READ_ONLY=1`) nothing is written to
//! the tables: writes, counters and messages stay in this process's memory,
//! and `get` looks there first, then in the table (as in Node).

use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;

use serde_json::Value;
use tokio::sync::{Mutex, OnceCell};
use tylix_core::time::now_ms;
use tylix_db::{Db, DbError, Dialect, as_i64};

use super::memory::MemoryStore;
use super::{Hub, StoreError, Subscription};

const STORE: &str = "tylix_store";
const EVENTS: &str = "tylix_events";
const EVENT_TTL_MS: i64 = 60_000;
const POLL: Duration = Duration::from_millis(250);
/// Expired values are deleted at most this often per process, after a
/// write, in the background (as in Node). Without it, keys nobody reads
/// again (a rate limit's window for one IP) would stay forever.
const SWEEP_EVERY_MS: i64 = 60_000;
/// (table, index, column): created with the tables, with Node's names.
const INDEXES: [(&str, &str, &str); 2] = [
    (STORE, "tylix_store_expires_at", "expires_at"),
    (EVENTS, "tylix_events_created_at", "created_at"),
];

/// Several processes start at once and race to create the same table or
/// index; the loser gets "already exists" (PostgreSQL: a duplicate key in
/// its catalog). The object is there, which is all that's needed.
fn already_exists(err: &DbError) -> bool {
    let m = err.message().to_ascii_lowercase();
    m.contains("already exists") || m.contains("duplicate key name") || err.is_unique_violation()
}

async fn create_if_missing(db: &Db, sql: &str) -> Result<(), StoreError> {
    match db.run(sql, &[]).await {
        Ok(_) => Ok(()),
        Err(err) if already_exists(&err) => Ok(()),
        Err(err) => Err(err.into()),
    }
}

#[derive(Debug)]
pub(crate) struct DatabaseStore {
    db: Db,
    ready: OnceCell<()>,
    hub: Arc<Hub>,
    poller: Mutex<bool>,
    published: std::sync::atomic::AtomicU64,
    last_sweep: AtomicI64,
    sweep_every_ms: i64,
    /// Set when the database is read-only.
    local: Option<MemoryStore>,
}

impl DatabaseStore {
    pub(crate) fn new(db: Db) -> Self {
        Self {
            local: db.is_read_only().then(MemoryStore::default),
            db,
            ready: OnceCell::new(),
            hub: Arc::new(Hub::default()),
            poller: Mutex::new(false),
            published: Default::default(),
            last_sweep: AtomicI64::new(now_ms()),
            sweep_every_ms: SWEEP_EVERY_MS,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_sweep_every(mut self, ms: i64) -> Self {
        self.sweep_every_ms = ms;
        self
    }

    fn sweep_sql(&self) -> String {
        format!(
            "DELETE FROM {t} WHERE {e} IS NOT NULL AND {e} <= ?",
            t = self.q(STORE),
            e = self.q("expires_at")
        )
    }

    /// Deletes every expired value now; returns how many. Also runs on its
    /// own, at most once a minute, after writes.
    pub(crate) async fn sweep(&self) -> Result<u64, StoreError> {
        if self.local.is_some() {
            return Ok(0);
        }
        self.setup().await?;
        self.last_sweep.store(now_ms(), Ordering::Relaxed);
        Ok(self.db.run(&self.sweep_sql(), &[Value::from(now_ms())]).await?.changes)
    }

    /// Starts a sweep in the background when the last one is old enough;
    /// the write that calls this doesn't wait for it.
    fn maybe_sweep(&self) {
        let now = now_ms();
        let last = self.last_sweep.load(Ordering::Relaxed);
        if now - last < self.sweep_every_ms
            || self
                .last_sweep
                .compare_exchange(last, now, Ordering::Relaxed, Ordering::Relaxed)
                .is_err()
        {
            return;
        }
        let db = self.db.clone();
        let sql = self.sweep_sql();
        tokio::spawn(async move {
            // The database briefly unavailable: the next sweep catches up.
            let _ = db.run(&sql, &[Value::from(now_ms())]).await;
        });
    }

    async fn ensure_index(&self, table: &str, name: &str, column: &str) -> Result<(), StoreError> {
        let q = |n: &str| self.q(n);
        if self.db.dialect().is_mysql() {
            // MySQL has no CREATE INDEX IF NOT EXISTS (MariaDB does).
            let row = self
                .db
                .get(
                    "SELECT COUNT(*) AS n FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?",
                    &[Value::from(table), Value::from(name)],
                )
                .await?;
            if row.and_then(|r| r.get("n").and_then(as_i64)).unwrap_or(0) > 0 {
                return Ok(());
            }
            return create_if_missing(
                &self.db,
                &format!("CREATE INDEX {} ON {} ({})", q(name), q(table), q(column)),
            )
            .await;
        }
        create_if_missing(
            &self.db,
            &format!("CREATE INDEX IF NOT EXISTS {} ON {} ({})", q(name), q(table), q(column)),
        )
        .await
    }

    fn q(&self, name: &str) -> String {
        self.db.quote(name)
    }

    // The tables, created on first use with Node's definitions.
    async fn setup(&self) -> Result<(), StoreError> {
        self.ready
            .get_or_try_init(|| async {
                let dialect = self.db.dialect();
                let bigint = if dialect == Dialect::Sqlite {
                    "INTEGER"
                } else {
                    "BIGINT"
                };
                let key_type = if dialect.is_mysql() { "VARCHAR(255)" } else { "TEXT" };
                let text = if dialect.is_mysql() { "MEDIUMTEXT" } else { "TEXT" };
                let increments = match dialect {
                    Dialect::Sqlite => "INTEGER PRIMARY KEY AUTOINCREMENT",
                    Dialect::Mysql | Dialect::Mariadb => "INT AUTO_INCREMENT PRIMARY KEY",
                    Dialect::Postgres | Dialect::Cockroach => "SERIAL PRIMARY KEY",
                };
                let q = |n: &str| self.q(n);
                create_if_missing(
                    &self.db,
                    &format!(
                        "CREATE TABLE IF NOT EXISTS {} ({} {key_type} PRIMARY KEY, {} {text}, {} {bigint})",
                        q(STORE),
                        q("key"),
                        q("value"),
                        q("expires_at")
                    ),
                )
                .await?;
                create_if_missing(
                    &self.db,
                    &format!(
                        "CREATE TABLE IF NOT EXISTS {} ({} {increments}, {} {key_type}, {} {text}, {} {bigint})",
                        q(EVENTS),
                        q("id"),
                        q("channel"),
                        q("message"),
                        q("created_at")
                    ),
                )
                .await?;
                for (table, name, column) in INDEXES {
                    self.ensure_index(table, name, column).await?;
                }
                Ok::<(), StoreError>(())
            })
            .await
            .map(|_| ())
    }

    fn expired(row: &tylix_db::Row) -> bool {
        row.get("expires_at")
            .and_then(as_i64)
            .is_some_and(|exp| exp <= now_ms())
    }

    pub(crate) async fn get(&self, key: &str) -> Result<Option<Value>, StoreError> {
        match &self.local {
            None => self.setup().await?,
            Some(local) => {
                if let Some(value) = local.get(key) {
                    return Ok(Some(value));
                }
            }
        }
        let q = |n: &str| self.q(n);
        let row = self
            .db
            .get(
                &format!(
                    "SELECT {}, {} FROM {} WHERE {} = ?",
                    q("value"),
                    q("expires_at"),
                    q(STORE),
                    q("key")
                ),
                &[Value::from(key)],
            )
            .await;
        let row = match row {
            // Nothing was ever stored, and a read-only app can't make the table.
            Err(err) if self.local.is_some() && err.is_missing_table() => return Ok(None),
            row => row?,
        };
        let Some(row) = row else { return Ok(None) };
        if Self::expired(&row) {
            if self.local.is_none() {
                self.delete(key).await?;
            }
            return Ok(None);
        }
        Ok(row
            .get("value")
            .and_then(Value::as_str)
            .and_then(|v| serde_json::from_str(v).ok()))
    }

    pub(crate) async fn set(&self, key: &str, value: &Value, ttl_ms: Option<i64>) -> Result<(), StoreError> {
        if let Some(local) = &self.local {
            local.set(key, value.clone(), ttl_ms);
            return Ok(());
        }
        self.setup().await?;
        let q = |n: &str| self.q(n);
        let expires = ttl_ms.map_or(Value::Null, |t| Value::from(now_ms() + t));
        let params = [Value::from(key), Value::from(value.to_string()), expires];
        if self.db.dialect().is_mysql() {
            self.db
                .run(
                    &format!(
                        "INSERT INTO {t} ({k}, {v}, {e}) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE {v} = VALUES({v}), {e} = VALUES({e})",
                        t = q(STORE),
                        k = q("key"),
                        v = q("value"),
                        e = q("expires_at")
                    ),
                    &params,
                )
                .await?;
        } else {
            self.db
                .get(
                    &format!(
                        "INSERT INTO {t} ({k}, {v}, {e}) VALUES (?, ?, ?) ON CONFLICT ({k}) DO UPDATE SET {v} = excluded.{v}, {e} = excluded.{e} RETURNING {k}",
                        t = q(STORE),
                        k = q("key"),
                        v = q("value"),
                        e = q("expires_at")
                    ),
                    &params,
                )
                .await?;
        }
        self.maybe_sweep();
        Ok(())
    }

    pub(crate) async fn delete(&self, key: &str) -> Result<(), StoreError> {
        if let Some(local) = &self.local {
            local.delete(key);
            return Ok(());
        }
        self.setup().await?;
        self.db
            .run(
                &format!("DELETE FROM {} WHERE {} = ?", self.q(STORE), self.q("key")),
                &[Value::from(key)],
            )
            .await?;
        Ok(())
    }

    pub(crate) async fn delete_prefix(&self, prefix: &str) -> Result<u64, StoreError> {
        if let Some(local) = &self.local {
            return Ok(local.delete_prefix(prefix));
        }
        self.setup().await?;
        // "!" escapes LIKE wildcards: a backslash would itself need
        // escaping on MySQL.
        let mut pattern = String::new();
        for c in prefix.chars() {
            if matches!(c, '!' | '%' | '_') {
                pattern.push('!');
            }
            pattern.push(c);
        }
        pattern.push('%');
        let done = self
            .db
            .run(
                &format!(
                    "DELETE FROM {} WHERE {} LIKE ? ESCAPE '!'",
                    self.q(STORE),
                    self.q("key")
                ),
                &[Value::from(pattern)],
            )
            .await?;
        Ok(done.changes)
    }

    pub(crate) async fn increment(&self, key: &str, by: i64, ttl_ms: Option<i64>) -> Result<i64, StoreError> {
        if let Some(local) = &self.local {
            return Ok(local.increment(key, by, ttl_ms));
        }
        self.setup().await?;
        self.maybe_sweep();
        let q = |n: &str| self.q(n);
        let now = now_ms();
        let fresh = ttl_ms.map_or(Value::Null, |t| Value::from(now + t));
        if self.db.dialect().is_mysql() {
            // MySQL: the stored count is exact; the returned one can be
            // off by concurrent increments (as in Node).
            self.db
                .run(
                    &format!(
                        "INSERT INTO {t} ({k}, {v}, {e}) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE {v} = IF({e} IS NOT NULL AND {e} <= ?, ?, CAST({v} AS SIGNED) + ?), {e} = IF({e} IS NOT NULL AND {e} <= ?, ?, {e})",
                        t = q(STORE),
                        k = q("key"),
                        v = q("value"),
                        e = q("expires_at")
                    ),
                    &[
                        Value::from(key),
                        Value::from(by.to_string()),
                        fresh.clone(),
                        Value::from(now),
                        Value::from(by.to_string()),
                        Value::from(by),
                        Value::from(now),
                        fresh,
                    ],
                )
                .await?;
            let row = self
                .db
                .get(
                    &format!("SELECT {} FROM {} WHERE {} = ?", q("value"), q(STORE), q("key")),
                    &[Value::from(key)],
                )
                .await?;
            return Ok(row.and_then(|r| r.get("value").and_then(as_i64)).unwrap_or(by));
        }
        let expired = format!(
            "{t}.{e} IS NOT NULL AND {t}.{e} <= ?",
            t = q(STORE),
            e = q("expires_at")
        );
        let row = self
            .db
            .get(
                &format!(
                    "INSERT INTO {t} ({k}, {v}, {e}) VALUES (?, ?, ?) ON CONFLICT ({k}) DO UPDATE SET {v} = CASE WHEN {expired} THEN ? ELSE CAST(CAST({t}.{v} AS INTEGER) + CAST(? AS INTEGER) AS TEXT) END, {e} = CASE WHEN {expired} THEN ? ELSE {t}.{e} END RETURNING {v}",
                    t = q(STORE),
                    k = q("key"),
                    v = q("value"),
                    e = q("expires_at"),
                ),
                &[
                    Value::from(key),
                    Value::from(by.to_string()),
                    fresh.clone(),
                    Value::from(now),
                    Value::from(by.to_string()),
                    Value::from(by),
                    Value::from(now),
                    fresh,
                ],
            )
            .await?;
        Ok(row.and_then(|r| r.get("value").and_then(as_i64)).unwrap_or(by))
    }

    pub(crate) async fn publish(&self, channel: &str, message: &Value) -> Result<(), StoreError> {
        if let Some(local) = &self.local {
            local.publish(channel, message);
            return Ok(());
        }
        self.setup().await?;
        let q = |n: &str| self.q(n);
        self.db
            .run(
                &format!(
                    "INSERT INTO {} ({}, {}, {}) VALUES (?, ?, ?)",
                    q(EVENTS),
                    q("channel"),
                    q("message"),
                    q("created_at")
                ),
                &[
                    Value::from(channel),
                    Value::from(message.to_string()),
                    Value::from(now_ms()),
                ],
            )
            .await?;
        let count = self.published.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
        if count.is_multiple_of(100) {
            self.db
                .run(
                    &format!("DELETE FROM {} WHERE {} < ?", q(EVENTS), q("created_at")),
                    &[Value::from(now_ms() - EVENT_TTL_MS)],
                )
                .await?;
        }
        Ok(())
    }

    async fn last_id(&self) -> Result<i64, StoreError> {
        let row = self
            .db
            .get(
                &format!(
                    "SELECT MAX({}) AS {} FROM {}",
                    self.q("id"),
                    self.q("last"),
                    self.q(EVENTS)
                ),
                &[],
            )
            .await?;
        Ok(row.and_then(|r| r.get("last").and_then(as_i64)).unwrap_or(0))
    }

    pub(crate) async fn subscribe(&self, channel: &str) -> Result<Subscription, StoreError> {
        if let Some(local) = &self.local {
            return Ok(local.subscribe(channel));
        }
        self.setup().await?;
        let subscription = self.hub.add(channel);
        let mut started = self.poller.lock().await;
        if !*started {
            // Start from the newest message: only new ones arrive.
            let mut last = self.last_id().await?;
            *started = true;
            let db = self.db.clone();
            let hub = self.hub.clone();
            let sql = format!(
                "SELECT {i}, {c}, {m} FROM {t} WHERE {i} > ? ORDER BY {i} LIMIT 500",
                i = db.quote("id"),
                c = db.quote("channel"),
                m = db.quote("message"),
                t = db.quote(EVENTS)
            );
            let weak = Arc::downgrade(&hub);
            drop(hub);
            tokio::spawn(async move {
                let mut tick = tokio::time::interval(POLL);
                tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                loop {
                    tick.tick().await;
                    let Some(hub) = weak.upgrade() else { return };
                    // The database briefly unavailable: try again next tick.
                    let Ok(rows) = db.all(&sql, &[Value::from(last)]).await else {
                        continue;
                    };
                    for row in rows {
                        if let Some(id) = row.get("id").and_then(as_i64) {
                            last = id;
                        }
                        let Some(channel) = row.get("channel").and_then(Value::as_str) else {
                            continue;
                        };
                        if !hub.has(channel) {
                            continue;
                        }
                        if let Some(message) = row
                            .get("message")
                            .and_then(Value::as_str)
                            .and_then(|m| serde_json::from_str::<Value>(m).ok())
                        {
                            hub.deliver(channel, &message);
                        }
                    }
                }
            });
        }
        Ok(subscription)
    }
}
