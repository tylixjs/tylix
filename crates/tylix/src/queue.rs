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
//!
//! The table is kept healthy as in Node (`@tylix/core`'s
//! `queue/maintenance.js`): a running job's `updated_at` is refreshed every
//! 30 s; a `processing` job with no heartbeat for 5 minutes lost its worker
//! and goes back to `pending`, the lost run counting as an attempt; `done`
//! jobs older than `QUEUE_KEEP_DONE_DAYS` (7) are deleted every hour.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::sync::{Notify, OnceCell, Semaphore, watch};
use tokio::task::JoinSet;
use tylix_core::time::{iso_from_ms, now_iso, now_ms};
use tylix_core::{Env, trace};
use tylix_db::{Db, DbError, Direction, Row, as_i64, row};

use crate::shared::Shared;

const HEARTBEAT: Duration = Duration::from_secs(30);
const STALE_MS: i64 = 5 * 60_000;
const RECLAIM_EVERY_MS: i64 = 60_000;
const PRUNE_EVERY_MS: i64 = 60 * 60_000;
const KEEP_DONE_DAYS: f64 = 7.0;
const MAINTENANCE_BATCH: u64 = 1000;
/// The error a job reclaimed from a stopped worker carries (Node's
/// `RECLAIMED_ERROR`).
pub const RECLAIMED_ERROR: &str = "The worker stopped while running this job (no heartbeat for 5 minutes).";

/// Announces a new job on PostgreSQL; the payload is the job's name. Node
/// and Go use the same channel.
const NOTIFY_CHANNEL: &str = "tylix_jobs";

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
    if !trace::enabled() {
        return store(db, job, payload, delay, None).await;
    }
    let span = trace::Span::start_as(trace::Kind::Producer, None, format!("dispatch {job}"));
    span.set("messaging.system", "tylix");
    span.set("messaging.operation.name", "send");
    span.set("messaging.destination.name", job);
    let row = span
        .scope(async {
            let parent = if stores_trace(db).await {
                trace::traceparent()
            } else {
                None
            };
            store(db, job, payload, delay, parent).await
        })
        .await;
    if let Err(err) = &row {
        span.fail(err);
    }
    span.end();
    row
}

/// Whether the jobs table has the `traceparent` column (`tylix
/// make:queue-tracing`), which ties a job to the request that queued it.
/// Asked once: an app has one jobs table.
async fn stores_trace(db: &Db) -> bool {
    static KNOWN: OnceCell<bool> = OnceCell::const_new();
    KNOWN
        .get_or_try_init(|| async {
            db.columns("jobs")
                .await
                .map(|columns| columns.iter().any(|c| c == "traceparent"))
        })
        .await
        .copied()
        .unwrap_or(false)
}

async fn store(db: &Db, job: &str, payload: Value, delay: Delay, parent: Option<String>) -> Result<Row, DbError> {
    let mut values = row! {
        "job" => job,
        "payload" => payload.to_string(),
        "status" => "pending",
        "attempts" => 0,
    };
    if let Some(parent) = parent {
        values.insert("traceparent".into(), parent.into());
    }
    // Only set when delayed, so a jobs table made before retries (no
    // available_at column) keeps working for jobs that run at once.
    if delay.0 > 0 {
        values.insert(
            "available_at".into(),
            Value::from(iso_from_ms(now_ms() + delay.0 as i64 * 1000)),
        );
    }
    let row = db.table("jobs").create(values).await.map_err(|err| {
        if delay.0 > 0 && err.message().contains("available_at") {
            DbError::new("dispatch with a delay needs the available_at column on the jobs table. Run \"tylix make:queue-retries\" then \"tylix migrate\".")
        } else {
            err
        }
    })?;
    if delay.0 == 0 && db.can_listen() {
        // Waiting workers look at once (Node's and Go's too). In a
        // transaction it is sent when that commits. The job is stored either
        // way: a worker that hears nothing finds it at its next poll.
        let _ = db
            .get(
                "SELECT CAST(pg_notify(?, ?) AS TEXT) AS sent",
                &[Value::from(NOTIFY_CHANNEL), Value::from(job)],
            )
            .await;
    }
    Ok(row)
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
    /// How many due jobs to read at a time.
    pub batch: u64,
    /// How many run at the same time.
    pub concurrency: usize,
}

