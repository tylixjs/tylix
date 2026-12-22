//! The app's store (`STORE_DRIVER`), as `@tylix/core`'s `getStore()`: a
//! key-value store with expiry, atomic counters and messages, shared by
//! every process of the app (except the memory driver). Rate limits, the
//! [cache](crate::cache) and [channel](crate::channels) broadcasts use it.
//!
//! | `STORE_DRIVER` | |
//! |---|---|
//! | `database` (default) | the app's database: tables `tylix_store` and `tylix_events`, created on first use with Node's definitions |
//! | `redis` | Redis at `REDIS_URL` (default `redis://127.0.0.1:6379`) |
//! | `memory` | this process only |
//!
//! Every driver uses Node's keys (`STORE_PREFIX`, default the app name),
//! values (JSON text), statements and Redis script, so a Node and a Rust
//! server on one store count the same login failures, share one cache and
//! see each other's messages.

mod database;
mod listen;
mod memory;
mod redis;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::Value;
use tokio::sync::mpsc;
use tylix_core::Env;
use tylix_db::{Db, DbError};

/// A store failure (the database or Redis).
#[derive(Debug, Clone)]
pub struct StoreError(pub String);

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Store error: {}", self.0)
    }
}

impl std::error::Error for StoreError {}

impl From<DbError> for StoreError {
    fn from(err: DbError) -> Self {
        StoreError(err.message().to_string())
    }
}

impl From<StoreError> for DbError {
    fn from(err: StoreError) -> Self {
        DbError::new(err.0)
    }
}

#[derive(Debug)]
enum Driver {
    Memory(memory::MemoryStore),
    Database(database::DatabaseStore),
    Redis(redis::RedisStore),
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

/// Messages on one channel, from [`Store::subscribe`]. Dropping it
/// unsubscribes.
#[derive(Debug)]
pub struct Subscription {
    receiver: mpsc::UnboundedReceiver<Value>,
    _guard: SubscriptionGuard,
}

impl Subscription {
    /// The next message (`None` once the store is gone).
    pub async fn recv(&mut self) -> Option<Value> {
        self.receiver.recv().await
    }
}

#[derive(Debug)]
struct SubscriptionGuard {
    hub: Arc<Hub>,
    channel: String,
    id: u64,
}

impl Drop for SubscriptionGuard {
    fn drop(&mut self) {
        self.hub.remove(&self.channel, self.id);
    }
}

/// A subscriber's id and the sender its messages go to.
type Subscriber = (u64, mpsc::UnboundedSender<Value>);

/// The subscribers of this process, by channel (full key, prefix included).
#[derive(Debug, Default)]
pub(crate) struct Hub {
    next: AtomicU64,
    channels: Mutex<HashMap<String, Vec<Subscriber>>>,
}

impl Hub {
    fn add(self: &Arc<Self>, channel: &str) -> Subscription {
        let (tx, rx) = mpsc::unbounded_channel();
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        self.channels
            .lock()
            .expect("store hub")
            .entry(channel.to_string())
            .or_default()
            .push((id, tx));
        Subscription {
            receiver: rx,
            _guard: SubscriptionGuard {
                hub: self.clone(),
                channel: channel.to_string(),
                id,
            },
        }
    }

    fn remove(&self, channel: &str, id: u64) {
        let mut channels = self.channels.lock().expect("store hub");
        if let Some(list) = channels.get_mut(channel) {
            list.retain(|(i, _)| *i != id);
            if list.is_empty() {
                channels.remove(channel);
            }
        }
    }

    /// Hands a message to this process's subscribers of `channel`.
    pub(crate) fn deliver(&self, channel: &str, message: &Value) {
        let mut channels = self.channels.lock().expect("store hub");
        if let Some(list) = channels.get_mut(channel) {
            list.retain(|(_, tx)| tx.send(message.clone()).is_ok());
        }
    }

