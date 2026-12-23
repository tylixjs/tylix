use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use tylix_auth::{Keyring, TokenSigner};
use tylix_core::{Env, metrics};
use tylix_db::Db;
use tylix_http::ServerConfig;

use crate::api::Router;

use crate::auth::{self, AuthParts, AuthState, DEV_AUTH_SECRET, SessionSettings, Sessions};
use crate::shared::Shared;
use crate::store::Store;

/// A Tylix app on the Rust backend: the pages and `public/` files the
/// Node build made, the app's routes, its database and (with
/// [`App::auth`]) sign-up, login and sessions.
///
/// ```ignore
/// static PACK: &[u8] = tylix::include_pack!();
///
/// fn main() {
///     tylix::App::new().pack(PACK).auth().routes(routes::all).run();
/// }
/// ```
pub struct App {
    http: tylix_http::App,
    base_dir: PathBuf,
    router: Router,
    auth: Option<Option<SessionSettings>>,
    event_hooks: auth::EventHooks,
    permission_rules: Vec<(String, crate::permissions::Rule)>,
    jobs: crate::queue::Jobs,
    channels: crate::channels::Channels,
    seeders: crate::tasks::Seeders,
    schedule: crate::tasks::Schedule,
}

impl Default for App {
    fn default() -> Self {
        Self::new()
    }
}

impl App {
    /// An app in the current folder, configured from its `.env` files and
    /// the environment.
    pub fn new() -> Self {
        // A test client (tylix::testing) building the app: its folder and
        // test environment.
        if let Some((dir, shell)) = crate::testing::building() {
            let http = tylix_http::App::load(&dir, Some(shell))
                .maintenance_file(dir.join(tylix_http::maintenance::MAINTENANCE_FILE));
            return Self::from_http(http, dir);
        }
        Self::from_http(tylix_http::App::new(), PathBuf::from("."))
    }

    fn from_http(http: tylix_http::App, base_dir: PathBuf) -> Self {
        Self {
            http,
            base_dir,
            router: Router::new(),
            auth: None,
            event_hooks: auth::EventHooks::default(),
            permission_rules: Vec::new(),
            jobs: Default::default(),
            channels: Default::default(),
            seeders: Default::default(),
            schedule: Default::default(),
        }
    }

    /// An app in `base_dir` configured from `env` (relative paths, such as
    /// a SQLite file, are relative to `base_dir`).
    pub fn with_env(env: Env, base_dir: impl Into<PathBuf>) -> Self {
        let base_dir = base_dir.into();
        Self {
            // "tylix off": the app folder's storage/framework/maintenance.json.
            http: tylix_http::App::with_env(env)
                .maintenance_file(base_dir.join(tylix_http::maintenance::MAINTENANCE_FILE)),
            base_dir,
            router: Router::new(),
            auth: None,
            event_hooks: auth::EventHooks::default(),
            permission_rules: Vec::new(),
            jobs: Default::default(),
            channels: Default::default(),
            seeders: Default::default(),
            schedule: Default::default(),
        }
    }

    pub fn env(&self) -> &Env {
        self.http.env()
    }

    pub fn config(&self) -> &ServerConfig {
        self.http.config()
    }

    /// Changes the server settings.
    pub fn configure(mut self, f: impl Fn(&mut ServerConfig) + Send + 'static) -> Self {
        self.http = self.http.configure(f);
        self
    }

    /// Serves the pages and files of a pack embedded with
    /// [`crate::include_pack!`].
    pub fn pack(mut self, bytes: &'static [u8]) -> Self {
        self.http = self.http.pack(bytes);
        self
    }

    /// Serves a pack file read at startup.
    pub fn pack_file(mut self, file: impl AsRef<Path>) -> Self {
        let public = self.base_dir.join("public");
        self.http = self.http.pack_file(file, public);
        self
    }

    /// Serves `.tylix/pages` and `public/` from the app folder on disk.
    pub fn app_dir(mut self, dir: impl AsRef<Path>) -> Self {
        self.http = self.http.app_dir(dir);
        self
    }

    /// The app's routes, matched before pages and files. Each describes
    /// its types for the typed client (see [`crate::api`]).
    pub fn routes(mut self, f: impl FnOnce(&mut Router)) -> Self {
        f(&mut self.router);
        self
    }