/// How many jobs a worker runs at the same time: `QUEUE_CONCURRENCY` (or
/// `queue.concurrency` in `tylix.config`), else 1.
pub(crate) fn concurrency_from_env(env: &Env) -> usize {
    env.get_non_empty("QUEUE_CONCURRENCY")
        .and_then(|v| v.trim().parse::<f64>().ok())
        .filter(|n| *n >= 1.0)
        .map_or(1, |n| n.min(1000.0) as usize)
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

    /// Puts this worker's `processing` jobs with no heartbeat for 5 minutes
    /// back on the queue, the lost run counting as an attempt; returns
    /// their ids.
    async fn reclaim_stale(&self) -> Result<Vec<Value>, DbError> {
        let db = self.db()?;
        let stale = db
            .table("jobs")
            .where_eq("status", "processing")
            .where_in("job", self.jobs.names())
            .where_op("updated_at", "<", iso_from_ms(now_ms() - STALE_MS))
            .order_by("id", Direction::Asc)
            .limit(MAINTENANCE_BATCH)
            .get()
            .await?;
        let mut reclaimed = Vec::new();
        for job in stale {
            let id = job.get("id").cloned().unwrap_or(Value::Null);
            let attempts = job.get("attempts").and_then(as_i64).unwrap_or(0) + 1;
            // Check-and-set: if another worker reclaimed it first, nothing changes.
            let changed = db
                .table("jobs")
                .where_eq("id", id.clone())
                .where_eq("status", "processing")
                .touch_update(row! { "status" => "pending", "attempts" => attempts, "error" => RECLAIMED_ERROR })
                .await?;
            if changed == 1 {
                reclaimed.push(id);
            }
        }
        Ok(reclaimed)
    }

    /// Deletes this worker's `done` jobs older than `days` days, a batch at
    /// a time; returns how many.
    async fn prune_done(&self, days: f64) -> Result<u64, DbError> {
        if days <= 0.0 {
            return Ok(0);
        }
        let db = self.db()?;
        let cutoff = iso_from_ms(now_ms() - (days * 86_400_000.0) as i64);
        let mut total = 0;
        loop {
            let ids = db
                .table("jobs")
                .where_eq("status", "done")
                .where_in("job", self.jobs.names())
                .where_op("updated_at", "<", cutoff.clone())
                .order_by("id", Direction::Asc)
                .limit(MAINTENANCE_BATCH)
                .pluck("id")
                .await?;
            if ids.is_empty() {
                return Ok(total);
            }
            let batch = ids.len() as u64;
            total += db
                .table("jobs")
                .where_in("id", ids)
                .where_eq("status", "done")
                .delete()
                .await?;
            if batch < MAINTENANCE_BATCH {
                return Ok(total);
            }
        }
    }

    /// Before a batch: reclaim (first poll, then every minute) and prune
    /// (every hour).
    async fn maintain(&self, last_reclaim: &mut i64, last_prune: &mut i64, keep_done_days: f64) {
        let now = now_ms();
        if now - *last_reclaim >= RECLAIM_EVERY_MS {
            *last_reclaim = now;
            match self.reclaim_stale().await {
                Ok(ids) if !ids.is_empty() => {
                    let list: Vec<String> = ids.iter().map(crate::auth::sessions::js_string).collect();
                    tracing::warn!(
                        "Put {} job(s) whose worker stopped back on the queue: #{}",
                        ids.len(),
                        list.join(", #")
                    );
                }
                Ok(_) => {}
                Err(err) => tracing::error!("Queue maintenance error: {err}"),
            }
        }
        if now - *last_prune >= PRUNE_EVERY_MS {
            *last_prune = now;
            match self.prune_done(keep_done_days).await {
                Ok(0) => {}
                Ok(n) => tracing::info!("Deleted {n} finished job(s) older than {keep_done_days} day(s)"),
                Err(err) => tracing::error!("Queue maintenance error: {err}"),
            }
        }
    }

    // The job as a span: part of the trace of the request that queued it,
    // when the jobs table keeps that (the traceparent column).
    async fn run_job(&self, row: Row, defaults: &JobOptions, delays: bool) -> Result<(), DbError> {
        let id = row.get("id").cloned().unwrap_or(Value::Null);
        let name = row.get("job").and_then(Value::as_str).unwrap_or_default().to_string();
        let attempt = row.get("attempts").and_then(as_i64).unwrap_or(0) as u32 + 1;
        let parent = row.get("traceparent").and_then(Value::as_str);
        let span = trace::Span::start_as(trace::Kind::Consumer, parent, format!("job {name}"));
        span.set("messaging.system", "tylix");
        span.set("messaging.operation.name", "process");
        span.set("messaging.destination.name", name.as_str());
        span.set("messaging.message.id", crate::auth::sessions::js_string(&id));
        span.set("tylix.job.attempt", attempt);
        let result = span
            .scope(self.run_attempt(row, (id, name, attempt), defaults, delays, &span))
            .await;
        span.end();
        result
    }

    async fn run_attempt(
        &self,
        row: Row,
        (id, name, attempt): (Value, String, u32),
        defaults: &JobOptions,
        delays: bool,
        span: &trace::Span,
    ) -> Result<(), DbError> {
        let db = self.db()?.clone();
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
        let jobs = || db.table("jobs").where_eq("id", id.clone());
        // Reclaimed from a worker that stopped, with no attempts left: the
        // lost run was its last.
        let attempts = attempt - 1;
        if attempts >= options.tries {
            let message = row
                .get("error")
                .and_then(Value::as_str)
                .filter(|e| !e.is_empty())
                .unwrap_or(RECLAIMED_ERROR)
                .to_string();
            jobs()
                .touch_update(row! { "status" => "failed", "attempts" => attempts, "error" => message.clone() })
                .await?;
            tracing::error!("{what} failed after {attempts} attempt(s): {message}");
            if let Some(hook) = &entry.failed {
                let job = Job {
                    attempt: attempts,
                    ..job
                };
                hook(job, JobError::from(message)).await;
            }
            return Ok(());
        }
        if options.tries > 1 {
            tracing::info!("{what} started (attempt {attempt} of {})", options.tries);
        } else {
            tracing::info!("{what} started");
        }
        // Other workers can tell this job is still running from updated_at.
        let heartbeat = {
            let db = db.clone();
            let id = id.clone();
            tokio::spawn(async move {
                let mut tick = tokio::time::interval(HEARTBEAT);
                tick.tick().await; // the first tick is immediate
                loop {
                    tick.tick().await;
                    let beat = db
                        .table("jobs")
                        .where_eq("id", id.clone())
                        .where_eq("status", "processing")
                        .touch_update(Row::new())
                        .await;
                    if let Err(err) = beat {
                        tracing::warn!("Job heartbeat failed: {err}");
                    }
                }
            })
        };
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
                    match tokio::spawn(trace::carry(work)).await {
                        Ok(result) => result,
                        Err(err) => Err(JobError::from(format!("the job panicked: {err}"))),
                    }
                }
            }
        };
        heartbeat.abort();
        if let Err(err) = &outcome {
            span.fail(&err.message);
        }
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

    /// Works until SIGINT/SIGTERM; the running jobs finish first.
    ///
    /// While there are jobs it takes the next ones at once. With none left
    /// it looks again after `poll`, or as soon as one is dispatched on
    /// PostgreSQL (`LISTEN`/`NOTIFY`).
    pub(crate) async fn run(self) -> Result<(), DbError> {
        println!(
            "Queue worker running ({} job type(s): {}) — polling every {}s for pending jobs...",
            self.jobs.names().len(),
            self.jobs.names().join(", "),
            self.poll.as_secs_f64()
        );
        if self.concurrency > 1 {
            println!("Up to {} jobs at the same time.", self.concurrency);
        }
        let (stop, stopping) = watch::channel(false);
        tokio::spawn(async move {
            crate::app::shutdown_signal().await;
            println!("\nFinishing the current job, then stopping...");
            let _ = stop.send(true);
        });
        self.work(stopping).await
    }

    async fn work(self, mut stopping: watch::Receiver<bool>) -> Result<(), DbError> {
        let db = self.db()?.clone();
        let delays = db.columns("jobs").await?.iter().any(|c| c == "available_at");
        if !delays {
            tracing::warn!(
                "The jobs table has no available_at column, so retries run without backoff. Run \"tylix make:queue-retries\" then \"tylix migrate\"."
            );
        }
        let defaults = JobOptions::from_env(&self.shared.env);
        let keep_done_days = self
            .shared
            .env
            .get_non_empty("QUEUE_KEEP_DONE_DAYS")
            .and_then(|v| v.trim().parse::<f64>().ok())
            .filter(|n| *n >= 0.0)
            .unwrap_or(KEEP_DONE_DAYS);
        let (mut last_reclaim, mut last_prune) = (0, 0);
        let wake = Arc::new(Notify::new());
        let listener = db.can_listen().then(|| {
            let names = self.jobs.names().iter().map(ToString::to_string).collect();
            tokio::spawn(listen(db.clone(), names, wake.clone()))
        });
        let slots = Arc::new(Semaphore::new(self.concurrency));
        let mut running = JoinSet::new();
        let mut tick = tokio::time::interval(self.poll);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let this = Arc::new(self);
        'work: while !*stopping.borrow() {
            // No use in looking before there is room for one more.
            tokio::select! {
                room = slots.acquire() => drop(room),
                _ = stopping.wait_for(|stop| *stop) => break 'work,
            }
            while running.try_join_next().is_some() {}
            this.maintain(&mut last_reclaim, &mut last_prune, keep_done_days).await;
            let batch = this.due(delays).await.unwrap_or_else(|err| {
                tracing::error!("Queue polling error: {err}");
                Vec::new()
            });
            let mut more = !batch.is_empty();
            for row in batch {
                let slot = tokio::select! {
                    slot = slots.clone().acquire_owned() => slot,
                    _ = stopping.wait_for(|stop| *stop) => break 'work,
                };
                // Claim it: only one worker's update changes a pending job.
                // Not before it can start, so it never waits while it counts
                // as running.
                let claimed = db
                    .table("jobs")
                    .where_eq("id", row.get("id").cloned().unwrap_or(Value::Null))
                    .where_eq("status", "pending")
                    .touch_update(row! { "status" => "processing" })
                    .await;
                match claimed {
                    Ok(1) => {
                        let (this, defaults) = (this.clone(), defaults.clone());
                        running.spawn(async move {
                            let _slot = slot;
                            if let Err(err) = this.run_job(row, &defaults, delays).await {
                                tracing::error!("Queue error: {err}");
                            }
                        });
                    }
                    Ok(_) => {}
                    Err(err) => {
                        tracing::error!("Queue error: {err}");
                        more = false; // the database is in trouble: wait for the next poll
                    }
                }
            }
            if more {
                continue;
            }
            tokio::select! {
                _ = tick.tick() => {}
                () = wake.notified() => {}
                _ = stopping.wait_for(|stop| *stop) => {}
            }
        }
        if let Some(listener) = listener {
            listener.abort();
        }
        while running.join_next().await.is_some() {}
        Ok(())
    }
}

/// Wakes the worker when a job of its own is dispatched. Polling goes on as
/// before, so a lost connection only means a job waits for it.
async fn listen(db: Db, names: Vec<String>, wake: Arc<Notify>) {
    let mut wait = Duration::from_secs(1);
    loop {
        if let Ok(mut listener) = db.listen(NOTIFY_CHANNEL).await {
            wait = Duration::from_secs(1);
            while let Some(job) = listener.next().await {
                if names.contains(&job) {
                    wake.notify_one();
                }
            }
        }
        tokio::time::sleep(wait).await;
        wait = (wait * 2).min(Duration::from_secs(30));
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
