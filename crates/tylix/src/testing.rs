//! Tests for a Tylix Rust app: requests go to the app's own router
//! in-process (no server, no port), as a guest or as any user, through the
//! same middleware and auth as real requests, on the app's real database.
//! Each test runs in a transaction that is rolled back when it ends, so
//! tests leave no data behind. Mail is faked; jobs dispatched are read back
//! from the jobs table.
//!
//! The app is built by a function both `main` and the tests call:
//!
//! ```ignore
//! fn app() -> tylix::App {
//!     tylix::App::new().pack(PACK).auth().routes(routes::all).jobs(jobs::all)
//! }
//!
//! fn main() {
//!     app().run();
//! }
//!
//! #[cfg(test)]
//! mod tests {
//!     use tylix::testing::Client;
//!
//!     #[tokio::test]
//!     async fn posts() {
//!         let c = Client::new(super::app).await;
//!         c.get("/api/posts").await.assert_status(401);
//!         let created = c.post("/api/posts", json!({ "title": "Hi" })).as_user(1).await;
//!         created.assert_status(201);
//!         assert_eq!(created.get("title"), "Hi");
//!     }
//! }
//! ```
//!
//! `tylix test` (or `cargo test` in `server/`) runs them. Clients run one
//! at a time in a test binary (each holds a process-wide lock until it is
//! dropped), so tests never see each other's transactions.

use std::collections::HashMap;
use std::future::{Future, IntoFuture};
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, LazyLock, Mutex};

use axum::body::Body;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, Request};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use tower::ServiceExt;
use tylix_db::{Db, PinnedTransaction, Row};
use tylix_mail::mime::Normalized;

use crate::App;
use crate::shared::Shared;

// One client at a time per test binary.
static LOCK: LazyLock<Arc<tokio::sync::Mutex<()>>> = LazyLock::new(Default::default);

thread_local! {
    // What App::new() reads instead of the current folder and the process
    // environment while Client::new builds the app.
    static BUILDING: std::cell::RefCell<Option<(PathBuf, HashMap<String, String>)>> = const { std::cell::RefCell::new(None) };
}

/// The folder and environment [`App::new`] uses while a test client builds
/// the app.
pub(crate) fn building() -> Option<(PathBuf, HashMap<String, String>)> {
    BUILDING.with(|b| b.borrow().clone())
}

/// How [`Client::with`] builds the app.
#[derive(Debug, Clone, Default)]
pub struct Options {
    /// The app's folder (the one with `tylix.config` and `.env`). Default:
    /// the first folder with a `tylix.config.*` from the current one up
    /// (`cargo test` runs in `server/`, so its parent).
    pub dir: Option<PathBuf>,
    /// Commits what the test writes instead of rolling it back.
    pub keep_data: bool,
    /// Environment variables for the app (`DATABASE_DRIVER`, ...), over the
    /// process's.
    pub env: Vec<(String, String)>,
}

/// Sends requests to the app under test. Cheap to clone; the test's
/// transaction ends when the last clone is dropped.
#[derive(Clone)]
pub struct Client {
    inner: Arc<Inner>,
}

struct Inner {
    // Dropped first: the rollback, then the app, then the lock.
    transaction: Mutex<Option<PinnedTransaction>>,
    router: axum::Router,
    shared: Arc<Shared>,
    _lock: tokio::sync::OwnedMutexGuard<()>,
}

impl Drop for Inner {
    fn drop(&mut self) {
        // Rolled back as it drops (or committed by Client::finish).
        self.transaction.lock().unwrap_or_else(|p| p.into_inner()).take();
        self.shared.documents.close();
    }
}

impl Client {
    /// Builds the app with `app` from the app's folder and returns a client
    /// for it. While `app` runs, the mode is `test` (so `.env.test` is
    /// read) unless `APP_ENV` or `NODE_ENV` is set, and the store `memory`
    /// unless `STORE_DRIVER` is set. The test then runs in a database
    /// transaction rolled back when it ends, with mail faked.
    ///
    /// # Panics
    ///
    /// When the app can't be built (a bad `.env`, no database): it is a
    /// test helper.
    pub async fn new(app: impl FnOnce() -> App) -> Self {
        Self::with(app, Options::default()).await
    }

