//! Rate limits over the app's [`Store`], with the Node backend's keys and
//! windows, so both backends count together:
//!
//! - [`Limiter`]: `createRateLimiter({ name, max, windowMs, store: 'shared' })`
//!   from `@tylix/core` (fixed window, key `ratelimit:<name>:<key>:<start>`).
//! - [`LoginThrottle`]: `createLoginThrottle()` from `@tylix/auth` (per
//!   account+IP, per account and per IP; only failures count).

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

    async fn peek(&self, store: &Store, identifier: &str) -> Result<Verdict, StoreError> {
        let (key, retry) = self.slot(identifier);
        let count = store.get(&key).await?.and_then(|v| v.as_i64()).unwrap_or(0);
        let allowed = count < self.max;
        Ok(Verdict {
            allowed,
            retry_after_seconds: if allowed { 0 } else { retry },
        })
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

/// Brute-force protection for logins that can't be turned into a way to
/// lock someone else out: 5 failures per account+IP in 15 minutes, 50 per
/// account and 100 per IP in an hour.
#[derive(Debug, Clone)]
pub struct LoginThrottle {
    pair: HashedLimiter,
    account: HashedLimiter,
    ip: HashedLimiter,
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
        }
    }

    fn pair_key(identifier: &str, ip: &str) -> String {
        format!("{}|{ip}", identifier.trim().to_lowercase())
    }

    /// Before checking the password.
    pub async fn check(&self, store: &Store, identifier: &str, ip: &str) -> Result<Verdict, StoreError> {
        let results = [
            self.pair.peek(store, &Self::pair_key(identifier, ip)).await?,
            self.account.peek(store, identifier).await?,
            self.ip.peek(store, ip).await?,
        ];
        let blocked: Vec<u64> = results
            .iter()
            .filter(|r| !r.allowed)
            .map(|r| r.retry_after_seconds)
            .collect();
        Ok(match blocked.iter().max() {
            None => Verdict {
                allowed: true,
                retry_after_seconds: 0,
            },
            Some(retry) => Verdict {
                allowed: false,
                retry_after_seconds: *retry,
            },
        })
    }

    /// After a wrong password (or an unknown account).
    pub async fn fail(&self, store: &Store, identifier: &str, ip: &str) -> Result<(), StoreError> {
        self.pair.check(store, &Self::pair_key(identifier, ip)).await?;
        self.account.check(store, identifier).await?;
        self.ip.check(store, ip).await?;
        Ok(())
    }

    /// After a successful login: clears this account+IP's failures.
    pub async fn succeed(&self, store: &Store, identifier: &str, ip: &str) -> Result<(), StoreError> {
        self.pair.reset(store, &Self::pair_key(identifier, ip)).await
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
