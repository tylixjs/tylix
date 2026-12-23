//! Password hashing for request handlers: off the async executor, and at
//! most one hash per CPU at a time.
//!
//! One hash takes about 32 MiB and tens of milliseconds. Tokio would start
//! up to 512 of them at once, so a burst of logins could take 16 GiB; here
//! the rest wait their turn, holding next to nothing. A client that gives
//! up while waiting leaves the queue.

use std::sync::{Arc, LazyLock};

use tokio::sync::Semaphore;
use tylix_auth::password::{self, PasswordError};

use crate::Error;

static SLOTS: LazyLock<Arc<Semaphore>> = LazyLock::new(|| {
    let cpus = std::thread::available_parallelism().map_or(2, |n| n.get());
    Arc::new(Semaphore::new(cpus))
});

async fn limited<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T, tokio::task::JoinError> {
    // Never closed. The permit goes with the work, which runs to its end
    // even when nobody waits for it any more.
    let permit = SLOTS.clone().acquire_owned().await.ok();
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        work()
    })
    .await
}

/// [`tylix_auth::password::hash_password`], when it is this one's turn.
pub async fn hash(password: String) -> Result<String, Error> {
    limited(move || password::hash_password(&password))
        .await
        .map_err(|e| Error::internal(e.to_string()))?
        .map_err(|e: PasswordError| Error::internal(e.to_string()))
}

/// [`tylix_auth::password::verify_password`], when it is this one's turn.
pub async fn verify(password: String, stored: Option<String>) -> Result<bool, Error> {
    limited(move || password::verify_password(&password, stored.as_deref()))
        .await
        .map_err(|e| Error::internal(e.to_string()))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    use super::*;

    #[tokio::test(flavor = "multi_thread")]
    async fn no_more_at_once_than_cpus() {
        static RUNNING: AtomicUsize = AtomicUsize::new(0);
        static MOST: AtomicUsize = AtomicUsize::new(0);
        let cpus = SLOTS.available_permits();
        let all: Vec<_> = (0..cpus * 8)
            .map(|_| {
                tokio::spawn(limited(|| {
                    let now = RUNNING.fetch_add(1, Ordering::SeqCst) + 1;
                    MOST.fetch_max(now, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(5));
                    RUNNING.fetch_sub(1, Ordering::SeqCst);
                }))
            })
            .collect();
        for one in all {
            one.await.unwrap().unwrap();
        }
        let most = MOST.load(Ordering::SeqCst);
        assert!((1..=cpus).contains(&most), "{most} at once on {cpus} CPUs");
    }
}
