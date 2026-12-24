//! Rate limits over the app's [`Store`], with the Node backend's keys and
//! windows, so both backends count together:
//!
//! - [`Limiter`]: `createRateLimiter({ name, max, windowMs, store: 'shared' })`
//!   from `@tylix/core` (fixed window, key `ratelimit:<name>:<key>:<start>`).
//! - [`LoginThrottle`]: `createLoginThrottle()` from `@tylix/auth` (per
//!   account+IP, per account and per IP; only failures count).

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use crate::store::StoreError;
use sha2::{Digest, Sha256};
use tylix_core::time::now_ms;

use crate::store::Store;

/// The answer of a limit check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Verdict {
    pub allowed: bool,
    /// Seconds until the window ends (0 when allowed).
    pub retry_after_seconds: u64,
}

fn window_start(now: i64, window_ms: i64) -> i64 {
    now.div_euclid(window_ms) * window_ms
}

fn retry_after(start: i64, window_ms: i64, now: i64) -> u64 {
    // Math.max(1, Math.ceil((start + windowMs - now) / 1000))
    let ms = start + window_ms - now;
    (ms + 999).div_euclid(1000).max(1) as u64
}

/// A fixed-window limit counted in the app's store.
#[derive(Debug, Clone)]
pub struct Limiter {
    name: String,
    max: i64,
    window_ms: i64,
}

impl Limiter {
    pub fn new(name: &str, max: i64, window_ms: i64) -> Self {
        Self {
            name: name.into(),
            max,
            window_ms,
        }
    }

    /// Counts a hit for `key` (an IP, an email) and says whether it is
    /// within the limit.
    pub async fn hit(&self, store: &Store, key: &str) -> Result<Verdict, StoreError> {
        let now = now_ms();
        let start = window_start(now, self.window_ms);
        let count = store
            .increment(
                &format!("ratelimit:{}:{key}:{start}", self.name),
                1,
                Some(self.window_ms),
            )
            .await?;
        Ok(if count > self.max {
            Verdict {
                allowed: false,
                retry_after_seconds: retry_after(start, self.window_ms, now),
            }
        } else {
            Verdict {
                allowed: true,
                retry_after_seconds: 0,
            }
        })
    }
}

// @tylix/auth's createRateLimiter: identifiers are hashed into the key,
// so the store never holds a list of who tried to log in.
#[derive(Debug, Clone)]
struct HashedLimiter {
    name: String,
    max: i64,
    window_ms: i64,
}

impl HashedLimiter {
    fn slot(&self, identifier: &str) -> (String, u64) {
        let now = now_ms();
        let start = window_start(now, self.window_ms);
        let digest = hex::encode(Sha256::digest(identifier.trim().to_lowercase().as_bytes()));
        (
            format!("rl:{}:{}:{start}", self.name, &digest[..32]),
            retry_after(start, self.window_ms, now),
        )
    }

    async fn check(&self, store: &Store, identifier: &str) -> Result<Verdict, StoreError> {
        let (key, retry) = self.slot(identifier);
        let count = store.increment(&key, 1, Some(self.window_ms)).await?;
        let allowed = count <= self.max;
        Ok(Verdict {
            allowed,
            retry_after_seconds: if allowed { 0 } else { retry },
        })
    }

    /// How many are left in this window, and the seconds until it ends.
    async fn left(&self, store: &Store, identifier: &str) -> Result<(i64, u64), StoreError> {
        let (key, retry) = self.slot(identifier);
        let count = store.get(&key).await?.and_then(|v| v.as_i64()).unwrap_or(0);
        Ok((self.max - count, retry))
    }

    async fn reset(&self, store: &Store, identifier: &str) -> Result<(), StoreError> {
        let (key, _) = self.slot(identifier);
        store.delete(&key).await
    }
}

