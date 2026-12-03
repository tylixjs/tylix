//! Queued jobs (`rfcs/0001-rust-backend.md`, step R5), on the `jobs`
//! table `tylix queue:work` uses, with the same columns, statuses, claim
//! and retry rules (`@tylix/core`'s `dispatch` and `retry.js`):
//!
//! ```ignore
//! // Anywhere: a pending row in `jobs`, run by any worker (Node or Rust).
//! queue::dispatch(ctx.db()?, "SendInvoice", json!({ "invoiceId": 7 }), Delay::none()).await?;
//!
//! // The worker: `./my-app queue:work` (or `tylix queue:work`).
//! App::new().jobs(|q| {
//!     q.job("SendInvoice", |job: Job| async move {
//!         let id = job.payload["invoiceId"].as_i64();
//!         job.ctx.mail().send(...).await?;
//!         Ok(())
//!     })
//!     .tries(5)
//!     .backoff(Backoff::List(vec![10, 60, 300]));
//! })
//! ```
//!
//! A Rust worker only claims jobs it has a handler for, so Node and Rust
//! workers can share one queue: each runs the jobs written for it.
//! Defaults come from `QUEUE_TRIES`, `QUEUE_BACKOFF` and `QUEUE_TIMEOUT`
//! (or `queue` in `tylix.config`), as in Node.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde_json::{Value, json};
use tylix_core::Env;
use tylix_core::time::{iso_from_ms, now_iso, now_ms};
use tylix_db::{Db, DbError, Direction, Row, as_i64, row};

use crate::shared::Shared;

/// How long before a dispatched job may run.
#[derive(Debug, Clone, Copy, Default)]
pub struct Delay(pub u64);

impl Delay {
    pub fn none() -> Self {
        Delay(0)
    }
    pub fn seconds(seconds: u64) -> Self {
        Delay(seconds)
    }
}

/// `dispatch(job, payload, { delay })`: a pending row in `jobs`. Returns
/// the row.
pub async fn dispatch(db: &Db, job: &str, payload: Value, delay: Delay) -> Result<Row, DbError> {
    let mut values = row! {
        "job" => job,
        "payload" => payload.to_string(),
        "status" => "pending",
        "attempts" => 0,
    };
    // Only set when delayed, so a jobs table made before retries (no
    // available_at column) keeps working for jobs that run at once.
    if delay.0 > 0 {
        values.insert(
            "available_at".into(),
            Value::from(iso_from_ms(now_ms() + delay.0 as i64 * 1000)),
        );
    }
    db.table("jobs").create(values).await.map_err(|err| {
        if delay.0 > 0 && err.message().contains("available_at") {
            DbError::new("dispatch with a delay needs the available_at column on the jobs table. Run \"tylix make:queue-retries\" then \"tylix migrate\".")
        } else {
            err
        }
    })
}

/// Wait between attempts.
#[derive(Debug, Clone, PartialEq)]
pub enum Backoff {
    /// The same wait every time (seconds).
    Fixed(f64),
    /// Seconds before attempt 2, 3, 4, ...; the last one repeats.
    List(Vec<f64>),
    /// 1 s, 2 s, 4 s ... with jitter, capped at `max_backoff`.
    Exponential,
}

/// A job's retry settings (`jobOptions`).
#[derive(Debug, Clone, PartialEq)]
pub struct JobOptions {
    /// Attempts in total.
    pub tries: u32,
    pub backoff: Backoff,
    /// Cap for exponential backoff, seconds.
    pub max_backoff: f64,
    /// Seconds an attempt may take (0: no limit).
    pub timeout: f64,
}

impl Default for JobOptions {
    fn default() -> Self {
        Self {
            tries: 1,
            backoff: Backoff::Fixed(0.0),
            max_backoff: 3600.0,
            timeout: 0.0,
        }
    }
}

impl JobOptions {
    /// `queueDefaults`: `QUEUE_TRIES`, `QUEUE_TIMEOUT`, `QUEUE_BACKOFF`
    /// (`exponential`, `30` or `10,60,300`).
    pub fn from_env(env: &Env) -> Self {
        let mut o = Self::default();
        let num = |k: &str| {
            env.get_non_empty(k)
                .and_then(|v| v.trim().parse::<f64>().ok())
                .filter(|n| *n >= 0.0)
        };
        if let Some(t) = num("QUEUE_TRIES") {
            o.tries = (t.floor() as u32).max(1);
        }
        if let Some(t) = num("QUEUE_TIMEOUT") {
            o.timeout = t;
        }
        if let Some(raw) = env.get_non_empty("QUEUE_BACKOFF") {
            let raw = raw.trim();
            o.backoff = if raw == "exponential" {
                Backoff::Exponential
            } else if raw.contains(',') {
                Backoff::List(raw.split(',').map(|n| n.trim().parse().unwrap_or(0.0)).collect())
            } else {
                Backoff::Fixed(raw.parse().unwrap_or(0.0))
            };
        }
        o
    }