    pub(crate) fn has(&self, channel: &str) -> bool {
        self.channels.lock().expect("store hub").contains_key(channel)
    }
}

impl Store {
    /// The store the settings pick: `STORE_DRIVER` (`database` by default,
    /// `memory` or `redis`), `STORE_PREFIX` and `REDIS_URL`.
    pub fn from_env(env: &Env, db: Option<&Db>) -> Result<Self, String> {
        let prefix = env
            .get("STORE_PREFIX")
            .unwrap_or_else(|| default_prefix(&env.get_non_empty("APP_NAME").unwrap_or_else(|| "Tylix".into())));
        let driver = env
            .get_non_empty("STORE_DRIVER")
            .unwrap_or_else(|| "database".into())
            .trim()
            .to_ascii_lowercase();
        match (driver.as_str(), db) {
            ("memory", _) => Ok(Self::memory(prefix)),
            ("database", Some(db)) => Ok(Self::database(db.clone(), prefix)),
            ("database", None) => Err("STORE_DRIVER=database needs the app's database.".into()),
            ("redis", _) => {
                let url = env
                    .get_non_empty("REDIS_URL")
                    .unwrap_or_else(|| "redis://127.0.0.1:6379".into());
                Self::redis(&url, prefix)
            }
            (other, _) => Err(format!(
                "Unknown store driver \"{other}\": use memory, database or redis."
            )),
        }
    }

    /// This process only.
    pub fn memory(prefix: impl Into<String>) -> Self {
        Self {
            driver: Arc::new(Driver::Memory(memory::MemoryStore::default())),
            prefix: prefix.into(),
        }
    }

    /// The app's database (messages are polled every 250 ms).
    pub fn database(db: Db, prefix: impl Into<String>) -> Self {
        Self {
            driver: Arc::new(Driver::Database(database::DatabaseStore::new(db))),
            prefix: prefix.into(),
        }
    }

    /// Redis at `url` (connects on first use, reconnects by itself).
    pub fn redis(url: &str, prefix: impl Into<String>) -> Result<Self, String> {
        Ok(Self {
            driver: Arc::new(Driver::Redis(redis::RedisStore::new(url)?)),
            prefix: prefix.into(),
        })
    }

    /// `memory`, `database` or `redis`.
    pub fn driver(&self) -> &'static str {
        match &*self.driver {
            Driver::Memory(_) => "memory",
            Driver::Database(_) => "database",
            Driver::Redis(_) => "redis",
        }
    }

    /// Whether other processes share it (every driver but `memory`).
    pub fn is_shared(&self) -> bool {
        !matches!(&*self.driver, Driver::Memory(_))
    }

    fn key(&self, key: &str) -> String {
        format!("{}{key}", self.prefix)
    }

    /// The value under `key`, or `None` (missing or expired).
    pub async fn get(&self, key: &str) -> Result<Option<Value>, StoreError> {
        let key = self.key(key);
        match &*self.driver {
            Driver::Memory(s) => Ok(s.get(&key)),
            Driver::Database(s) => s.get(&key).await,
            Driver::Redis(s) => s.get(&key).await,
        }
    }

    /// Stores `value` (as JSON) under `key`, for `ttl_ms` milliseconds or
    /// for good.
    pub async fn set(&self, key: &str, value: &Value, ttl_ms: Option<i64>) -> Result<(), StoreError> {
        let key = self.key(key);
        let ttl_ms = ttl_ms.filter(|t| *t > 0);
        match &*self.driver {
            Driver::Memory(s) => {
                s.set(&key, value.clone(), ttl_ms);
                Ok(())
            }
            Driver::Database(s) => s.set(&key, value, ttl_ms).await,
            Driver::Redis(s) => s.set(&key, value, ttl_ms).await,
        }
    }

    pub async fn delete(&self, key: &str) -> Result<(), StoreError> {
        let key = self.key(key);
        match &*self.driver {
            Driver::Memory(s) => {
                s.delete(&key);
                Ok(())
            }
            Driver::Database(s) => s.delete(&key).await,
            Driver::Redis(s) => s.delete(&key).await,
        }
    }

    /// Deletes every key starting with `prefix`; returns how many.
    pub async fn delete_prefix(&self, prefix: &str) -> Result<u64, StoreError> {
        let prefix = self.key(prefix);
        match &*self.driver {
            Driver::Memory(s) => Ok(s.delete_prefix(&prefix)),
            Driver::Database(s) => s.delete_prefix(&prefix).await,
            Driver::Redis(s) => s.delete_prefix(&prefix).await,
        }
    }

    /// Adds `by` to the counter under `key` and returns the new count. A
    /// new (or expired) counter starts at `by` and expires in `ttl_ms`.
    /// Exact across processes: one statement (or script) per call.
    pub async fn increment(&self, key: &str, by: i64, ttl_ms: Option<i64>) -> Result<i64, StoreError> {
        let key = self.key(key);
        let ttl_ms = ttl_ms.filter(|t| *t > 0);
        match &*self.driver {
            Driver::Memory(s) => Ok(s.increment(&key, by, ttl_ms)),
            Driver::Database(s) => s.increment(&key, by, ttl_ms).await,
            Driver::Redis(s) => s.increment(&key, by, ttl_ms).await,
        }
    }