/// How often something may be guessed for one account, from wherever the
/// guesses come: `createRateLimiter` in `@tylix/auth`, on the same keys.
/// Reset it after a right answer.
#[derive(Debug, Clone)]
pub struct Tries(HashedLimiter);

impl Tries {
    pub fn new(name: &str, max: i64, window_ms: i64) -> Self {
        Self(HashedLimiter {
            name: name.into(),
            max,
            window_ms,
        })
    }

    /// Counts a try. The second value is whether it was the last one
    /// allowed for now.
    pub async fn take(&self, store: &Store, identifier: &str) -> Result<(Verdict, bool), StoreError> {
        let (key, retry) = self.0.slot(identifier);
        let count = store.increment(&key, 1, Some(self.0.window_ms)).await?;
        let allowed = count <= self.0.max;
        let verdict = Verdict {
            allowed,
            retry_after_seconds: if allowed { 0 } else { retry },
        };
        Ok((verdict, count == self.0.max))
    }

    /// Gives the account its tries back.
    pub async fn reset(&self, store: &Store, identifier: &str) -> Result<(), StoreError> {
        self.0.reset(store, identifier).await
    }
}

/// How long an attempt that nobody answered keeps its place.
const OPEN_ATTEMPT_MS: i64 = 30_000;

/// The counters an attempt counts for: account+IP, account and IP.
type Keys = [String; 3];

/// Attempts that were let through and whose password is still being
/// checked. Failures are only counted afterwards, so without these a burst
/// of guesses sent at the same moment would all see the count from before
/// the burst.
#[derive(Debug, Default)]
struct OpenAttempts {
    last_id: u64,
    /// Oldest first, with the time it is forgotten.
    open: BTreeMap<u64, (Keys, i64)>,
    by_key: HashMap<String, BTreeSet<u64>>,
    /// Checks that are reading the counters now, and whether a failure was
    /// counted meanwhile.
    reading: HashMap<u64, (Keys, bool)>,
}

impl OpenAttempts {
    fn id(&mut self) -> u64 {
        self.last_id += 1;
        self.last_id
    }

    fn close(&mut self, id: u64) {
        let Some((keys, _)) = self.open.remove(&id) else { return };
        for key in keys {
            if let Some(ids) = self.by_key.get_mut(&key) {
                ids.remove(&id);
                if ids.is_empty() {
                    self.by_key.remove(&key);
                }
            }
        }
    }

    fn count(&mut self, key: &str) -> i64 {
        let now = now_ms();
        while let Some((&id, _)) = self.open.first_key_value().filter(|(_, (_, end))| *end <= now) {
            self.close(id);
        }
        self.by_key.get(key).map_or(0, |ids| ids.len() as i64)
    }

    fn add(&mut self, keys: Keys) {
        let id = self.id();
        for key in &keys {
            self.by_key.entry(key.clone()).or_default().insert(id);
        }
        self.open.insert(id, (keys, now_ms() + OPEN_ATTEMPT_MS));
    }

    /// Closes the oldest attempt under `key`.
    fn settle(&mut self, key: &str) {
        if let Some(id) = self.by_key.get(key).and_then(|ids| ids.first().copied()) {
            self.close(id);
        }
    }
}

/// A check that is reading the counters, until it is dropped.
struct Reading<'a> {
    throttle: &'a LoginThrottle,
    id: u64,
}

impl Drop for Reading<'_> {
    fn drop(&mut self) {
        self.throttle.attempts().reading.remove(&self.id);
    }
}

/// Brute-force protection for logins that can't be turned into a way to
/// lock someone else out: 5 failures per account+IP in 15 minutes, 50 per
/// account and 100 per IP in an hour.
///
/// Guesses sent at the same moment don't get past the limits: an attempt
/// takes up a place from [`check`](Self::check) until [`fail`](Self::fail)
/// or [`succeed`](Self::succeed). Create one throttle and keep it (clones
/// share their places): each server process has its own places, and the
/// failures are counted in the store.
#[derive(Debug, Clone)]
pub struct LoginThrottle {
    pair: HashedLimiter,
    account: HashedLimiter,
    ip: HashedLimiter,
    attempts: Arc<Mutex<OpenAttempts>>,
}