    /// Sign-up, login and sessions (the routes of `tylix make:auth`'s
    /// AuthController), on the app's `users` and `auth_sessions` tables.
    /// The access token lifts `auth.tokenExpiresInSeconds` from
    /// `tylix.config` (15 minutes by default, at most an hour).
    pub fn auth(mut self) -> Self {
        self.auth = Some(None);
        self
    }

    /// [`App::auth`] with other session lifetimes.
    pub fn auth_with(mut self, settings: SessionSettings) -> Self {
        self.auth = Some(Some(settings));
        self
    }

    /// Runs for each event the auth routes record in `auth_events` (see
    /// [`AuthEvent`](crate::auth::AuthEvent)): send your own alerts from it.
    /// It runs before the answer, so work that takes long belongs in a job.
    ///
    /// ```text
    /// .on_auth_event(|ctx, event| async move {
    ///     if event.kind == "login.failed" { tracing::warn!("failed sign-in from {}", event.ip); }
    /// })
    /// ```
    pub fn on_auth_event<F, Fut>(mut self, hook: F) -> Self
    where
        F: Fn(crate::Ctx, auth::AuthEvent) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        self.event_hooks
            .0
            .push(std::sync::Arc::new(move |ctx, event| Box::pin(hook(ctx, event))));
        self
    }

    /// A resource rule for [`Ctx::can_on`](crate::Ctx::can_on):
    /// `.permission_rule("posts.update", |c| c.granted || c.resource["user_id"] == c.user["id"])`.
    pub fn permission_rule(
        mut self,
        permission: &str,
        rule: impl Fn(&crate::permissions::RuleInput<'_>) -> bool + Send + Sync + 'static,
    ) -> Self {
        self.permission_rules
            .push((permission.to_string(), std::sync::Arc::new(rule)));
        self
    }

    /// The jobs this app runs with `queue:work` (see [`crate::queue`]).
    pub fn jobs(mut self, f: impl FnOnce(&mut crate::queue::Jobs)) -> Self {
        f(&mut self.jobs);
        self
    }

    /// The channels this app serves with `channels:work` (see
    /// [`crate::channels`]).
    pub fn channels(mut self, f: impl FnOnce(&mut crate::channels::Channels)) -> Self {
        f(&mut self.channels);
        self
    }

    /// The seeders `db:seed` runs, in order (see [`crate::tasks`]).
    pub fn seeders(mut self, f: impl FnOnce(&mut crate::tasks::Seeders)) -> Self {
        f(&mut self.seeders);
        self
    }

    /// The tasks `schedule:work` runs (see [`crate::tasks`]).
    pub fn schedule(mut self, f: impl FnOnce(&mut crate::tasks::Schedule)) -> Self {
        f(&mut self.schedule);
        self
    }

    /// What the app's routes take and return, as `TYLIX_DESCRIBE=1`
    /// prints it (see [`crate::api`]), with its job, channel and seeder
    /// names and its scheduled tasks.
    pub fn describe(mut self) -> serde_json::Value {
        if self.auth.is_some() {
            auth::routes(&mut self.router);
        }
        let mut description = self.router.describe();
        description["jobs"] = serde_json::json!(self.jobs.names());
        description["channels"] = serde_json::json!(self.channels.names());
        description["seeders"] = serde_json::json!(self.seeders.names());
        description["schedule"] = serde_json::json!(self.schedule.describe());
        // A server-rendered hosted frontend: the build its render workers
        // must report, for `tylix doctor`.
        if let Some(build) = self.http.server_build() {
            description["serverBuild"] = serde_json::json!(build);
        }
        description
    }

    fn finish(self) -> tylix_http::App {
        self.build().0
    }

    fn build(
        mut self,
    ) -> (
        tylix_http::App,
        Arc<Shared>,
        crate::queue::Jobs,
        crate::channels::Channels,
    ) {
        let jobs = std::mem::take(&mut self.jobs);
        let channels = std::mem::take(&mut self.channels);
        let env = self.http.env().clone();
        let production = self.http.config().production;
        let pack = self.http.pack_handle();
        let mut http = self.http;
        let mut router = self.router;
        let tracing = crate::tracing_export::start(&env).unwrap_or_else(|err| {
            http = std::mem::take(&mut http).fail(err);
            false
        });
        let db = Db::from_env(&env, &self.base_dir).map_err(|e| e.message().to_string());
        let store = match Store::from_env(&env, db.as_ref().ok()) {
            Ok(store) => Some(store),
            Err(err) => {
                http = http.fail(err);
                None
            }
        };
        let mailer = crate::mail::mailer(&env, db.as_ref().ok(), pack, self.base_dir.clone());

        // Roles and permissions: when the app has app/permissions (its
        // options are in the resolved config) or registered rules.
        let permissions = match (&db, env.config("permissions")) {
            (Ok(db), config) if config.is_some() || !self.permission_rules.is_empty() => {
                let mut p = crate::permissions::Permissions::new(db.clone(), config);
                for (name, rule) in self.permission_rules {
                    p = p.rule(&name, move |input| rule(input));
                }
                Some(p)
            }
            _ => None,
        };

        let mut auth_state = None;
        if let Some(settings) = self.auth {
            let settings = settings.unwrap_or_else(|| session_settings(&env));
            match (&db, &store, auth_keyring(&env, production)) {
                (Err(err), _, _) => http = http.fail(err.clone()),
                (_, _, Err(err)) => http = http.fail(err),
                (Ok(db), Some(store), Ok(keyring)) => {
                    let sessions = Sessions::new(db.clone(), TokenSigner::new(keyring), settings, production);
                    auth_state = Some(Arc::new(AuthState::new(
                        sessions,
                        AuthParts {
                            db: db.clone(),
                            store: store.clone(),
                            mailer: mailer.clone(),
                            env: env.clone(),
                            permissions: permissions.clone(),
                            production,
                            event_hooks: self.event_hooks,
                        },
                    )));
                    auth::routes(&mut router);
                }
                (Ok(_), None, Ok(_)) => {}
            }
        }

        http = http.routes(|r| {
            r.absorb(router.into_http());
        });
        if let Ok(db) = &db {
            watch_queries(db, http.config());
            if tracing {
                db.on_query(|q| tylix_core::trace::query(q.driver, q.sql, q.duration, q.error));
            }
            if http.config().metrics {
                let db = db.clone();
                http = http.metrics_source(move || {
                    let db = db.clone();
                    async move { set_database_gauges(&db).await }
                });
            }
            let db = db.clone();
            http = http.readiness_check("database", move || {
                let db = db.clone();
                async move { db.ping().await.map_err(|e| e.message().to_string()) }
            });
        }
        let cache = store.clone().map(crate::cache::Cache::new);
        if let Some(cache) = cache.clone() {
            // Rendered pages kept by a route rule (`cache: { server }`).
            http = http.page_cache(move |name, ttl, stale, compute| {
                let cache = cache.clone();
                async move {
                    cache
                        .remember_stale(&name, ttl, stale, move || async move {
                            Ok::<_, std::convert::Infallible>(compute().await)
                        })
                        .await
                        .map_err(|e| e.to_string())
                }
            });
        }
        if let Some(store) = store.clone().filter(|s| s.is_shared()) {
            // Route rules' rate limits count across workers and servers.
            http = http.shared_rule_counter(move |key, ttl_ms| {
                let store = store.clone();
                async move {
                    store
                        .increment(&key, 1, Some(ttl_ms as i64))
                        .await
                        .map_err(|e| e.to_string())
                }
            });
        }
        if let Some(store) = store.clone().filter(|s| s.driver() == "redis") {
            http = http.readiness_check("store", move || {
                let store = store.clone();
                async move { store.ping().await.map_err(|e| e.to_string()) }
            });
        }
        let shared = Arc::new(Shared {
            env,
            db,
            cache,
            store,
            mailer,
            auth: auth_state,
            permissions,
            documents: crate::documents::Renderer::new(crate::documents::Options {
                dir: self.base_dir.clone(),
                ..Default::default()
            }),
            base_dir: self.base_dir,
            storage: std::sync::OnceLock::new(),
        });
        (http.extension(shared.clone()), shared, jobs, channels)
    }

    /// The server and what its requests share (for tylix::testing).
    pub(crate) fn into_parts(self) -> (tylix_http::App, Arc<Shared>) {
        let (http, shared, _, _) = self.build();
        (http, shared)
    }

    /// The finished router (for tests, or to serve it yourself).
    pub fn into_router(self) -> io::Result<axum::Router> {
        self.finish().into_router()
    }

    /// Listens on `PORT` until SIGINT/SIGTERM; `on_listen` gets the port.
    pub async fn serve_with(self, on_listen: impl FnOnce(u16)) -> io::Result<()> {
        self.finish().serve_with(on_listen).await
    }

    pub async fn serve(self) -> io::Result<()> {
        self.finish().serve().await
    }

    /// Sets up logging, starts a Tokio runtime and serves until stopped.
    /// Exits with status 1 if the server can't start.
    ///
    /// With `TYLIX_DESCRIBE=1` it prints [`App::describe`] as JSON instead
    /// and exits (the Tylix CLI reads it for the typed client).
    ///
    /// `queue:work` runs the queue worker instead (`--poll <ms>`, default
    /// 2000; `--concurrency <n>`, default 1), `channels:work` the channel server on `CHANNELS_PORT`,
    /// `db:seed` the seeders (`--class <name>` for one) and
    /// `schedule:work` the scheduler.
    pub fn run(self) {
        if std::env::var("TYLIX_DESCRIBE").as_deref() == Ok("1") {
            println!("{}", self.describe());
            return;
        }
        let args: Vec<String> = std::env::args().skip(1).collect();
        match args.first().map(String::as_str) {
            Some("queue:work") => self.run_worker(&args[1..]),
            Some("channels:work") => self.run_channels(),
            Some("db:seed") => self.run_seeders(&args[1..]),
            Some("schedule:work") => self.run_schedule(),
            Some(other) if !other.starts_with('-') => {
                eprintln!(
                    "✘ Unknown command \"{other}\". Run with no arguments for the server, or queue:work / channels:work / db:seed / schedule:work."
                );
                std::process::exit(2);
            }
            _ => self.finish().run(),
        }
        crate::tracing_export::flush();
    }

    fn runtime(env: &tylix_core::Env, production: bool) -> tokio::runtime::Runtime {
        tylix_http::logging::init(env, production);
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .unwrap_or_else(|err| {
                eprintln!("✘ Failed to start: {err}");
                std::process::exit(1)
            })
    }

    fn run_worker(self, args: &[String]) {
        let production = self.config().production;
        let poll = args
            .windows(2)
            .find(|w| w[0] == "--poll")
            .and_then(|w| w[1].parse::<u64>().ok())
            .unwrap_or(2000);
        let concurrency = match args
            .iter()
            .position(|a| a == "--concurrency")
            .map(|at| args.get(at + 1).map_or("", String::as_str))
            .or_else(|| args.iter().find_map(|a| a.strip_prefix("--concurrency=")))
        {
            None => crate::queue::concurrency_from_env(self.env()),
            Some(given) => given.parse::<usize>().ok().filter(|n| *n > 0).map_or_else(
                || {
                    eprintln!("✘ --concurrency must be a whole number above 0, got {given:?}.");
                    std::process::exit(1)
                },
                |n| n.min(1000),
            ),
        };
        let rt = Self::runtime(self.env(), production);
        let result = rt.block_on(async move {
            let (_, shared, jobs, _) = self.build();
            if jobs.names().is_empty() {
                return Err(
                    "This app registers no jobs: add them with App::jobs(|q| q.job(\"Name\", handler)).".to_string(),
                );
            }
            crate::queue::Worker {
                jobs: Arc::new(jobs),
                shared,
                poll: std::time::Duration::from_millis(poll.max(50)),
                batch: concurrency.max(5) as u64,
                concurrency,
            }
            .run()
            .await
            .map_err(|e| e.to_string())
        });
        if let Err(err) = result {
            eprintln!("✘ {err}");
            std::process::exit(1);
        }
    }

    fn run_seeders(mut self, args: &[String]) {
        let production = self.config().production;
        let only = args
            .windows(2)
            .find(|w| w[0] == "--class")
            .map(|w| w[1].clone())
            .or_else(|| args.iter().find_map(|a| a.strip_prefix("--class=").map(str::to_string)));
        let seeders = std::mem::take(&mut self.seeders);
        let rt = Self::runtime(self.env(), production);
        let result = rt.block_on(async move {
            let (_, shared, _, _) = self.build();
            seeders.run(shared, only.as_deref()).await
        });
        if let Err(err) = result {
            eprintln!("✘ {err}");
            std::process::exit(1);
        }
    }

    fn run_schedule(mut self) {
        let production = self.config().production;
        let schedule = std::mem::take(&mut self.schedule);
        let rt = Self::runtime(self.env(), production);
        let result = rt.block_on(async move {
            let (_, shared, _, _) = self.build();
            schedule.run(shared).await
        });
        if let Err(err) = result {
            eprintln!("✘ {err}");
            std::process::exit(1);
        }
    }

    fn run_channels(self) {
        let production = self.config().production;
        let port = self
            .env()
            .get_non_empty("CHANNELS_PORT")
            .and_then(|p| p.trim().parse::<u16>().ok())
            .unwrap_or(6001);
        let max_payload =
            crate::channels::max_payload_from_env(self.env().get_non_empty("CHANNELS_MAX_PAYLOAD").as_deref())
                .map_err(std::io::Error::other);
        let rt = Self::runtime(self.env(), production);
        let result = rt.block_on(async move {
            let (_, shared, _, channels) = self.build();
            if channels.is_empty() {
                return Err(std::io::Error::other(
                    "This app registers no channels: add them with App::channels(|c| c.channel(\"name\")).",
                ));
            }
            let max_payload = max_payload?;
            crate::channels::ChannelServer::with_limits(
                channels,
                shared.store.clone(),
                max_payload,
                crate::channels::DEFAULT_HEARTBEAT,
            )
            .serve(port, |port| {
                println!("Channel server listening on ws://localhost:{port}")
            })
            .await
        });
        if let Err(err) = result {
            eprintln!("✘ Failed to start the channel server: {err}");
            std::process::exit(1);
        }
    }
}

