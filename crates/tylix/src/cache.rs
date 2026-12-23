//! The app cache (`rfcs/0001-rust-backend.md`, step R5), as `cache` from
//! `@tylix/core`: kept in the app's store (`STORE_DRIVER`) under
//! `cache:<name>`, so every worker and server (Node or Rust) shares it.
//!
//! ```ignore
//! let stats = ctx.cache()?.remember("stats:home", Some(60), || async { compute(&db).await }).await?;
//! ctx.cache()?.forget("stats:home").await?;
//! ctx.cache()?.clear("user:").await?;     // every key starting with user:
//! ```
//!
//! Values are JSON. `null` means "not cached", so caching null has no
//! effect.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use tokio::sync::OnceCell;

use crate::store::{Store, StoreError};

/// A cache failure: the store, or a value that doesn't fit the type asked
/// for.
#[derive(Debug, Clone)]
pub struct CacheError(pub String);

impl std::fmt::Display for CacheError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Cache error: {}", self.0)
    }
}

impl std::error::Error for CacheError {}

impl From<StoreError> for CacheError {
    fn from(err: StoreError) -> Self {
        CacheError(err.0)
    }
}

type Pending = Arc<OnceCell<Value>>;

/// The app's cache. Cheap to clone.
#[derive(Debug, Clone)]
pub struct Cache {
    store: Store,
    // remember() calls computing a key in this process; the others wait for
    // that result instead of computing it again.
    computing: Arc<Mutex<HashMap<String, Pending>>>,
}

fn key(name: &str) -> String {
    format!("cache:{name}")
}

// remember(): the lock a process holds while it computes a value, and,
// with a stale time, the mark that the value is still fresh: the same keys
// as Node and Go.
fn lock_key(name: &str) -> String {
    format!("cache-lock:{name}")
}

fn fresh_key(name: &str) -> String {
    format!("cache-fresh:{name}")
}

/// How long a `remember()` lock lasts (ms): after it, a process that died
/// while computing no longer holds the others up.
pub const LOCK_MS: i64 = 10_000;

const POLL: std::time::Duration = std::time::Duration::from_millis(50);

fn ttl(seconds: Option<u64>) -> Option<i64> {
    seconds.filter(|s| *s > 0).map(|s| s as i64 * 1000)
}

impl Cache {
    pub fn new(store: Store) -> Self {
        Self {
            store,
            computing: Arc::default(),
        }
    }

    /// Stores `value` for `ttl_seconds` (`None`: for good).
    pub async fn set<T: Serialize>(&self, name: &str, value: &T, ttl_seconds: Option<u64>) -> Result<(), CacheError> {
        let value = serde_json::to_value(value).map_err(|e| CacheError(e.to_string()))?;
        Ok(self.store.set(&key(name), &value, ttl(ttl_seconds)).await?)
    }

    /// The cached value (JSON), or `None`.
    pub async fn get_value(&self, name: &str) -> Result<Option<Value>, CacheError> {
        Ok(self.store.get(&key(name)).await?.filter(|v| !v.is_null()))
    }

    /// The cached value as `T`, or `None`.
    pub async fn get<T: DeserializeOwned>(&self, name: &str) -> Result<Option<T>, CacheError> {
        match self.get_value(name).await? {
            Some(v) => serde_json::from_value(v)
                .map(Some)
                .map_err(|e| CacheError(format!("{name}: {e}"))),
            None => Ok(None),
        }
    }

    pub async fn has(&self, name: &str) -> Result<bool, CacheError> {
        Ok(self.get_value(name).await?.is_some())
    }

    pub async fn forget(&self, name: &str) -> Result<(), CacheError> {
        self.store.delete(&key(name)).await?;
        Ok(self.store.delete(&fresh_key(name)).await?)
    }

    /// Clears every entry starting with `prefix` (`""`: everything);
    /// returns how many.
    pub async fn clear(&self, prefix: &str) -> Result<u64, CacheError> {
        let count = self.store.delete_prefix(&key(prefix)).await?;
        self.store.delete_prefix(&fresh_key(prefix)).await?;
        Ok(count)
    }

    /// The cached value, or `compute()` it, cache it (unless it is null)
    /// and return it. One process computes a missing value at a time:
    /// concurrent calls in this process, and, with a shared store, other
    /// workers and servers (Node, Rust or Go) wait for its result.
    pub async fn remember<T, F, Fut, E>(
        &self,
        name: &str,
        ttl_seconds: Option<u64>,
        compute: F,
    ) -> Result<T, CacheError>
    where
        T: Serialize + DeserializeOwned,
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, E>>,
        E: std::fmt::Display,
    {
        if let Some(hit) = self.get(name).await? {
            return Ok(hit);
        }
        let json = self.refresh(name, ttl_seconds, 0, compute, None).await?;
        serde_json::from_value(json).map_err(|e| CacheError(e.to_string()))
    }