impl Default for LoginThrottle {
    fn default() -> Self {
        Self::new("login")
    }
}

impl LoginThrottle {
    pub fn new(name: &str) -> Self {
        let limiter = |kind: &str, max, window_ms| HashedLimiter {
            name: format!("{name}:{kind}"),
            max,
            window_ms,
        };
        Self {
            pair: limiter("pair", 5, 15 * 60_000),
            account: limiter("account", 50, 3_600_000),
            ip: limiter("ip", 100, 3_600_000),
            attempts: Arc::default(),
        }
    }

    fn attempts(&self) -> MutexGuard<'_, OpenAttempts> {
        self.attempts.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn keys(identifier: &str, ip: &str) -> Keys {
        [
            format!("pair:{}", Self::pair_key(identifier, ip)),
            format!("account:{}", identifier.trim().to_lowercase()),
            format!("ip:{ip}"),
        ]
    }

    /// The answered attempt gives its place back.
    fn settle(&self, keys: &Keys, failed: bool) {
        let mut attempts = self.attempts();
        attempts.settle(&keys[0]);
        if failed {
            for (read, stale) in attempts.reading.values_mut() {
                *stale |= read.iter().zip(keys).any(|(a, b)| a == b);
            }
        }
    }

    fn pair_key(identifier: &str, ip: &str) -> String {
        format!("{}|{ip}", identifier.trim().to_lowercase())
    }

    /// Before checking the password. Answer each allowed attempt with
    /// [`fail`](Self::fail) or [`succeed`](Self::succeed).
    pub async fn check(&self, store: &Store, identifier: &str, ip: &str) -> Result<Verdict, StoreError> {
        let keys = Self::keys(identifier, ip);
        let pair = Self::pair_key(identifier, ip);
        let reading = {
            let mut attempts = self.attempts();
            let id = attempts.id();
            attempts.reading.insert(id, (keys.clone(), false));
            Reading { throttle: self, id }
        };
        loop {
            let left = [
                self.pair.left(store, &pair).await?,
                self.account.left(store, identifier).await?,
                self.ip.left(store, ip).await?,
            ];
            let mut attempts = self.attempts();
            if let Some((_, stale)) = attempts.reading.get_mut(&reading.id)
                && std::mem::take(stale)
            {
                continue; // a failure was counted meanwhile
            }
            let mut wait = 0;
            for ((left, retry), key) in left.into_iter().zip(&keys) {
                if left <= 0 {
                    wait = wait.max(retry);
                } else if left <= attempts.count(key) {
                    wait = wait.max(1);
                }
            }
            if wait == 0 {
                attempts.add(keys);
            }
            drop(attempts); // before `reading`, which takes the lock too
            return Ok(Verdict {
                allowed: wait == 0,
                retry_after_seconds: wait,
            });
        }
    }

    /// After a wrong password (or an unknown account).
    pub async fn fail(&self, store: &Store, identifier: &str, ip: &str) -> Result<(), StoreError> {
        let counted = async {
            self.pair.check(store, &Self::pair_key(identifier, ip)).await?;
            self.account.check(store, identifier).await?;
            self.ip.check(store, ip).await?;
            Ok(())
        }
        .await;
        self.settle(&Self::keys(identifier, ip), true);
        counted
    }

