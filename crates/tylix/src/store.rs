//! The app's store (`STORE_DRIVER`), as `@tylix/core`'s `getStore()`:
//! counters and values for rate limits and the cache, shared by every
//! process. The database driver (the default) uses the same table,
//! statements and key prefix as Node, so a Node and a Rust server on one
//! database count the same login failures.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::Value;
use tokio::sync::OnceCell;
use tylix_core::Env;
use tylix_core::time::now_ms;
use tylix_db::{Db, DbError, Dialect};

const TABLE: &str = "tylix_store";
const EVENTS: &str = "tylix_events";
const MAX_MEMORY_KEYS: usize = 100_000;

#[derive(Debug)]
enum Driver {
    Database { db: Db, ready: OnceCell<()> },
    Memory(Mutex<HashMap<String, (i64, Option<i64>)>>),
}

/// The app's store. Cheap to clone.
#[derive(Debug, Clone)]
pub struct Store {
    driver: Arc<Driver>,
    prefix: String,
}

/// The default `STORE_PREFIX`: the app name, lowercased, with runs of
/// other characters turned into `-`, then `:`.
pub fn default_prefix(app_name: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for c in app_name.to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
            dash = false;
        } else if !dash {
            out.push('-');
            dash = true;
        }
    }
    out.push(':');
    out
}

impl Store {
    /// The store `.env` picks: `STORE_DRIVER` (`database` by default, or
    /// `memory`) and `STORE_PREFIX`. Redis is not available in Rust yet.
    pub fn from_env(env: &Env, db: Option<&Db>) -> Result<Self, String> {
        let prefix = env
            .get("STORE_PREFIX")
            .unwrap_or_else(|| default_prefix(&env.get_non_empty("APP_NAME").unwrap_or_else(|| "Tylix".into())));
        let driver = env.get_non_empty("STORE_DRIVER").unwrap_or_else(|| "database".into());
        match (driver.as_str(), db) {
            ("memory", _) => Ok(Self::memory(prefix)),
            ("database", Some(db)) => Ok(Self::database(db.clone(), prefix)),
            ("database", None) => Err("STORE_DRIVER=database needs the app's database.".into()),
            ("redis", _) => {
                Err("STORE_DRIVER=redis isn't supported by the Rust backend yet: use database or memory.".into())
            }
            (other, _) => Err(format!(
                "Unknown store driver \"{other}\": use memory, database or redis."
            )),
        }
    }

    pub fn memory(prefix: impl Into<String>) -> Self {
        Self {
            driver: Arc::new(Driver::Memory(Mutex::new(HashMap::new()))),
            prefix: prefix.into(),
        }
    }

    pub fn database(db: Db, prefix: impl Into<String>) -> Self {
        Self {
            driver: Arc::new(Driver::Database {
                db,
                ready: OnceCell::new(),
            }),
            prefix: prefix.into(),
        }
    }

    // The tables, created on first use with Node's definitions.
    async fn setup(db: &Db, ready: &OnceCell<()>) -> Result<(), DbError> {
        ready
            .get_or_try_init(|| async {
                let q = |n: &str| db.quote(n);
                let (bigint, increments) = match db.dialect() {
                    Dialect::Sqlite => ("INTEGER", "INTEGER PRIMARY KEY AUTOINCREMENT"),
                };
                db.run(
                    &format!(
                        "CREATE TABLE IF NOT EXISTS {} ({} TEXT PRIMARY KEY, {} TEXT, {} {bigint})",
                        q(TABLE),
                        q("key"),
                        q("value"),
                        q("expires_at")
                    ),
                    &[],
                )
                .await?;
                db.run(
                    &format!(
                        "CREATE TABLE IF NOT EXISTS {} ({} {increments}, {} TEXT, {} TEXT, {} {bigint})",
                        q(EVENTS),
                        q("id"),
                        q("channel"),
                        q("message"),
                        q("created_at")
                    ),
                    &[],
                )
                .await?;
                Ok(())
            })
            .await
            .map(|_| ())
    }

    /// The value under `key`, or `None` (missing or expired).
    pub async fn get(&self, key: &str) -> Result<Option<Value>, DbError> {
        let key = format!("{}{key}", self.prefix);
        match &*self.driver {
            Driver::Memory(map) => {
                let mut map = map.lock().expect("store lock");
                match map.get(&key) {
                    Some((_, Some(exp))) if *exp <= now_ms() => {
                        map.remove(&key);
                        Ok(None)
                    }
                    Some((value, _)) => Ok(Some(Value::from(*value))),
                    None => Ok(None),
                }
            }
            Driver::Database { db, ready } => {
                Self::setup(db, ready).await?;
                let q = |n: &str| db.quote(n);
                let row = db
                    .get(
                        &format!(
                            "SELECT {}, {} FROM {} WHERE {} = ?",
                            q("value"),
                            q("expires_at"),
                            q(TABLE),
                            q("key")
                        ),
                        &[Value::from(key.as_str())],
                    )
                    .await?;
                let Some(row) = row else { return Ok(None) };
                let expired = row
                    .get("expires_at")
                    .and_then(Value::as_i64)
                    .is_some_and(|exp| exp <= now_ms());
                if expired {
                    db.run(
                        &format!("DELETE FROM {} WHERE {} = ?", q(TABLE), q("key")),
                        &[Value::from(key.as_str())],
                    )
                    .await?;
                    return Ok(None);
                }
                Ok(row
                    .get("value")
                    .and_then(Value::as_str)
                    .and_then(|v| serde_json::from_str(v).ok()))
            }
        }
    }