    /// Sends `message` to every subscriber of `channel`, in every process
    /// sharing this store.
    pub async fn publish(&self, channel: &str, message: &Value) -> Result<(), StoreError> {
        let channel = self.key(channel);
        match &*self.driver {
            Driver::Memory(s) => {
                s.publish(&channel, message);
                Ok(())
            }
            Driver::Database(s) => s.publish(&channel, message).await,
            Driver::Redis(s) => s.publish(&channel, message).await,
        }
    }

    /// Messages published on `channel` from now on (by any process).
    pub async fn subscribe(&self, channel: &str) -> Result<Subscription, StoreError> {
        let channel = self.key(channel);
        match &*self.driver {
            Driver::Memory(s) => Ok(s.subscribe(&channel)),
            Driver::Database(s) => s.subscribe(&channel).await,
            Driver::Redis(s) => s.subscribe(&channel).await,
        }
    }

    /// Deletes every expired value now and returns how many. The database
    /// driver also does this by itself, at most once a minute, after
    /// writes; memory and Redis expire values on their own (0).
    pub async fn sweep(&self) -> Result<u64, StoreError> {
        match &*self.driver {
            Driver::Database(s) => s.sweep().await,
            Driver::Memory(_) | Driver::Redis(_) => Ok(0),
        }
    }

