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
        Ok(self.store.delete(&key(name)).await?)
    }

    /// Clears every entry starting with `prefix` (`""`: everything);
    /// returns how many.
    pub async fn clear(&self, prefix: &str) -> Result<u64, CacheError> {
        Ok(self.store.delete_prefix(&key(prefix)).await?)
    }

    /// The cached value, or `compute()` it, cache it (unless it is null)
    /// and return it. Concurrent calls for one key in this process compute
    /// it once.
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
        let cell = self
            .computing
            .lock()
            .expect("cache")
            .entry(name.to_string())
            .or_default()
            .clone();
        let result = cell
            .get_or_try_init(|| async {
                let value = compute().await.map_err(|e| CacheError(e.to_string()))?;
                let json = serde_json::to_value(&value).map_err(|e| CacheError(e.to_string()))?;
                if !json.is_null() {
                    self.store.set(&key(name), &json, ttl(ttl_seconds)).await?;
                }
                Ok::<Value, CacheError>(json)
            })
            .await
            .cloned();
        self.computing.lock().expect("cache").remove(name);
        serde_json::from_value(result?).map_err(|e| CacheError(e.to_string()))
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
}