/// Resolves on SIGINT or SIGTERM.
pub(crate) async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        () = ctrl_c => {},
        () = terminate => {},
    }
}

// The generated AuthController's lifetimes, with the access token from
// auth.tokenExpiresInSeconds (default 15 minutes, capped at an hour).
fn session_settings(env: &tylix_core::Env) -> SessionSettings {
    let mut settings = SessionSettings::default();
    if let Some(seconds) = env
        .config("auth.tokenExpiresInSeconds")
        .and_then(serde_json::Value::as_f64)
        && seconds > 0.0
    {
        settings.access_ttl_seconds = (seconds as u64).min(3600);
    }
    settings
}

// AUTH_SECRET (one secret, as the Node backend reads it). Production
// refuses a missing or default secret, and secrets under 32 characters.
fn auth_keyring(env: &Env, production: bool) -> Result<Keyring, String> {
    let secret = env.get_non_empty("AUTH_SECRET");
    if production && secret.as_deref().is_none_or(|s| s == DEV_AUTH_SECRET) {
        return Err("auth.secret is missing or still the public default dev secret. Set AUTH_SECRET in the environment before running the server (secrets are read from the environment only, never from tylix.config).".into());
    }
    let secret = secret.unwrap_or_else(|| DEV_AUTH_SECRET.into());
    let ring = if production {
        Keyring::strict([secret])
    } else {
        Keyring::new([secret])
    };
    ring.map_err(|e| e.to_string())
}

