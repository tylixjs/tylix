//! Read replicas (`DATABASE_REPLICA_HOSTS`, [`Db::replica`]).

use std::future::Future;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use crate::{Db, DbError};

/// How long a replica that can't be reached is left alone.
const REST: Duration = Duration::from_secs(10);

pub(crate) struct Replicas {
    all: Vec<Replica>,
    next: AtomicUsize,
    started: Instant,
}

struct Replica {
    db: Db,
    /// Milliseconds since `started`; 0: it answered last time.
    rests_until: AtomicU64,
}

impl Replicas {
    pub(crate) fn new(all: Vec<Db>) -> Self {
        Self {
            all: all
                .into_iter()
                .map(|db| Replica {
                    db,
                    rests_until: AtomicU64::new(0),
                })
                .collect(),
            next: AtomicUsize::new(0),
            started: Instant::now(),
        }
    }

    fn now(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }

    /// The next replica's answer to `statement`, or `None` when none can be
    /// reached.
    pub(crate) async fn ask<T, F: Future<Output = Result<T, DbError>>>(
        &self,
        statement: impl Fn(Db) -> F,
    ) -> Option<Result<T, DbError>> {
        let first = self.next.fetch_add(1, Ordering::Relaxed);
        for i in 0..self.all.len() {
            let replica = &self.all[first.wrapping_add(i) % self.all.len()];
            let rests_until = replica.rests_until.load(Ordering::Relaxed);
            let later = self.now() + REST.as_millis() as u64;
            // After its rest, one statement tries it; the others go on
            // without it until that one has an answer.
            if rests_until != 0
                && (self.now() < rests_until
                    || replica
                        .rests_until
                        .compare_exchange(rests_until, later, Ordering::Relaxed, Ordering::Relaxed)
                        .is_err())
            {
                continue;
            }
            let answer = statement(replica.db.clone()).await;
            if !matches!(&answer, Err(err) if err.connection_lost()) {
                if rests_until != 0 {
                    replica.rests_until.store(0, Ordering::Relaxed);
                }
                return Some(answer);
            }
            replica
                .rests_until
                .store(self.now() + REST.as_millis() as u64, Ordering::Relaxed);
        }
        None
    }

    pub(crate) async fn close(&self) {
        for replica in &self.all {
            replica.db.close_pool().await;
        }
    }
}