    /// `backoffSeconds`: the wait after `attempt` (1-based) failed.
    pub fn backoff_seconds(&self, attempt: u32, random: f64) -> f64 {
        let seconds = match &self.backoff {
            Backoff::Fixed(s) => *s,
            Backoff::List(list) if list.is_empty() => 0.0,
            Backoff::List(list) => list[(attempt as usize).min(list.len()) - 1],
            Backoff::Exponential => {
                let exact = 2f64.powi(attempt as i32 - 1).min(self.max_backoff);
                // Full jitter on the upper half, so retries spread out.
                exact / 2.0 + random * (exact / 2.0)
            }
        };
        let seconds = if seconds.is_finite() && seconds >= 0.0 {
            seconds
        } else {
            0.0
        };
        let cap = if self.max_backoff > 0.0 {
            self.max_backoff
        } else {
            f64::INFINITY
        };
        seconds.min(cap)
    }
}

/// Why an attempt failed.
#[derive(Debug, Clone)]
pub struct JobError {
    pub message: String,
    /// `false`: fail at once, without the remaining attempts
    /// (`PermanentJobError`).
    pub retryable: bool,
}

impl JobError {
    pub fn permanent(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retryable: false,
        }
    }
}

impl<E: std::fmt::Display> From<E> for JobError {
    fn from(err: E) -> Self {
        Self {
            message: err.to_string(),
            retryable: true,
        }
    }
}

/// One attempt of one job, as the handler receives it.
#[derive(Clone)]
pub struct Job {
    pub id: Value,
    pub name: String,
    pub payload: Value,
    /// This attempt, from 1.
    pub attempt: u32,
    pub tries: u32,
    /// The app (database, store, mail, ...).
    pub ctx: crate::Ctx,
}

type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;
type Handler = Arc<dyn Fn(Job) -> BoxFuture<Result<(), JobError>> + Send + Sync>;
type FailedHook = Arc<dyn Fn(Job, JobError) -> BoxFuture<()> + Send + Sync>;

struct Entry {
    handler: Handler,
    options: Option<JobOptions>,
    tries: Option<u32>,
    backoff: Option<Backoff>,
    timeout: Option<f64>,
    failed: Option<FailedHook>,
}

/// The jobs this app can run.
#[derive(Default)]
pub struct Jobs {
    entries: HashMap<String, Entry>,
    last: Option<String>,
}

impl Jobs {
    /// Registers the handler for jobs named `name` (`app/jobs/<name>` in
    /// Node). Chain `.tries()`, `.backoff()`, `.timeout()`, `.failed()`.
    pub fn job<F, Fut>(&mut self, name: &str, handler: F) -> &mut Self
    where
        F: Fn(Job) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<(), JobError>> + Send + 'static,
    {
        self.entries.insert(
            name.to_string(),
            Entry {
                handler: Arc::new(move |job| Box::pin(handler(job))),
                options: None,
                tries: None,
                backoff: None,
                timeout: None,
                failed: None,
            },
        );
        self.last = Some(name.to_string());
        self
    }

    fn last(&mut self) -> &mut Entry {
        let name = self.last.clone().expect("call job() first");
        self.entries.get_mut(&name).expect("the last job")
    }