    /// [`Client::new`] with options.
    pub async fn with(app: impl FnOnce() -> App, options: Options) -> Self {
        let lock = LOCK.clone().lock_owned().await;
        let dir = match options.dir {
            Some(dir) => dir,
            None => app_dir().unwrap_or_else(|e| panic!("tylix::testing: {e}")),
        };
        let mut shell: HashMap<String, String> = std::env::vars().collect();
        if !shell.contains_key("APP_ENV") && !shell.contains_key("NODE_ENV") {
            shell.insert("APP_ENV".into(), "test".into());
        }
        shell.entry("STORE_DRIVER".into()).or_insert_with(|| "memory".into());
        shell.extend(options.env);

        struct Clear;
        impl Drop for Clear {
            fn drop(&mut self) {
                BUILDING.with(|b| b.borrow_mut().take());
            }
        }
        BUILDING.with(|b| *b.borrow_mut() = Some((dir, shell)));
        let built = {
            let _clear = Clear;
            app()
        };
        let (http, shared) = built.into_parts();
        let router = http
            .into_router()
            .unwrap_or_else(|e| panic!("tylix::testing: the app doesn't start: {e}"));
        shared.mailer.fake();
        // keep_data: the requests write to the database directly.
        let transaction = match &shared.db {
            Ok(db) if !options.keep_data => Some(
                db.pin_transaction()
                    .await
                    .unwrap_or_else(|e| panic!("tylix::testing: {}", e.message())),
            ),
            _ => None,
        };
        Self {
            inner: Arc::new(Inner {
                transaction: Mutex::new(transaction),
                router,
                shared,
                _lock: lock,
            }),
        }
    }

    /// Rolls the test's writes back now (they are when the client drops,
    /// too; this waits for it).
    pub async fn finish(self) {
        let tx = self.inner.transaction.lock().unwrap_or_else(|p| p.into_inner()).take();
        if let Some(tx) = tx {
            tx.end(false)
                .await
                .unwrap_or_else(|e| panic!("tylix::testing: {}", e.message()));
        }
    }

    /// The app's database, in the test's transaction: rows a test writes
    /// itself are seen by the requests and rolled back with them.
    ///
    /// ```ignore
    /// let id = c.db().table("users").insert(row! { "name" => "Ada", "email" => "ada@example.com", "password" => "x" }).await?;
    /// ```
    pub fn db(&self) -> &Db {
        match &self.inner.shared.db {
            Ok(db) => db,
            Err(e) => panic!("tylix::testing: the app has no database: {e}"),
        }
    }

    /// Every message the app sent during the test (mail is faked).
    pub fn mail(&self) -> Vec<Normalized> {
        self.inner.shared.mailer.sent()
    }

    /// The messages sent to `address`.
    pub fn mail_to(&self, address: &str) -> Vec<Normalized> {
        self.mail()
            .into_iter()
            .filter(|m| {
                m.to.iter()
                    .chain(&m.cc)
                    .chain(&m.bcc)
                    .any(|a| a.address.eq_ignore_ascii_case(address))
            })
            .collect()
    }

    /// The jobs named `name` the app queued during the test, oldest first,
    /// with their payload parsed.
    pub async fn dispatched(&self, name: &str) -> Vec<Row> {
        let rows = self
            .db()
            .table("jobs")
            .where_eq("job", name)
            .order_by("id", tylix_db::Direction::Asc)
            .get()
            .await
            .unwrap_or_else(|e| panic!("tylix::testing: reading the jobs table: {}", e.message()));
        rows.into_iter()
            .map(|mut row| {
                if let Some(Value::String(text)) = row.get("payload")
                    && let Ok(parsed) = serde_json::from_str::<Value>(text)
                {
                    row.insert("payload".into(), parsed);
                }
                row
            })
            .collect()
    }

    /// An access token for the user with this id, as signing in gives
    /// (five minutes). Needs [`App::auth`].
    pub fn access_token(&self, user_id: impl Into<Value>) -> String {
        let user_id = user_id.into();
        let auth = self
            .inner
            .shared
            .auth
            .as_ref()
            .unwrap_or_else(|| panic!("tylix::testing: as_user needs App::auth()"));
        let mut claims = Map::new();
        claims.insert("userId".into(), user_id.clone());
        let mut options = tylix_auth::SignOptions::access(300);
        options.subject = Some(crate::auth::sessions::js_string(&user_id));
        auth.sessions.signer().sign(claims, &options)
    }

    /// `GET path`. Await it, or add `.as_user(id)`, `.header(...)` first.
    pub fn get(&self, path: &str) -> TestRequest {
        self.request(Method::GET, path)
    }

    /// `POST path` with `body` as JSON.
    pub fn post(&self, path: &str, body: impl Serialize) -> TestRequest {
        self.request(Method::POST, path).json(body)
    }

    /// `PUT path` with `body` as JSON.
    pub fn put(&self, path: &str, body: impl Serialize) -> TestRequest {
        self.request(Method::PUT, path).json(body)
    }

    /// `PATCH path` with `body` as JSON.
    pub fn patch(&self, path: &str, body: impl Serialize) -> TestRequest {
        self.request(Method::PATCH, path).json(body)
    }

    /// `DELETE path`.
    pub fn delete(&self, path: &str) -> TestRequest {
        self.request(Method::DELETE, path)
    }

    /// Any method.
    ///
    /// # Panics
    ///
    /// When `path` isn't a path (`"/api/posts"`).
    pub fn request(&self, method: Method, path: &str) -> TestRequest {
        assert!(
            path.starts_with('/'),
            "tylix::testing: pass a path such as \"/api/posts\", not {path:?}"
        );
        TestRequest {
            client: self.clone(),
            method,
            path: path.to_string(),
            headers: HeaderMap::new(),
            body: Vec::new(),
        }
    }
}