    /// Resolves when the store answers (`/ready` with Redis).
    pub async fn ping(&self) -> Result<(), StoreError> {
        self.get("__ready").await.map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::Duration;
    use tylix_db::as_i64;

    #[test]
    fn prefix_like_node() {
        assert_eq!(default_prefix("Tylix"), "tylix:");
        assert_eq!(default_prefix("My Cool App!"), "my-cool-app-:");
    }

    pub(crate) async fn exercise(store: Store, label: &str) {
        let k = |s: &str| format!("t{}:{s}", std::process::id());
        // Counters.
        assert_eq!(store.increment(&k("a"), 1, Some(60_000)).await.unwrap(), 1, "{label}");
        assert_eq!(store.increment(&k("a"), 2, Some(60_000)).await.unwrap(), 3, "{label}");
        assert_eq!(store.get(&k("a")).await.unwrap(), Some(json!(3)), "{label}");
        assert_eq!(store.increment(&k("b"), 1, Some(50)).await.unwrap(), 1, "{label}");
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert_eq!(
            store.increment(&k("b"), 1, Some(60_000)).await.unwrap(),
            1,
            "{label}: expired restarts"
        );
        // Values.
        store
            .set(&k("v"), &json!({ "n": 1, "list": [1, "x"] }), None)
            .await
            .unwrap();
        assert_eq!(
            store.get(&k("v")).await.unwrap(),
            Some(json!({ "n": 1, "list": [1, "x"] })),
            "{label}"
        );
        store.set(&k("short"), &json!("x"), Some(50)).await.unwrap();
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert_eq!(store.get(&k("short")).await.unwrap(), None, "{label}: expired");
        store.delete(&k("a")).await.unwrap();
        assert_eq!(store.get(&k("a")).await.unwrap(), None, "{label}");
        // Prefixes: LIKE wildcards in the prefix are literal.
        for name in ["p:1", "p:2", "p_x", "q:1"] {
            store.set(&k(name), &json!(1), None).await.unwrap();
        }
        assert_eq!(store.delete_prefix(&k("p:")).await.unwrap(), 2, "{label}");
        assert_eq!(store.get(&k("p_x")).await.unwrap(), Some(json!(1)), "{label}");
        assert_eq!(store.delete_prefix(&k("")).await.unwrap(), 4, "{label}");
        // Messages.
        let mut sub = store.subscribe(&k("chan")).await.unwrap();
        let mut other = store.subscribe(&k("other")).await.unwrap();
        store.publish(&k("chan"), &json!({ "hi": 1 })).await.unwrap();
        let got = tokio::time::timeout(Duration::from_secs(3), sub.recv()).await;
        assert_eq!(got.unwrap(), Some(json!({ "hi": 1 })), "{label}");
        assert!(
            tokio::time::timeout(Duration::from_millis(400), other.recv())
                .await
                .is_err(),
            "{label}: other channels get nothing"
        );
    }

    #[tokio::test]
    async fn memory_and_sqlite() {
        exercise(Store::memory("t:"), "memory").await;
        let db = Db::sqlite(std::path::Path::new(":memory:")).unwrap();
        exercise(Store::database(db, "t:"), "sqlite").await;
    }

    // The table is read; writes stay in this process's memory.
    #[tokio::test]
    async fn read_only_database() {
        let dir = std::env::temp_dir().join(format!("tylix-store-ro-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("app.sqlite");
        let writer = Db::sqlite(&file).unwrap();
        writer.run("CREATE TABLE other (id INTEGER)", &[]).await.unwrap();
        let env = tylix_core::Env::from_map(std::collections::HashMap::from([
            ("DATABASE_FILENAME".to_string(), file.to_string_lossy().into_owned()),
            ("TYLIX_DB_READ_ONLY".to_string(), "1".to_string()),
        ]));
        let store = Store::database(Db::from_env(&env, &dir).unwrap(), "");
        assert_eq!(store.get("x").await.unwrap(), None, "no table yet");
        let shared = Store::database(writer, "");
        shared.set("stats", &json!(3), None).await.unwrap();
        assert_eq!(store.get("stats").await.unwrap(), Some(json!(3)));
        assert_eq!(store.increment("hits", 1, Some(60_000)).await.unwrap(), 1);
        assert_eq!(store.increment("hits", 1, Some(60_000)).await.unwrap(), 2);
        store.set("stats", &json!(4), None).await.unwrap();
        assert_eq!(store.get("stats").await.unwrap(), Some(json!(4)));
        assert_eq!(shared.get("stats").await.unwrap(), Some(json!(3)));
        assert_eq!(shared.get("hits").await.unwrap(), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn database_sweeps_expired_values_using_an_index() {
        let db = Db::sqlite(std::path::Path::new(":memory:")).unwrap();
        let store = Store {
            driver: Arc::new(Driver::Database(
                // Wide enough margins for a busy machine: nothing expires or
                // is swept before the first count.
                database::DatabaseStore::new(db.clone()).with_sweep_every(300),
            )),
            prefix: String::new(),
        };
        let rows = || async {
            db.get("SELECT COUNT(*) AS n FROM tylix_store", &[])
                .await
                .unwrap()
                .and_then(|r| r.get("n").and_then(as_i64))
                .unwrap()
        };
        // A rate limiter's windows: a new key each, never read again.
        for i in 0..5 {
            store
                .increment(&format!("ratelimit:login:1.2.3.4:{i}"), 1, Some(100))
                .await
                .unwrap();
        }
        store.set("kept", &json!(1), None).await.unwrap();
        store.set("kept-for-now", &json!(1), Some(60_000)).await.unwrap();
        assert_eq!(rows().await, 7);
        tokio::time::sleep(Duration::from_millis(400)).await;
        store.set("trigger", &json!(1), None).await.unwrap(); // starts the sweep
        for _ in 0..50 {
            if rows().await == 3 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(rows().await, 3, "only unexpired values remain");
        assert_eq!(store.get("kept").await.unwrap(), Some(json!(1)));

        store.set("gone", &json!(1), Some(1)).await.unwrap();
        tokio::time::sleep(Duration::from_millis(5)).await;
        assert_eq!(store.sweep().await.unwrap(), 1);

        let plan = db
            .all(
                "EXPLAIN QUERY PLAN DELETE FROM tylix_store WHERE expires_at IS NOT NULL AND expires_at <= 1",
                &[],
            )
            .await
            .unwrap();
        let detail: Vec<String> = plan
            .iter()
            .filter_map(|r| r.get("detail").and_then(Value::as_str).map(String::from))
            .collect();
        assert!(detail.join(" ").contains("tylix_store_expires_at"), "{detail:?}");
        let indexes = db
            .all("SELECT name FROM sqlite_master WHERE type = 'index'", &[])
            .await
            .unwrap();
        assert!(
            indexes
                .iter()
                .any(|r| r.get("name") == Some(&json!("tylix_events_created_at")))
        );
    }

    #[tokio::test]
    async fn shared_drivers_from_the_environment() {
        for var in ["TYLIX_TEST_MYSQL", "TYLIX_TEST_MARIADB", "TYLIX_TEST_POSTGRES"] {
            if let Ok(url) = std::env::var(var) {
                let db = Db::from_url(&url).unwrap();
                exercise(Store::database(db, "t:"), var).await;
            }
        }
        if let Ok(url) = std::env::var("TYLIX_TEST_REDIS") {
            exercise(Store::redis(&url, "t:").unwrap(), "redis").await;
        }
    }
}