/// `db_query_duration_seconds` (`METRICS=true`) and the slow-query log
/// (`SLOW_QUERY_MS`), as on Node.
fn watch_queries(db: &Db, config: &tylix_http::ServerConfig) {
    let slow = config.slow_query_ms;
    let duration = config.metrics.then(|| {
        metrics::histogram(
            "db_query_duration_seconds",
            "Database statement duration by driver",
            &[0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1.0, 5.0],
            &["driver"],
        )
    });
    if slow == 0 && duration.is_none() {
        return;
    }
    db.on_query(move |q| {
        if let Some(duration) = &duration {
            duration.observe(q.duration.as_secs_f64(), &[q.driver]);
        }
        let ms = q.duration.as_millis() as u64;
        if slow > 0 && ms > slow && !q.failed {
            let sql = match q.sql.char_indices().nth(500) {
                Some((at, _)) => format!("{}…", &q.sql[..at]),
                None => q.sql.to_string(),
            };
            tracing::warn!(driver = q.driver, ms, sql, "Slow query");
        }
    });
}

async fn set_database_gauges(db: &Db) {
    let pool = db.pool_stats();
    let connections = metrics::gauge("db_pool_connections", "Open database connections by state", &["state"]);
    connections.set(pool.in_use as f64, &["used"]);
    connections.set(pool.idle as f64, &["idle"]);
    metrics::gauge("db_pool_max", "The most database connections the pool opens", &[]).set(pool.max as f64, &[]);
    // Without a jobs table there is nothing to report.
    if let Ok(pending) = db.table("jobs").where_eq("status", "pending").count().await {
        metrics::gauge("tylix_jobs_pending", "Queued jobs waiting for a worker", &[]).set(pending as f64, &[]);
    }
}