    /// [`remember`](Self::remember) that keeps answering the value for
    /// `stale_seconds` after `ttl_seconds`, while one process computes the
    /// next one in the background (stale-while-revalidate), so no request
    /// waits for it.
    pub async fn remember_stale<T, F, Fut, E>(
        &self,
        name: &str,
        ttl_seconds: u64,
        stale_seconds: u64,
        compute: F,
    ) -> Result<T, CacheError>
    where
        T: Serialize + DeserializeOwned + Send + 'static,
        F: FnOnce() -> Fut + Send + 'static,
        Fut: Future<Output = Result<T, E>> + Send + 'static,
        E: std::fmt::Display + Send + 'static,
    {
        let ttl_seconds = Some(ttl_seconds).filter(|t| *t > 0);
        let stale = if ttl_seconds.is_some() { stale_seconds } else { 0 };
        if let Some(hit) = self.get_value(name).await? {
            if stale > 0 && self.store.get(&fresh_key(name)).await?.is_none() {
                let cache = self.clone();
                let owned = name.to_string();
                let previous = hit.clone();
                tokio::spawn(tylix_core::trace::carry(async move {
                    if let Err(err) = cache.refresh(&owned, ttl_seconds, stale, compute, Some(previous)).await {
                        tracing::warn!(key = %owned, error = %err, "The cache could not refresh a value");
                    }
                }));
            }
            return serde_json::from_value(hit).map_err(|e| CacheError(format!("{name}: {e}")));
        }
        let json = self.refresh(name, ttl_seconds, stale, compute, None).await?;
        serde_json::from_value(json).map_err(|e| CacheError(e.to_string()))
    }

    /// Computes the value once in this process (the others wait for it).
    async fn refresh<T, F, Fut, E>(
        &self,
        name: &str,
        ttl_seconds: Option<u64>,
        stale: u64,
        compute: F,
        stale_hit: Option<Value>,
    ) -> Result<Value, CacheError>
    where
        T: Serialize,
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, E>>,
        E: std::fmt::Display,
    {
        let cell = self
            .computing
            .lock()
            .expect("cache")
            .entry(name.to_string())
            .or_default()
            .clone();
        let result = cell
            .get_or_try_init(|| self.compute_locked(name, ttl_seconds, stale, compute, stale_hit))
            .await
            .cloned();
        self.computing.lock().expect("cache").remove(name);
        result
    }

    /// With a shared store, once across processes too: the one that takes
    /// the lock computes, the others wait for the value (or compute it
    /// themselves when the lock runs out). A background refresh
    /// (`stale_hit`) leaves it to the lock's holder.
    async fn compute_locked<T, F, Fut, E>(
        &self,
        name: &str,
        ttl_seconds: Option<u64>,
        stale: u64,
        compute: F,
        stale_hit: Option<Value>,
    ) -> Result<Value, CacheError>
    where
        T: Serialize,
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, E>>,
        E: std::fmt::Display,
    {
        let mut locked = false;
        if self.store.is_shared() {
            locked = self.store.increment(&lock_key(name), 1, Some(LOCK_MS)).await? == 1;
            if !locked {
                if let Some(hit) = stale_hit {
                    return Ok(hit);
                }
                if let Some(value) = self.wait_for(name, stale).await? {
                    return Ok(value);
                }
            }
        }
        let result = async {
            let value = compute().await.map_err(|e| CacheError(e.to_string()))?;
            let json = serde_json::to_value(&value).map_err(|e| CacheError(e.to_string()))?;
            if !json.is_null() {
                let keep = ttl_seconds.map(|t| t + stale);
                self.store.set(&key(name), &json, ttl(keep)).await?;
                if stale > 0 {
                    self.store
                        .set(&fresh_key(name), &Value::from(1), ttl(ttl_seconds))
                        .await?;
                }
            }
            Ok::<Value, CacheError>(json)
        }
        .await;
        if locked {
            let _ = self.store.delete(&lock_key(name)).await;
        }
        result
    }