    /// After the right password: clears this account+IP's failures.
    pub async fn succeed(&self, store: &Store, identifier: &str, ip: &str) -> Result<(), StoreError> {
        let cleared = self.pair.reset(store, &Self::pair_key(identifier, ip)).await;
        self.settle(&Self::keys(identifier, ip), false);
        cleared
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn throttle_blocks_after_five_failures() {
        let store = Store::memory("t:");
        let throttle = LoginThrottle::default();
        for _ in 0..5 {
            assert!(throttle.check(&store, "Ann@x.io", "1.2.3.4").await.unwrap().allowed);
            throttle.fail(&store, " ann@x.io", "1.2.3.4").await.unwrap();
        }
        let verdict = throttle.check(&store, "ann@x.io", "1.2.3.4").await.unwrap();
        assert!(!verdict.allowed && verdict.retry_after_seconds > 0);
        // Another address is not blocked by this pair.
        assert!(throttle.check(&store, "ann@x.io", "5.6.7.8").await.unwrap().allowed);
        throttle.succeed(&store, "ann@x.io", "1.2.3.4").await.unwrap();
        assert!(throttle.check(&store, "ann@x.io", "1.2.3.4").await.unwrap().allowed);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn guesses_at_the_same_moment_stay_within_the_limit() {
        let store = Store::memory("t:");
        let throttle = LoginThrottle::default();
        let guesses = (0..200).map(|_| {
            let (store, throttle) = (store.clone(), throttle.clone());
            tokio::spawn(async move {
                if !throttle.check(&store, "ann@x.io", "1.2.3.4").await.unwrap().allowed {
                    return 0;
                }
                tokio::time::sleep(std::time::Duration::from_millis(5)).await; // the password hash
                throttle.fail(&store, "ann@x.io", "1.2.3.4").await.unwrap();
                1
            })
        });
        let guesses: Vec<_> = guesses.collect();
        let mut checked = 0;
        for guess in guesses {
            checked += guess.await.unwrap();
        }
        assert_eq!(checked, 5);
        assert!(!throttle.check(&store, "ann@x.io", "1.2.3.4").await.unwrap().allowed);
        let attempts = throttle.attempts();
        assert!(attempts.open.is_empty() && attempts.by_key.is_empty() && attempts.reading.is_empty());
    }

    #[tokio::test]
    async fn unanswered_attempts_are_forgotten() {
        let store = Store::memory("t:");
        let throttle = LoginThrottle::default();
        for _ in 0..5 {
            assert!(throttle.check(&store, "ann@x.io", "ip").await.unwrap().allowed);
        }
        let verdict = throttle.check(&store, "ann@x.io", "ip").await.unwrap();
        assert!(!verdict.allowed && verdict.retry_after_seconds == 1);
        // The right password gives its place back.
        throttle.succeed(&store, "ann@x.io", "ip").await.unwrap();
        assert!(throttle.check(&store, "ann@x.io", "ip").await.unwrap().allowed);
        for (_, end) in throttle.attempts().open.values_mut() {
            *end = 0;
        }
        assert!(throttle.check(&store, "ann@x.io", "ip").await.unwrap().allowed);
        assert_eq!(throttle.attempts().open.len(), 1);
    }

    #[tokio::test]
    async fn tries_run_out_and_come_back() {
        let store = Store::memory("t:");
        let tries = Tries::new("two-factor", 2, 60_000);
        assert!(!tries.take(&store, "7").await.unwrap().1);
        let (second, last) = tries.take(&store, "7").await.unwrap();
        assert!(second.allowed && last);
        let (third, last) = tries.take(&store, "7").await.unwrap();
        assert!(!third.allowed && !last && third.retry_after_seconds > 0);
        tries.reset(&store, "7").await.unwrap();
        assert!(tries.take(&store, "7").await.unwrap().0.allowed);
    }

    #[tokio::test]
    async fn limiter_counts_hits() {
        let store = Store::memory("t:");
        let limit = Limiter::new("register", 2, 60_000);
        assert!(limit.hit(&store, "ip").await.unwrap().allowed);
        assert!(limit.hit(&store, "ip").await.unwrap().allowed);
        let third = limit.hit(&store, "ip").await.unwrap();
        assert!(!third.allowed && (1..=60).contains(&third.retry_after_seconds));
    }
}
