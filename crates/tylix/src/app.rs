use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use tylix_auth::{Keyring, TokenSigner};
use tylix_core::Env;
use tylix_db::Db;
use tylix_http::ServerConfig;

use crate::api::Router;

use crate::auth::{self, AuthState, DEV_AUTH_SECRET, SessionSettings, Sessions};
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
    auth: Option<SessionSettings>,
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
        Self {
            http: tylix_http::App::new(),
            base_dir: PathBuf::from("."),
            router: Router::new(),
            auth: None,
        }
    }

    /// An app in `base_dir` configured from `env` (relative paths, such as
    /// a SQLite file, are relative to `base_dir`).
    pub fn with_env(env: Env, base_dir: impl Into<PathBuf>) -> Self {
        Self {
            http: tylix_http::App::with_env(env),
            base_dir: base_dir.into(),
            router: Router::new(),
            auth: None,
        }
    }

    pub fn env(&self) -> &Env {
        self.http.env()
    }

    pub fn config(&self) -> &ServerConfig {
        self.http.config()
    }

    /// Changes the server settings.
    pub fn configure(mut self, f: impl FnOnce(&mut ServerConfig)) -> Self {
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
    pub fn auth(self) -> Self {
        self.auth_with(SessionSettings::default())
    }

    /// [`App::auth`] with other session lifetimes.
    pub fn auth_with(mut self, settings: SessionSettings) -> Self {
        self.auth = Some(settings);
        self
    }

    /// What the app's routes take and return, as `TYLIX_DESCRIBE=1`
    /// prints it (see [`crate::api`]).
    pub fn describe(mut self) -> serde_json::Value {
        if self.auth.is_some() {
            auth::routes(&mut self.router);
        }
        self.router.describe()
    }

    fn finish(self) -> tylix_http::App {
        let env = self.http.env().clone();
        let production = self.http.config().production;
        let mut http = self.http;
        let mut router = self.router;
        let db = Db::from_env(&env, &self.base_dir).map_err(|e| e.message().to_string());
        let store = match Store::from_env(&env, db.as_ref().ok()) {
            Ok(store) => Some(store),
            Err(err) => {
                if self.auth.is_some() {
                    http = http.fail(err);
                }
                None
            }
        };

        let mut auth_state = None;
        if let Some(settings) = self.auth {
            match (&db, &store, auth_keyring(&env, production)) {
                (Err(err), _, _) => http = http.fail(err.clone()),
                (_, _, Err(err)) => http = http.fail(err),
                (Ok(db), Some(store), Ok(keyring)) => {
                    let sessions = Sessions::new(db.clone(), TokenSigner::new(keyring), settings, production);
                    let app_url = env
                        .get_non_empty("APP_URL")
                        .unwrap_or_else(|| "http://localhost:3000".into());
                    let mail_driver = env.get_non_empty("MAIL_DRIVER").unwrap_or_else(|| "log".into());
                    auth_state = Some(Arc::new(AuthState::new(
                        sessions,
                        db.clone(),
                        store.clone(),
                        app_url,
                        mail_driver,
                    )));
                    auth::routes(&mut router);
                }
                (Ok(_), None, Ok(_)) => {}
            }
        }

        http = http.routes(|r| {
            r.absorb(router.http);
        });
        if let Ok(db) = &db {
            let db = db.clone();
            http = http.readiness_check("database", move || {
                let db = db.clone();
                async move { db.ping().await.map_err(|e| e.message().to_string()) }
            });
        }
        http.extension(Arc::new(Shared {
            env,
            db,
            store,
            auth: auth_state,
        }))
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
    pub fn run(self) {
        if std::env::var("TYLIX_DESCRIBE").as_deref() == Ok("1") {
            println!("{}", self.describe());
            return;
        }
        self.finish().run()
    }
}

// AUTH_SECRET (one secret, as the Node backend reads it). Production
// refuses a missing or default secret, and secrets under 32 characters.
fn auth_keyring(env: &Env, production: bool) -> Result<Keyring, String> {
    let secret = env.get_non_empty("AUTH_SECRET");
    if production && secret.as_deref().is_none_or(|s| s == DEV_AUTH_SECRET) {
        return Err("auth.secret is missing or still the public default dev secret. Set AUTH_SECRET in the environment before running the server.".into());
    }
    let secret = secret.unwrap_or_else(|| DEV_AUTH_SECRET.into());
    let ring = if production {
        Keyring::strict([secret])
    } else {
        Keyring::new([secret])
    };
    ring.map_err(|e| e.to_string())
}