    /// The value another process is computing, once written; `None` when
    /// its lock is let go (or runs out) without one.
    async fn wait_for(&self, name: &str, stale: u64) -> Result<Option<Value>, CacheError> {
        let until = std::time::Instant::now() + std::time::Duration::from_millis(LOCK_MS as u64);
        while std::time::Instant::now() < until {
            let value = self.get_value(name).await?;
            if value.is_some() && (stale == 0 || self.store.get(&fresh_key(name)).await?.is_some()) {
                return Ok(value);
            }
            if self.store.get(&lock_key(name)).await?.is_none() {
                return Ok(value);
            }
            tokio::time::sleep(POLL).await;
        }
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    #[tokio::test]
    async fn remembers_once_and_shares_keys_with_node() {
        let store = Store::memory("app:");
        let cache = Cache::new(store.clone());
        let calls = Arc::new(AtomicU32::new(0));
        let compute = || {
            let calls = calls.clone();
            async move {
                calls.fetch_add(1, Ordering::SeqCst);
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                Ok::<_, CacheError>(vec![1, 2, 3])
            }
        };
        let (a, b) = tokio::join!(
            cache.remember("stats", Some(60), compute),
            cache.remember("stats", Some(60), compute)
        );
        assert_eq!(a.unwrap(), vec![1, 2, 3]);
        assert_eq!(b.unwrap(), vec![1, 2, 3]);
        assert_eq!(calls.load(Ordering::SeqCst), 1, "computed once");
        // Node's key: <prefix>cache:<name>
        assert_eq!(
            store.get("cache:stats").await.unwrap(),
            Some(serde_json::json!([1, 2, 3]))
        );
        cache.set("user:1", &"a", None).await.unwrap();
        cache.set("user:2", &"b", None).await.unwrap();
        assert_eq!(cache.clear("user:").await.unwrap(), 2);
        assert!(!cache.has("user:1").await.unwrap());
        let none: Option<String> = cache
            .remember("nothing", None, || async { Ok::<_, CacheError>(None) })
            .await
            .unwrap();
        assert_eq!(none, None);
        assert!(!cache.has("nothing").await.unwrap(), "null isn't cached");
    }

    // Two caches on one database store: two workers or servers.
    fn shared() -> (Store, Cache, Cache) {
        let db = crate::db::Db::sqlite(std::path::Path::new(":memory:")).unwrap();
        let store = Store::database(db, "app:");
        (store.clone(), Cache::new(store.clone()), Cache::new(store))
    }

    #[tokio::test]
    async fn another_process_holding_the_lock_computes_and_this_one_waits() {
        let (store, one, two) = shared();
        let calls = Arc::new(AtomicU32::new(0));
        let c1 = calls.clone();
        let first = tokio::spawn(async move {
            one.remember("stats", Some(60), || async move {
                c1.fetch_add(1, Ordering::SeqCst);
                tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                Ok::<_, CacheError>("from one".to_string())
            })
            .await
        });
        // The first task takes the lock when it gets to run.
        let mut locked = false;
        for _ in 0..1000 {
            locked = store.get("cache-lock:stats").await.unwrap().is_some();
            if locked {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert!(locked, "locked while computing");
        let c2 = calls.clone();
        let got: String = two
            .remember("stats", Some(60), || async move {
                c2.fetch_add(1, Ordering::SeqCst);
                Ok::<_, CacheError>("from two".to_string())
            })
            .await
            .unwrap();
        assert_eq!(got, "from one");
        assert_eq!(first.await.unwrap().unwrap(), "from one");
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(store.get("cache-lock:stats").await.unwrap().is_none(), "lock let go");
    }

    #[tokio::test]
    async fn a_lock_that_runs_out_is_not_waited_on() {
        let (store, one, _) = shared();
        store.increment("cache-lock:gone", 1, Some(150)).await.unwrap();
        let got: String = one
            .remember("gone", Some(60), || async { Ok::<_, CacheError>("mine".to_string()) })
            .await
            .unwrap();
        assert_eq!(got, "mine");
    }

    #[tokio::test]
    async fn stale_values_are_answered_at_once_and_refreshed() {
        let (store, one, two) = shared();
        let n = Arc::new(AtomicU32::new(0));
        let compute = |n: Arc<AtomicU32>| {
            move || async move {
                tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                Ok::<_, CacheError>(n.fetch_add(1, Ordering::SeqCst) + 1)
            }
        };
        assert_eq!(
            one.remember_stale("count", 60, 30, compute(n.clone())).await.unwrap(),
            1
        );
        assert_eq!(
            two.remember_stale("count", 60, 30, compute(n.clone())).await.unwrap(),
            1
        );
        assert_eq!(n.load(Ordering::SeqCst), 1, "fresh: not computed");
        store.delete("cache-fresh:count").await.unwrap();
        assert_eq!(
            two.remember_stale("count", 60, 30, compute(n.clone())).await.unwrap(),
            1,
            "stale at once"
        );
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        assert_eq!(n.load(Ordering::SeqCst), 2);
        assert_eq!(one.get::<u32>("count").await.unwrap(), Some(2));
        assert!(store.get("cache-fresh:count").await.unwrap().is_some());
        one.forget("count").await.unwrap();
        assert!(
            store.get("cache-fresh:count").await.unwrap().is_none(),
            "forget drops the mark"
        );
    }
}