/// A request being built; await it to send it.
pub struct TestRequest {
    client: Client,
    method: Method,
    path: String,
    headers: HeaderMap,
    body: Vec<u8>,
}

impl TestRequest {
    /// Sends it as the user with this id: it carries a short-lived access
    /// token signed with the app's keys. Needs [`App::auth`].
    pub fn as_user(self, user_id: impl Into<Value>) -> Self {
        let token = self.client.access_token(user_id);
        self.header("authorization", &format!("Bearer {token}"))
    }

    /// Sets a header.
    pub fn header(mut self, name: &str, value: &str) -> Self {
        let name = HeaderName::try_from(name).unwrap_or_else(|e| panic!("tylix::testing: header {name:?}: {e}"));
        let value =
            HeaderValue::try_from(value).unwrap_or_else(|e| panic!("tylix::testing: header value {value:?}: {e}"));
        self.headers.insert(name, value);
        self
    }

    /// `body` as JSON.
    pub fn json(mut self, body: impl Serialize) -> Self {
        self.body = serde_json::to_vec(&body).unwrap_or_else(|e| panic!("tylix::testing: the body isn't JSON: {e}"));
        self.headers.insert(
            axum::http::header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        self
    }

    /// A raw body (set the content type with [`TestRequest::header`]).
    pub fn bytes(mut self, body: impl Into<Vec<u8>>) -> Self {
        self.body = body.into();
        self
    }

    /// Sends it.
    pub async fn send(self) -> TestResponse {
        let mut request = Request::builder()
            .method(self.method.clone())
            .uri(&self.path)
            .header("accept", "application/json")
            // As a real client sends it: the server reads a body only when
            // it is declared.
            .header("content-length", self.body.len())
            .body(Body::from(self.body))
            .unwrap_or_else(|e| panic!("tylix::testing: {} {}: {e}", self.method, self.path));
        for (name, value) in &self.headers {
            request.headers_mut().insert(name, value.clone());
        }
        let response = self
            .client
            .inner
            .router
            .clone()
            .oneshot(request)
            .await
            .unwrap_or_else(|never| match never {});
        let status = response.status().as_u16();
        let headers = response.headers().clone();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap_or_else(|e| panic!("tylix::testing: reading the response: {e}"))
            .to_vec();
        let is_json = headers
            .get(axum::http::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|t| t.contains("json"));
        let json = if is_json && !body.is_empty() {
            serde_json::from_slice(&body).unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        TestResponse {
            status,
            headers,
            body,
            json,
            what: format!("{} {}", self.method, self.path),
        }
    }
}

impl IntoFuture for TestRequest {
    type Output = TestResponse;
    type IntoFuture = Pin<Box<dyn Future<Output = TestResponse> + Send>>;

    fn into_future(self) -> Self::IntoFuture {
        Box::pin(self.send())
    }
}

/// What the app answered.
#[derive(Debug, Clone)]
pub struct TestResponse {
    pub status: u16,
    pub headers: HeaderMap,
    pub body: Vec<u8>,
    /// The JSON body, `Null` when the body isn't JSON.
    pub json: Value,
    what: String,
}

impl TestResponse {
    /// Fails the test unless the status is `want`, showing the body.
    #[track_caller]
    pub fn assert_status(&self, want: u16) -> &Self {
        assert!(
            self.status == want,
            "{}: status {}, want {want}\n{}",
            self.what,
            self.status,
            self.text()
        );
        self
    }

    /// The body as text.
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    /// A value by dotted path in the JSON body (`"errors.title.0"`);
    /// `Null` when it isn't there.
    pub fn get(&self, path: &str) -> &Value {
        static NULL: Value = Value::Null;
        let mut current = &self.json;
        for part in path.split('.').filter(|p| !p.is_empty()) {
            current = match current {
                Value::Object(map) => map.get(part).unwrap_or(&NULL),
                Value::Array(items) => part.parse::<usize>().ok().and_then(|i| items.get(i)).unwrap_or(&NULL),
                _ => &NULL,
            };
        }
        current
    }

    /// The JSON body as `T`.
    #[track_caller]
    pub fn parse<T: DeserializeOwned>(&self) -> T {
        serde_json::from_slice(&self.body).unwrap_or_else(|e| {
            panic!(
                "{}: the body isn't a {}: {e}\n{}",
                self.what,
                std::any::type_name::<T>(),
                self.text()
            )
        })
    }
}

// The first folder from the current one up with a tylix.config file.
fn app_dir() -> Result<PathBuf, String> {
    let start = std::env::current_dir().map_err(|e| e.to_string())?;
    for dir in start.ancestors() {
        if ["tylix.config.ts", "tylix.config.js", "tylix.config.mjs"]
            .iter()
            .any(|name| dir.join(name).is_file())
        {
            return Ok(dir.to_path_buf());
        }
    }
    Err(format!(
        "no tylix.config.* in {} or above it: pass Options {{ dir: Some(...), .. }}",
        start.display()
    ))
}