    /// Attempts in total.
    pub fn tries(&mut self, tries: u32) -> &mut Self {
        self.last().tries = Some(tries.max(1));
        self
    }
    pub fn backoff(&mut self, backoff: Backoff) -> &mut Self {
        self.last().backoff = Some(backoff);
        self
    }
    /// Seconds an attempt may take.
    pub fn timeout(&mut self, seconds: f64) -> &mut Self {
        self.last().timeout = Some(seconds);
        self
    }
    /// Runs once, after the last attempt fails.
    pub fn failed<F, Fut>(&mut self, hook: F) -> &mut Self
    where
        F: Fn(Job, JobError) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        self.last().failed = Some(Arc::new(move |job, err| Box::pin(hook(job, err))));
        self
    }

    /// The job names this app handles.
    pub fn names(&self) -> Vec<String> {
        let mut names: Vec<String> = self.entries.keys().cloned().collect();
        names.sort();
        names
    }

    fn options(&self, name: &str, defaults: &JobOptions) -> JobOptions {
        let entry = &self.entries[name];
        let mut o = entry.options.clone().unwrap_or_else(|| defaults.clone());
        if let Some(t) = entry.tries {
            o.tries = t;
        }
        if let Some(b) = &entry.backoff {
            o.backoff = b.clone();
        }
        if let Some(t) = entry.timeout {
            o.timeout = t;
        }
        o
    }
}

/// The queue worker: `queue:work`.
pub(crate) struct Worker {
    pub jobs: Arc<Jobs>,
    pub shared: Arc<Shared>,
    pub poll: Duration,
    pub batch: u64,
}

fn random_fraction() -> f64 {
    let mut b = [0u8; 8];
    let _ = getrandom::fill(&mut b);
    (u64::from_le_bytes(b) >> 11) as f64 / (1u64 << 53) as f64
}

impl Worker {
    fn db(&self) -> Result<&Db, DbError> {
        self.shared.db.as_ref().map_err(|e| DbError::new(e.clone()))
    }

    // Pending jobs this worker handles that may run now, oldest first.
    async fn due(&self, delays: bool) -> Result<Vec<Row>, DbError> {
        let db = self.db()?;
        let names = self.jobs.names();
        let pending = || {
            db.table("jobs")
                .where_eq("status", "pending")
                .where_in("job", names.clone())
        };
        if !delays {
            return pending().order_by("id", Direction::Asc).limit(self.batch).get().await;
        }
        let mut rows = pending()
            .where_null("available_at")
            .order_by("id", Direction::Asc)
            .limit(self.batch)
            .get()
            .await?;
        rows.extend(
            pending()
                .where_op("available_at", "<=", now_iso())
                .order_by("id", Direction::Asc)
                .limit(self.batch)
                .get()
                .await?,
        );
        rows.sort_by_key(|r| r.get("id").and_then(as_i64).unwrap_or(0));
        rows.truncate(self.batch as usize);
        Ok(rows)
    }

    async fn run_job(&self, row: Row, defaults: &JobOptions, delays: bool) -> Result<(), DbError> {
        let db = self.db()?.clone();
        let id = row.get("id").cloned().unwrap_or(Value::Null);
        let name = row.get("job").and_then(Value::as_str).unwrap_or_default().to_string();
        let attempt = row.get("attempts").and_then(as_i64).unwrap_or(0) as u32 + 1;
        let options = self.jobs.options(&name, defaults);
        let entry = &self.jobs.entries[&name];
        let started = std::time::Instant::now();
        let payload = row
            .get("payload")
            .and_then(Value::as_str)
            .map(serde_json::from_str::<Value>);
        let job = Job {
            id: id.clone(),
            name: name.clone(),
            payload: match &payload {
                Some(Ok(v)) => v.clone(),
                _ => Value::Null,
            },
            attempt,
            tries: options.tries,
            ctx: crate::Ctx::for_worker(self.shared.clone()),
        };
        let what = format!("Job #{} ({name})", crate::auth::sessions::js_string(&id));
        if options.tries > 1 {
            tracing::info!("{what} started (attempt {attempt} of {})", options.tries);
        } else {
            tracing::info!("{what} started");
        }
        let outcome = match payload {
            Some(Err(err)) => Err(JobError::from(format!("The payload isn't JSON: {err}"))),
            _ => {
                let work = (entry.handler)(job.clone());
                if options.timeout > 0.0 {
                    match tokio::time::timeout(Duration::from_secs_f64(options.timeout), work).await {
                        Ok(result) => result,
                        Err(_) => Err(JobError::from(format!("Job timed out after {}s", options.timeout))),
                    }
                } else {
                    // A panic is a failed attempt, not a dead worker.
                    match tokio::spawn(work).await {
                        Ok(result) => result,
                        Err(err) => Err(JobError::from(format!("the job panicked: {err}"))),
                    }
                }
            }
        };
        let jobs = || db.table("jobs").where_eq("id", id.clone());
        match outcome {
            Ok(()) => {
                jobs()
                    .touch_update(row! { "status" => "done", "attempts" => attempt, "error" => Value::Null })
                    .await?;
                tracing::info!("{what} done in {}s", started.elapsed().as_secs_f64().round());
            }
            Err(err) if err.retryable && attempt < options.tries => {
                let delay = options.backoff_seconds(attempt, random_fraction());
                let mut values = row! { "status" => "pending", "attempts" => attempt, "error" => err.message.clone() };
                if delays {
                    values.insert(
                        "available_at".into(),
                        json!(iso_from_ms(now_ms() + (delay * 1000.0) as i64)),
                    );
                }
                jobs().touch_update(values).await?;
                if delays && delay > 0.0 {
                    tracing::warn!("{what} failed, retrying in {}s: {}", delay.round(), err.message);
                } else {
                    tracing::warn!("{what} failed, retrying: {}", err.message);
                }
            }
            Err(err) => {
                jobs()
                    .touch_update(row! { "status" => "failed", "attempts" => attempt, "error" => err.message.clone() })
                    .await?;
                if attempt > 1 {
                    tracing::error!("{what} failed after {attempt} attempts: {}", err.message);
                } else {
                    tracing::error!("{what} failed: {}", err.message);
                }
                if let Some(hook) = &entry.failed {
                    hook(job, err).await;
                }
            }
        }
        Ok(())
    }

