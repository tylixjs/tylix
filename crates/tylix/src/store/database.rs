//! STORE_DRIVER=database (`createDatabaseStore`): values in `tylix_store`,
//! messages in `tylix_events`, which subscribers poll every 250 ms. Same
//! tables, statements and value encoding (JSON text) as Node.

use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tokio::sync::{Mutex, OnceCell};
use tylix_core::time::now_ms;
use tylix_db::{Db, Dialect, as_i64};

use super::{Hub, StoreError, Subscription};

const STORE: &str = "tylix_store";
const EVENTS: &str = "tylix_events";
const EVENT_TTL_MS: i64 = 60_000;
const POLL: Duration = Duration::from_millis(250);

#[derive(Debug)]
pub(crate) struct DatabaseStore {
    db: Db,
    ready: OnceCell<()>,
    hub: Arc<Hub>,
    poller: Mutex<bool>,
    published: std::sync::atomic::AtomicU64,
}

impl DatabaseStore {
    pub(crate) fn new(db: Db) -> Self {
        Self {
            db,
            ready: OnceCell::new(),
            hub: Arc::new(Hub::default()),
            poller: Mutex::new(false),
            published: Default::default(),
        }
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
                self.db
                    .run(
                        &format!(
                            "CREATE TABLE IF NOT EXISTS {} ({} {key_type} PRIMARY KEY, {} {text}, {} {bigint})",
                            q(STORE),
                            q("key"),
                            q("value"),
                            q("expires_at")
                        ),
                        &[],
                    )
                    .await?;
                self.db
                    .run(
                        &format!(
                            "CREATE TABLE IF NOT EXISTS {} ({} {increments}, {} {key_type}, {} {text}, {} {bigint})",
                            q(EVENTS),
                            q("id"),
                            q("channel"),
                            q("message"),
                            q("created_at")
                        ),
                        &[],
                    )
                    .await?;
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
        self.setup().await?;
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
            .await?;
        let Some(row) = row else { return Ok(None) };
        if Self::expired(&row) {
            self.delete(key).await?;
            return Ok(None);
        }
        Ok(row
            .get("value")
            .and_then(Value::as_str)
            .and_then(|v| serde_json::from_str(v).ok()))
    }

    pub(crate) async fn set(&self, key: &str, value: &Value, ttl_ms: Option<i64>) -> Result<(), StoreError> {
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
        Ok(())
    }

    pub(crate) async fn delete(&self, key: &str) -> Result<(), StoreError> {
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
        self.setup().await?;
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