    /// Adds `by` to the counter under `key` and returns the new count. A
    /// new (or expired) counter starts at `by` and expires in `ttl_ms`.
    pub async fn increment(&self, key: &str, by: i64, ttl_ms: Option<i64>) -> Result<i64, DbError> {
        let key = format!("{}{key}", self.prefix);
        let now = now_ms();
        let fresh_expiry = ttl_ms.filter(|t| *t > 0).map(|t| now + t);
        match &*self.driver {
            Driver::Memory(map) => {
                let mut map = map.lock().expect("store lock");
                if map.len() >= MAX_MEMORY_KEYS {
                    map.retain(|_, (_, exp)| exp.is_none_or(|e| e > now));
                }
                let entry = map.entry(key).or_insert((0, fresh_expiry));
                if entry.1.is_some_and(|e| e <= now) {
                    *entry = (0, fresh_expiry);
                }
                entry.0 += by;
                Ok(entry.0)
            }
            Driver::Database { db, ready } => {
                Self::setup(db, ready).await?;
                let q = |n: &str| db.quote(n);
                // Node's statement: one upsert, so concurrent increments
                // from any process are counted exactly.
                let expired = format!(
                    "{t}.{e} IS NOT NULL AND {t}.{e} <= ?",
                    t = q(TABLE),
                    e = q("expires_at")
                );
                let sql = format!(
                    "INSERT INTO {t} ({k}, {v}, {e}) VALUES (?, ?, ?) ON CONFLICT ({k}) DO UPDATE SET {v} = CASE WHEN {expired} THEN ? ELSE CAST(CAST({t}.{v} AS INTEGER) + CAST(? AS INTEGER) AS TEXT) END, {e} = CASE WHEN {expired} THEN ? ELSE {t}.{e} END RETURNING {v}",
                    t = q(TABLE),
                    k = q("key"),
                    v = q("value"),
                    e = q("expires_at"),
                );
                let expiry = fresh_expiry.map_or(Value::Null, Value::from);
                let row = db
                    .get(
                        &sql,
                        &[
                            Value::from(key),
                            Value::from(by.to_string()),
                            expiry.clone(),
                            Value::from(now),
                            Value::from(by.to_string()),
                            Value::from(by),
                            Value::from(now),
                            expiry,
                        ],
                    )
                    .await?;
                Ok(row
                    .and_then(|r| r.get("value").cloned())
                    .and_then(|v| match v {
                        Value::String(s) => s.parse().ok(),
                        Value::Number(n) => n.as_i64(),
                        _ => None,
                    })
                    .unwrap_or(by))
            }
        }
    }

    pub async fn delete(&self, key: &str) -> Result<(), DbError> {
        let key = format!("{}{key}", self.prefix);
        match &*self.driver {
            Driver::Memory(map) => {
                map.lock().expect("store lock").remove(&key);
                Ok(())
            }
            Driver::Database { db, ready } => {
                Self::setup(db, ready).await?;
                db.run(
                    &format!("DELETE FROM {} WHERE {} = ?", db.quote(TABLE), db.quote("key")),
                    &[Value::from(key)],
                )
                .await
                .map(|_| ())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefix_like_node() {
        assert_eq!(default_prefix("Tylix"), "tylix:");
        assert_eq!(default_prefix("My Cool App!"), "my-cool-app-:");
    }

    #[tokio::test]
    async fn counters_expire() {
        for store in [
            Store::memory("t:"),
            Store::database(Db::sqlite(std::path::Path::new(":memory:")).unwrap(), "t:"),
        ] {
            assert_eq!(store.increment("a", 1, Some(60_000)).await.unwrap(), 1);
            assert_eq!(store.increment("a", 2, Some(60_000)).await.unwrap(), 3);
            assert_eq!(store.get("a").await.unwrap(), Some(Value::from(3)));
            assert_eq!(store.increment("b", 1, Some(1)).await.unwrap(), 1);
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            assert_eq!(store.increment("b", 1, Some(60_000)).await.unwrap(), 1);
            store.delete("a").await.unwrap();
            assert_eq!(store.get("a").await.unwrap(), None);
        }
    }
}