    /// Polls until SIGINT/SIGTERM; the running job finishes first.
    pub(crate) async fn run(self) -> Result<(), DbError> {
        let db = self.db()?.clone();
        let delays = db.columns("jobs").await?.iter().any(|c| c == "available_at");
        if !delays {
            tracing::warn!(
                "The jobs table has no available_at column, so retries run without backoff. Run \"tylix make:queue-retries\" then \"tylix migrate\"."
            );
        }
        let defaults = JobOptions::from_env(&self.shared.env);
        println!(
            "Queue worker running ({} job type(s): {}) — polling every {}s for pending jobs...",
            self.jobs.names().len(),
            self.jobs.names().join(", "),
            self.poll.as_secs_f64()
        );
        let stopping = Arc::new(AtomicBool::new(false));
        {
            let stopping = stopping.clone();
            tokio::spawn(async move {
                crate::app::shutdown_signal().await;
                println!("\nFinishing the current job, then stopping...");
                stopping.store(true, Ordering::SeqCst);
            });
        }
        let mut tick = tokio::time::interval(self.poll);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        while !stopping.load(Ordering::SeqCst) {
            tick.tick().await;
            let batch = match self.due(delays).await {
                Ok(batch) => batch,
                Err(err) => {
                    tracing::error!("Queue polling error: {err}");
                    continue;
                }
            };
            for row in batch {
                if stopping.load(Ordering::SeqCst) {
                    break;
                }
                // Claim it: only one worker's update changes a pending job.
                let claimed = db
                    .table("jobs")
                    .where_eq("id", row.get("id").cloned().unwrap_or(Value::Null))
                    .where_eq("status", "pending")
                    .touch_update(row! { "status" => "processing" })
                    .await;
                match claimed {
                    Ok(1) => {
                        if let Err(err) = self.run_job(row, &defaults, delays).await {
                            tracing::error!("Queue error: {err}");
                        }
                    }
                    Ok(_) => {}
                    Err(err) => tracing::error!("Queue error: {err}"),
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_like_retry_js() {
        let list = JobOptions {
            backoff: Backoff::List(vec![10.0, 60.0, 300.0]),
            ..Default::default()
        };
        assert_eq!(
            [1, 2, 3, 4].map(|a| list.backoff_seconds(a, 0.5)),
            [10.0, 60.0, 300.0, 300.0]
        );
        let exp = JobOptions {
            backoff: Backoff::Exponential,
            max_backoff: 8.0,
            ..Default::default()
        };
        assert_eq!(exp.backoff_seconds(1, 0.0), 0.5);
        assert_eq!(exp.backoff_seconds(4, 1.0), 8.0);
        assert_eq!(exp.backoff_seconds(10, 1.0), 8.0, "capped");
        let env = Env::from_map(HashMap::from([
            ("QUEUE_TRIES".into(), "3".into()),
            ("QUEUE_BACKOFF".into(), "5,10".into()),
        ]));
        let o = JobOptions::from_env(&env);
        assert_eq!(o.tries, 3);
        assert_eq!(o.backoff, Backoff::List(vec![5.0, 10.0]));
    }
}
