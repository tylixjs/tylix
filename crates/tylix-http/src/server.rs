use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::ops::Deref;
use std::panic::AssertUnwindSafe;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use axum::body::{Body, Bytes};
use axum::extract::{Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header};
use axum::middleware::{Next, from_fn, from_fn_with_state};
use axum::response::{IntoResponse, Response};
use futures_util::{FutureExt, StreamExt};
use serde_json::{Map, Value, json};
use subtle::ConstantTimeEq;
use tylix_core::{AppConfig, Env, describe_status};
use tylix_pages::{Assets, Bundle, Pack, Props};

use crate::body::read_body;
use crate::compress::{KeepEncoded, compress_body, compress_stream, page_etag};
use crate::config::{AccessLog, ServerConfig, origin_of};
use crate::connections::{self, Timeouts};
use crate::error::{Failure, failure_response};
use crate::frontend::{Frontend, serialize_for_script};
use crate::maintenance::{MAINTENANCE_FILE, Maintenance};
use tylix_core::trace;

use crate::metrics::{HttpMetrics, MatchedRoute, note_route, set_gauges};
use crate::page_cache::{self, PageCacheFn, PageCompute, cache_name, cached_page, may_cache, visitor_locale, watched};
use crate::render::{LoadFuture, PagePart, RenderOptions, RenderOutcome, RenderPool};
use crate::request::{RequestInfo, request_host, request_info};
use crate::router::Router;
use crate::rules::{RuleCounts, rules_from_config};
use crate::static_files::StaticFiles;
use crate::status_page::{StatusPage, Tone};

/// A browser navigation for a hosted frontend's document (see
/// [`App::document`]).
#[derive(Debug, Clone)]
pub struct DocumentRequest {
    pub info: RequestInfo,
    pub headers: HeaderMap,
    /// An error status to show (`{ status, code, title, message,
    /// requestId, path }`), for the frontend's own error page.
    pub error: Option<Value>,
}

/// Renders a hosted frontend's document: `None` falls back to the
/// server's own page.
pub type DocumentFn =
    Arc<dyn Fn(DocumentRequest) -> Pin<Box<dyn Future<Output = Option<Response>> + Send>> + Send + Sync>;

type CheckFuture = Pin<Box<dyn Future<Output = Result<(), String>> + Send>>;
type Check = Arc<dyn Fn() -> CheckFuture + Send + Sync>;
type MetricsSource = Arc<dyn Fn() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;
type CounterFuture = Pin<Box<dyn Future<Output = Result<i64, String>> + Send>>;
/// A counter every worker and server shares (the app's store): adds 1 to
/// `key`, which expires after `ttl_ms`, and returns the new count.
pub type SharedCounter = Arc<dyn Fn(String, u64) -> CounterFuture + Send + Sync>;
type Layer = Box<dyn FnOnce(axum::Router) -> axum::Router + Send>;

pub(crate) struct Inner {
    pub(crate) config: ServerConfig,
    // The Content-Security-Policy headers (crate::csp), with the page
    // bundle's script hashes.
    csp_headers: Vec<(&'static str, String)>,
    // router.rules (contract/router/README.md, "Route rules"), from
    // .tylix/config.json, and the requests counted against them.
    pub(crate) rules: tylix_router::RouteRules,
    rule_counts: RuleCounts,
    // The routes that read their multipart bodies themselves.
    pub(crate) multipart_routes: std::collections::HashSet<(axum::http::Method, String)>,
    // Set when the store is shared: rules count through it instead.
    rule_counter: Option<SharedCounter>,
    // The app's cache, for rendered pages (crate::page_cache).
    page_cache: Option<PageCacheFn>,
    pages: Option<Bundle>,
    assets: Assets,
    static_files: StaticFiles,
    checks: Vec<(String, Check)>,
    document: Option<DocumentFn>,
    // The built hosted frontend, when the standard document serves it: its
    // redirects (router.redirects) are answered before the document.
    hosted: Option<Arc<Frontend>>,
    // SSR's render workers: an "ssr" readiness check and /metrics.
    renderer: Option<Arc<RenderPool>>,
    // Native .tyx pages rendered on the server too (the bundle's `ssr`):
    // the same pool as `renderer`.
    page_renderer: Option<Arc<RenderPool>>,
    // The shared script files, for page render workers that ask for them.
    page_assets: Arc<HashMap<String, Arc<[u8]>>>,
    // The router as handlers see it, for a page render's API calls.
    in_process: Arc<OnceLock<InProcess>>,
    started: Instant,
    maintenance: Maintenance,
    load: Load,
    // METRICS=true: what requests are counted in, and what sets the gauges
    // that others keep (App::metrics_source).
    metrics: Option<HttpMetrics>,
    metrics_sources: Vec<MetricsSource>,
}

/// How long a client is asked to wait when the server is overloaded.
const OVERLOADED_RETRY_AFTER: u32 = 2;

/// Requests in progress (`MAX_IN_FLIGHT`) and whether the server is
/// shutting down.
#[derive(Default)]
pub(crate) struct Load {
    in_flight: AtomicUsize,
    shed: AtomicUsize,
    /// When the last overload warning was logged (Unix ms).
    warned: AtomicI64,
    draining: Arc<AtomicBool>,
}

/// Counts a request until it is dropped: when its response is made, or for
/// a streamed one, sent.
struct InFlight(Shared);

impl Drop for InFlight {
    fn drop(&mut self) {
        self.0.load.in_flight.fetch_sub(1, Ordering::Relaxed);
    }
}

/// The size of a request's line and headers as they were sent.
fn header_bytes(req: &Request) -> usize {
    let line = req.method().as_str().len() + req.uri().path_and_query().map_or(1, |p| p.as_str().len()) + 12;
    let headers: usize = req
        .headers()
        .iter()
        .map(|(name, value)| name.as_str().len() + value.len() + 4)
        .sum();
    line + headers
}

/// What every request shares.
#[derive(Clone)]
pub(crate) struct Shared(Arc<Inner>);

// On a response whose body streams (a server-rendered page): the request is
// logged when the body ends, as Node logs on `finish`, not when the
// response starts.
#[derive(Clone, Copy)]
struct Streamed;

// Logs its request when dropped: with the streamed body it rides along in.
struct LogOnEnd {
    shared: Shared,
    info: RequestInfo,
    route: Option<MatchedRoute>,
    span: trace::Span,
    status: StatusCode,
    started: Instant,
}

impl Drop for LogOnEnd {
    fn drop(&mut self) {
        self.shared.finished(
            &self.info,
            self.route.as_ref(),
            &self.span,
            self.status,
            self.started.elapsed(),
        );
    }
}

impl Deref for Shared {
    type Target = Inner;
    fn deref(&self) -> &Inner {
        &self.0
    }
}

/// A Tylix app: its routes, pages and static files, served the way the
/// Node server serves them.
///
/// ```ignore
/// static PACK: &[u8] = tylix_pages::include_pack!();
///
/// fn main() {
///     tylix_http::App::new()
///         .pack(PACK)
///         .routes(|r| { r.get("/api/hello", hello); })
///         .run();
/// }
/// ```
/// A change to the server settings, applied when the app starts.
type Configurator = Box<dyn Fn(&mut ServerConfig) + Send>;
/// Status, JSON body and extra headers of a failed request's response.
type FailureResponse = (u16, Value, Vec<(String, String)>);

pub struct App {
    env: Env,
    config: ServerConfig,
    configurators: Vec<Configurator>,
    pack: Option<Arc<Pack>>,
    router: Router,
    pages: Option<Bundle>,
    assets: Assets,
    metrics_sources: Vec<MetricsSource>,
    checks: Vec<(String, Check)>,
    rule_counter: Option<SharedCounter>,
    page_cache: Option<PageCacheFn>,
    document: Option<DocumentFn>,
    frontend: Option<Arc<Frontend>>,
    port_cell: Option<Arc<std::sync::atomic::AtomicU16>>,
    layers: Vec<Layer>,
    errors: Vec<String>,
    maintenance_file: PathBuf,
    // Set when the server is asked to stop (Load::draining).
    draining: Arc<AtomicBool>,
    // The app folder (App::app_dir): where page render workers run.
    app_root: Option<PathBuf>,
}

fn json_response(status: StatusCode, body: Value) -> Response {
    (status, axum::Json(body)).into_response()
}

fn html_response(status: StatusCode, content_type: &'static str, html: impl Into<Body>) -> Response {
    let mut res = Response::new(html.into());
    *res.status_mut() = status;
    res.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    res
}

fn set_if_absent(headers: &mut HeaderMap, name: &'static str, value: &str) {
    if !headers.contains_key(name)
        && let Ok(value) = HeaderValue::from_str(value)
    {
        headers.insert(name, value);
    }
}

// The request's own path, for a "try again" link: anything that isn't a
// plain same-site path goes to the home page instead.
fn same_page_path(url: &str) -> &str {
    if url.starts_with('/') && !url.starts_with("//") && !url.starts_with("/\\") {
        url
    } else {
        "/"
    }
}

fn panic_message(panic: &(dyn std::any::Any + Send)) -> String {
    panic
        .downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| panic.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "panic".to_string())
}

impl Inner {
    /// A rule's rate limit: `Some(seconds for Retry-After)` when this
    /// client has used it up. Counted in the shared store when there is
    /// one, else in this process.
    async fn rule_refusal(&self, rule: usize, limit: tylix_router::RateLimit, client: &str) -> Option<u64> {
        let Some(counter) = &self.rule_counter else {
            return self.rule_counts.check(rule, limit, client).err();
        };
        let window = limit.window_ms.max(1);
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let start = now / window * window;
        match counter(format!("ratelimit:rule:{rule}:{client}:{start}"), window).await {
            Ok(count) if count > limit.max as i64 => Some((start + window - now).div_ceil(1000).max(1)),
            Ok(_) => None,
            Err(error) => {
                tracing::warn!(%error, "A route rule's rate limit could not be checked; the request goes through");
                None
            }
        }
    }

    // Browsers label cross-origin requests (Sec-Fetch-Site / Origin), so a
    // browser write from another site is refused. Requests with neither
    // header (curl, webhooks) are not browser CSRF and pass.
    fn is_cross_site_write(&self, method: &Method, path: &str, headers: &HeaderMap) -> bool {
        if !matches!(*method, Method::POST | Method::PUT | Method::PATCH | Method::DELETE) {
            return false;
        }
        let get = |name: &str| {
            headers
                .get(name)
                .and_then(|v| v.to_str().ok())
                .filter(|v| !v.is_empty())
        };
        let site = get("sec-fetch-site");
        let origin = get("origin");
        if site.is_none() && origin.is_none() {
            return false;
        }
        if matches!(site, Some("same-origin" | "none")) {
            return false;
        }
        // "Sign in with Apple" posts its answer. That route only sends the
        // browser on to the GET callback, which checks the state cookie.
        let provider = path
            .strip_prefix("/api/auth/oauth/")
            .and_then(|p| p.strip_suffix("/callback"));
        if method == Method::POST && provider.is_some_and(|p| !p.is_empty() && !p.contains('/')) {
            return false;
        }
        let Some(origin) = origin else { return true };
        let Some(parsed) = origin_of(origin) else { return true };
        if self.config.trusted_origins.contains(&parsed) {
            return false;
        }
        let host = parsed.split_once("://").map_or("", |(_, h)| h);
        host != request_host(headers, self.config.trust_proxy)
    }

    fn apply_security_headers(&self, info: &RequestInfo, headers: &mut HeaderMap) {
        set_if_absent(headers, "x-request-id", &info.id);
        set_if_absent(headers, "x-content-type-options", "nosniff");
        set_if_absent(headers, "referrer-policy", "strict-origin-when-cross-origin");
        set_if_absent(headers, "x-frame-options", "DENY");
        set_if_absent(
            headers,
            "permissions-policy",
            "camera=(), microphone=(), geolocation=()",
        );
        // allow-popups keeps OAuth and payment popups working.
        set_if_absent(headers, "cross-origin-opener-policy", "same-origin-allow-popups");
        if let Some(policy) = self.config.resource_policy {
            set_if_absent(headers, "cross-origin-resource-policy", policy);
        }
        if info.secure {
            set_if_absent(headers, "strict-transport-security", &self.config.hsts);
        }
        for (name, value) in &self.csp_headers {
            set_if_absent(headers, name, value);
        }
        // API responses carry private data: never cached.
        if info.url.starts_with("/api/") {
            set_if_absent(headers, "cache-control", "no-store");
        }
    }

    // A page from the bundle with `props` in its slot, or `None` (logged)
    // when it can't be read.
    fn render_page(&self, file: &str, props: &Props, info: &RequestInfo) -> Option<Vec<u8>> {
        let pages = self.pages.as_ref()?;
        match pages.render(file, props) {
            Ok(html) => Some(html),
            Err(err) => {
                tracing::error!(request_id = %info.id, file, "Page failed to render: {err}");
                None
            }
        }
    }

    // A page with `ssr`: its document, with the page rendered into it by a
    // page render worker, for a browser loading it (or a crawler). Client
    // navigation's fetch gets the plain document, as does any request when
    // the render fails. Never cached by a shared cache: it can hold the
    // visitor's own data.
    //
    // The response streams (contract/pages/render.md): the worker sends the
    // top of the document before it renders, and it goes out at once, so
    // the browser fetches the stylesheets and scripts while the page waits
    // for its data; then the page, and each {{#await}} block as it
    // settles, each as it comes. The rest follows when the render is done,
    // or the plain document from where the last part ended when it fails.
    async fn server_render_page(
        &self,
        renderer: &Arc<RenderPool>,
        html: Vec<u8>,
        info: &RequestInfo,
        headers: &HeaderMap,
    ) -> Response {
        let page = |body: Body| {
            let mut res = html_response(StatusCode::OK, "text/html", body);
            res.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-cache"));
            res
        };
        if is_navigation_fetch(headers) {
            return page(Body::from(html));
        }
        if let Some((kept, hit)) = self.kept_page(renderer, &html, info, headers).await {
            let mut res = html_response(StatusCode::OK, "text/html", kept);
            page_cache::mark(&mut res, hit);
            return res;
        }
        if info.method != Method::GET {
            return page(Body::from(html));
        }
        let load = self.page_loader(info, headers);
        let (origin, visitor) = self.page_visitor(headers);
        let document = Bytes::from(html);
        let (part_tx, mut part_rx) = tokio::sync::mpsc::unbounded_channel::<PagePart>();
        // Its own task: the render goes on while the top is being sent.
        let rendering = tokio::spawn({
            let (renderer, url, document) = (renderer.clone(), info.url.clone(), document.clone());
            trace::carry(async move {
                renderer
                    .render_page(
                        &url,
                        &origin,
                        (&visitor.0, &visitor.1, &visitor.2),
                        &document,
                        &load,
                        Some(part_tx),
                    )
                    .await
            })
        });
        let (request_id, path) = (info.id.clone(), info.path.clone());
        // What follows the top: the rendered rest, or the plain document
        // from `resume` on (the whole of it when nothing was sent yet).
        let finish = move |outcome: Result<RenderOutcome, tokio::task::JoinError>, document: Bytes, resume: usize| {
            let outcome = outcome.unwrap_or_else(|err| RenderOutcome::Failed {
                error: err.to_string(),
                quiet: false,
            });
            match outcome {
                RenderOutcome::Page { html, .. } => Bytes::from(html),
                RenderOutcome::Failed { error, quiet } => {
                    if !quiet {
                        tracing::error!(request_id = %request_id, "Server rendering of {path} failed; the page renders in the browser instead: {error}");
                    }
                    document.slice(resume..)
                }
                RenderOutcome::Redirect(_) | RenderOutcome::Abort { .. } => document.slice(resume..),
            }
        };
        // The task drops the sender when it ends, so this always resolves.
        let Some((head, resume)) = part_rx.recv().await else {
            // The render ended without a part: an older worker, one that
            // failed first, or a page whose required load failed, which
            // answers with the app's error page, as `abort` would.
            let outcome = rendering.await;
            if let Ok(RenderOutcome::Abort { status, message }) = &outcome {
                let mut err = tylix_core::HttpError::new(*status);
                if !message.is_empty() {
                    err = err.message(message.clone());
                }
                return self.render_failure(info, Failure::Http(err));
            }
            return page(Body::from(finish(outcome, document, 0)));
        };
        // Each next part as it comes, then the rest once the render is over
        // (the channel closes when it is).
        let first = futures_util::stream::once(async move { Ok::<_, std::io::Error>(Bytes::from(head)) });
        let after = futures_util::stream::unfold(
            Some((part_rx, resume, rendering, document, finish)),
            |state| async move {
                let (mut parts, resume, rendering, document, finish) = state?;
                match parts.recv().await {
                    Some((bytes, resume)) => Some((
                        Ok::<_, std::io::Error>(Bytes::from(bytes)),
                        Some((parts, resume, rendering, document, finish)),
                    )),
                    None => Some((Ok(finish(rendering.await, document, resume)), None)),
                }
            },
        );
        let body = first.chain(after);
        let mut res = page(Body::from_stream(body));
        res.headers_mut().insert(
            HeaderName::from_static("x-accel-buffering"),
            HeaderValue::from_static("no"),
        );
        res.extensions_mut().insert(Streamed);
        res
    }

    // A page `tylix build` rendered, the same for everybody
    // (contract/pages/README.md, "Prerendered pages"), when this request
    // would get it rendered.
    fn prerendered(&self, page: &tylix_pages::PageMatch, info: &RequestInfo, headers: &HeaderMap) -> Option<Response> {
        self.page_renderer.as_ref()?;
        let default = page.prerendered.first()?;
        if info.url != page.route || is_navigation_fetch(headers) {
            return None;
        }
        let file = if page.prerendered.len() == 1 {
            &default.file
        } else {
            let locales: Vec<&str> = page.prerendered.iter().map(|d| d.locale.as_str()).collect();
            let (_, (_, language, cookie)) = self.page_visitor(headers);
            let locale = page_cache::choose_locale(&locales, &cookie, &language);
            let found = page.prerendered.iter().find(|d| d.locale == locale);
            &found.unwrap_or(default).file
        };
        let html = match self.pages.as_ref()?.prerendered(file) {
            Ok(html) => html,
            Err(err) => {
                tracing::error!(request_id = %info.id, file, "Prerendered page not sent: {err}");
                return None;
            }
        };
        let mut res = html_response(StatusCode::OK, "text/html", html);
        res.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-cache"));
        res.extensions_mut().insert(KeepEncoded);
        Some(res)
    }

    // The route rule and the cache for this request's page, when it may be
    // answered from there (crate::page_cache). In production only: in
    // development a page shows the data as it is now.
    fn page_cache_for(
        &self,
        info: &RequestInfo,
        headers: &HeaderMap,
    ) -> Option<(tylix_router::ServerCache, &PageCacheFn)> {
        let cache = self.page_cache.as_ref().filter(|_| self.config.production)?;
        let rule = self.rules.find(info.method.as_str(), &info.path).server_cache?;
        may_cache(&info.method, &info.url, headers).then_some((rule, cache))
    }

    // The page from the page cache, rendered as nobody when it isn't
    // there; `None` when this request has to be rendered for its visitor.
    async fn kept_page(
        &self,
        renderer: &Arc<RenderPool>,
        html: &[u8],
        info: &RequestInfo,
        headers: &HeaderMap,
    ) -> Option<(String, bool)> {
        let (rule, cache) = self.page_cache_for(info, headers)?;
        let (origin, (_, language, cookie)) = self.page_visitor(headers);
        let locale = visitor_locale(html, &cookie, &language);
        let name = cache_name(&info.url, &origin, &locale, html, "");
        let (load, failed) = watched(self.page_loader(&nobody(info), &HeaderMap::new()));
        let (renderer, url, document) = (renderer.clone(), info.url.clone(), html.to_vec());
        cached_page(cache, rule, name, move || async move {
            let outcome = renderer
                .render_page(&url, &origin, ("", &locale, &locale), &document, &load, None)
                .await;
            match outcome {
                RenderOutcome::Page { html, .. } if !failed.load(Ordering::Relaxed) => Some(html),
                _ => None,
            }
        })
        .await
    }

    // What a page render worker's `load` calls: the app's own routes,
    // in-process, as the visitor of `headers`, and the shared assets.
    fn page_loader(
        &self,
        info: &RequestInfo,
        headers: &HeaderMap,
    ) -> impl Fn(String) -> LoadFuture + Send + Sync + 'static {
        let (in_process, info, headers) = (self.in_process.clone(), info.clone(), headers.clone());
        let assets = self.page_assets.clone();
        move |url: String| -> LoadFuture {
            let (in_process, info, headers, assets) =
                (in_process.clone(), info.clone(), headers.clone(), assets.clone());
            Box::pin(async move {
                if url.starts_with("/_tylix/assets/") {
                    return match assets.get(&url) {
                        Some(bytes) => (200, bytes.to_vec()),
                        None => (404, Vec::new()),
                    };
                }
                match in_process_get(&in_process, &info, &headers, &url, &PAGE_VISITOR).await {
                    Some((status, body)) => (status.as_u16(), body),
                    None => (500, br#"{"error":"Server error"}"#.to_vec()),
                }
            })
        }
    }

    // The origin a page renders at, and its visitor: user agent,
    // Accept-Language and the tylix_locale cookie.
    fn page_visitor(&self, headers: &HeaderMap) -> (String, (String, String, String)) {
        let header = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
        let scheme = if self.config.trust_proxy && header("x-forwarded-proto") == Some("https") {
            "https"
        } else {
            "http"
        };
        let origin = header("host")
            .map(|host| format!("{scheme}://{host}"))
            .unwrap_or_else(|| "http://localhost".into());
        let visitor = (
            header("user-agent").unwrap_or("").to_string(),
            header("accept-language").unwrap_or("").to_string(),
            // setLocale() in a page keeps the visitor's choice here, for t().
            locale_cookie(header("cookie").unwrap_or("")),
        );
        (origin, visitor)
    }

    // GET /_tylix/nav?url=<path> (contract/pages/navigation-data.md): with
    // `ssr`, the page at `url` rendered for this visitor, keeping only
    // { page, loads }. Not a page: 404; no data: 204.
    async fn navigation_data(&self, renderer: &Arc<RenderPool>, info: &RequestInfo, headers: &HeaderMap) -> Response {
        let finish = |mut res: Response| {
            res.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-cache"));
            res
        };
        let not_found = || finish(json_response(StatusCode::NOT_FOUND, json!({ "error": "Not found" })));
        let query = info.url.find('?').map_or("", |at| &info.url[at + 1..]);
        let target = tylix_router::parse_query(query)
            .into_iter()
            .find(|(key, _)| key == "url")
            .and_then(|(_, values)| values.into_iter().next())
            .filter(|t| {
                t.starts_with('/') && !t.starts_with("//") && !t.chars().any(|c| c == '\\' || c.is_whitespace())
            });
        let Some(target) = target else {
            return finish(json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "url must be a path on this site." }),
            ));
        };
        let path = target.split('?').next().unwrap_or("/");
        let Some(pages) = &self.pages else { return not_found() };
        // A redirect answers that URL first, as for a request.
        if pages.redirect_for(path, "").is_some() {
            return not_found();
        }
        let Ok(Some(tylix_router::Localized::Page(page, _))) = pages.locate_page(path, "") else {
            return not_found();
        };
        // Server-Timing: `page` builds the document, `render` runs it with
        // its loads (as Node and Go).
        let started = std::time::Instant::now();
        let Some(html) = self.render_page(&page.file, &page.props, info) else {
            return not_found();
        };
        let built = std::time::Instant::now();
        let load = self.page_loader(info, headers);
        let (origin, visitor) = self.page_visitor(headers);
        let outcome = renderer
            .render_page(
                &target,
                &origin,
                (&visitor.0, &visitor.1, &visitor.2),
                &html,
                &load,
                None,
            )
            .await;
        let timing = server_timing(&[("page", built - started), ("render", built.elapsed())]);
        let finish = |res: Response| {
            let mut res = finish(res);
            if let Ok(value) = HeaderValue::from_str(&timing) {
                res.headers_mut()
                    .insert(HeaderName::from_static("server-timing"), value);
            }
            res
        };
        let data = match outcome {
            RenderOutcome::Page { html, .. } => payload_data(&html),
            _ => None,
        };
        match data {
            Some(data) => finish(json_response(StatusCode::OK, data)),
            None => {
                let mut res = Response::new(Body::empty());
                *res.status_mut() = StatusCode::NO_CONTENT;
                finish(res)
            }
        }
    }

    // The app's errors/<status> page with the six error props, or None.
    fn app_error_page(&self, info: &RequestInfo, status: u16, page: &StatusPage) -> Option<Vec<u8>> {
        let file = self.pages.as_ref()?.error_page_for(status)?.to_string();
        let mut props = Map::new();
        props.insert("status".into(), json!(status));
        props.insert(
            "code".into(),
            json!(page.code.clone().unwrap_or_else(|| status.to_string())),
        );
        props.insert("title".into(), json!(page.title));
        props.insert("message".into(), json!(page.message));
        props.insert("requestId".into(), json!(page.request_id.clone().unwrap_or_default()));
        props.insert("path".into(), json!(info.path));
        self.render_page(&file, &props, info)
    }

    // sendStatusPage: the app's error page for the status, else the
    // built-in one. Never cached.
    fn status_page(&self, info: &RequestInfo, status: u16, page: StatusPage) -> Response {
        let html = self
            .app_error_page(info, status, &page)
            .unwrap_or_else(|| page.render().into_bytes());
        let mut res = html_response(
            StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            "text/html; charset=utf-8",
            html,
        );
        res.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        res
    }

    // The error a document shows for a failure on a browser navigation
    // (sendStatusPage's info), its status and the headers to keep.
    fn failure_error(&self, info: &RequestInfo, failure: &Failure) -> Option<FailureResponse> {
        let (status, code, title, message, request_id, headers) = match failure {
            Failure::Http(err) => {
                let status = err.status();
                let (title, message) = describe_status(status, err.shown_message());
                let id = if status >= 500 { info.id.clone() } else { String::new() };
                (
                    status,
                    status.to_string(),
                    title.to_string(),
                    message.to_string(),
                    id,
                    err.headers().to_vec(),
                )
            }
            Failure::BadRequest => (
                400,
                "400".into(),
                "Bad request".into(),
                "The address of this page isn't valid. Check the link and try again.".into(),
                String::new(),
                Vec::new(),
            ),
            Failure::Internal(message, _) => (
                500,
                "500".into(),
                "Something went wrong".into(),
                if self.config.debug {
                    message.clone()
                } else {
                    "The server hit an unexpected error. Please try again in a moment.".into()
                },
                info.id.clone(),
                Vec::new(),
            ),
            Failure::Json(..) => return None,
        };
        Some((
            status,
            json!({ "status": status, "code": code, "title": title, "message": message, "requestId": request_id, "path": info.path }),
            headers,
        ))
    }

    fn log_failure(&self, info: &RequestInfo, failure: &Failure) {
        match failure {
            Failure::Http(err) if err.status() >= 500 => {
                tracing::error!(request_id = %info.id, method = %info.method, path = %info.path, "{} {} failed: {err}", info.method, info.path);
            }
            Failure::Internal(message, _) => {
                tracing::error!(request_id = %info.id, method = %info.method, path = %info.path, "{} {} failed: {message}", info.method, info.path);
            }
            _ => {}
        }
    }

    fn render_failure(&self, info: &RequestInfo, failure: Failure) -> Response {
        match failure {
            Failure::Http(err) => {
                let status = err.status();
                if status >= 500 {
                    tracing::error!(request_id = %info.id, method = %info.method, path = %info.path, "{} {} failed: {err}", info.method, info.path);
                }
                let shown = err.shown_message();
                let mut res = if info.wants_html {
                    let (title, message) = describe_status(status, shown);
                    let mut page = StatusPage::new(title, message);
                    page.tone = if status == 404 { Tone::NotFound } else { Tone::Error };
                    page.code = Some(status.to_string());
                    page.request_id = (status >= 500).then(|| info.id.clone());
                    self.status_page(info, status, page)
                } else {
                    let title = describe_status(status, None).0;
                    json_response(
                        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                        json!({ "error": shown.map_or(title, String::from) }),
                    )
                };
                // Set before the page in Node, so the page's own
                // Content-Type and Cache-Control win.
                for (name, value) in err.headers() {
                    if let (Ok(name), Ok(value)) = (HeaderName::try_from(name.as_str()), HeaderValue::from_str(value))
                        && !res.headers().contains_key(&name)
                    {
                        res.headers_mut().insert(name, value);
                    }
                }
                res
            }
            Failure::BadRequest => {
                if info.wants_html {
                    let mut page = StatusPage::new(
                        "Bad request",
                        "The address of this page isn't valid. Check the link and try again.",
                    );
                    page.code = Some("400".into());
                    self.status_page(info, 400, page)
                } else {
                    json_response(StatusCode::BAD_REQUEST, json!({ "error": "Bad request" }))
                }
            }
            Failure::Json(status, body) => json_response(
                StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                body,
            ),
            Failure::Internal(message, trace) => {
                tracing::error!(request_id = %info.id, method = %info.method, path = %info.path, "{} {} failed: {message}", info.method, info.path);
                if info.wants_html {
                    let mut page = StatusPage::new(
                        "Something went wrong",
                        if self.config.debug {
                            message.clone()
                        } else {
                            "The server hit an unexpected error. Please try again in a moment.".into()
                        },
                    );
                    page.code = Some("500".into());
                    page.request_id = Some(info.id.clone());
                    page.actions = vec![
                        ("Try again".into(), same_page_path(&info.url).into()),
                        ("Go home".into(), "/".into()),
                    ];
                    self.status_page(info, 500, page)
                } else {
                    let shown = if self.config.production && !self.config.debug {
                        "Internal server error".into()
                    } else {
                        message.clone()
                    };
                    match trace.filter(|_| self.config.debug) {
                        Some(trace) => json_response(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            json!({ "error": shown, "debug": trace.payload(&message) }),
                        ),
                        None => json_response(StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": shown })),
                    }
                }
            }
        }
    }

    // A shared script file of a format 2 bundle (`/_tylix/assets/...`),
    // compressed as the build did when the request accepts it. Its name
    // carries a hash of its contents: cached for good.
    fn bundle_asset(&self, path: &str, headers: &HeaderMap) -> Option<Response> {
        if !path.starts_with("/_tylix/assets/") {
            return None;
        }
        let accepted = headers
            .get(header::ACCEPT_ENCODING)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        let (bytes, encoding) = self.pages.as_ref()?.asset(path, accepted).ok().flatten()?;
        let length = bytes.len();
        let mut res = html_response(StatusCode::OK, "text/javascript; charset=utf-8", bytes);
        let h = res.headers_mut();
        h.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=31536000, immutable"),
        );
        h.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
        if let Some(encoding) = encoding {
            h.insert(header::CONTENT_ENCODING, HeaderValue::from_static(encoding));
        }
        h.insert(header::CONTENT_LENGTH, HeaderValue::from(length));
        Some(res)
    }

    fn pwa_file(&self, path: &str) -> Option<Response> {
        let pages = self.pages.as_ref()?;
        let pwa = pages.manifest().pwa.as_ref()?;
        let (file, content_type, cache) = if path == "/manifest.webmanifest" {
            let cache = if self.config.production {
                "public, max-age=3600"
            } else {
                "no-cache"
            };
            (&pwa.manifest, "application/manifest+json; charset=utf-8", cache)
        } else if path == pwa.worker_url {
            (
                &pwa.worker,
                "text/javascript; charset=utf-8",
                "no-cache, no-store, must-revalidate",
            )
        } else if path == "/_tylix/offline" {
            (pwa.offline.as_ref()?, "text/html; charset=utf-8", "")
        } else {
            return None;
        };
        let bytes = pages.read_file(file).ok().flatten()?;
        let mut res = html_response(StatusCode::OK, content_type, bytes);
        if !cache.is_empty() {
            res.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
        }
        if path == pwa.worker_url
            && let Ok(scope) = HeaderValue::from_str(&pwa.scope)
        {
            res.headers_mut().insert("service-worker-allowed", scope);
        }
        Some(res)
    }

    async fn ready(&self) -> Response {
        if self.load.draining.load(Ordering::Relaxed) {
            let mut res = json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                json!({ "status": "draining", "checks": {} }),
            );
            res.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            return res;
        }
        let results = futures_util::future::join_all(self.checks.iter().map(|(name, check)| async move {
            let started = Instant::now();
            let outcome = match tokio::time::timeout(Duration::from_millis(2000), check()).await {
                Ok(result) => result,
                Err(_) => Err("timed out after 2000ms".to_string()),
            };
            let ms = started.elapsed().as_millis() as u64;
            let value = match outcome {
                Ok(()) => json!({ "ok": true, "ms": ms }),
                Err(error) => json!({ "ok": false, "ms": ms, "error": error }),
            };
            (name.clone(), value)
        }))
        .await;
        let ok = results.iter().all(|(_, v)| v["ok"] == true);
        let mut checks: Map<String, Value> = results.into_iter().collect();
        // No render worker up: pages still work, client-rendered, so the
        // app stays in rotation ("degraded", still 200).
        let mut degraded = false;
        if let Some(renderer) = &self.renderer {
            let value = match renderer.readiness() {
                Ok(workers) => json!({ "ok": true, "ms": 0, "workers": workers }),
                Err(error) => {
                    degraded = true;
                    json!({ "ok": false, "ms": 0, "error": error })
                }
            };
            checks.insert("ssr".into(), value);
        }
        let status = match (ok, degraded) {
            (false, _) => "unavailable",
            (true, true) => "degraded",
            (true, false) => "ready",
        };
        let mut res = json_response(
            if ok {
                StatusCode::OK
            } else {
                StatusCode::SERVICE_UNAVAILABLE
            },
            json!({ "status": status, "checks": checks }),
        );
        res.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        res
    }

    // /metrics (METRICS=true): Prometheus text, for loopback clients or
    // with METRICS_TOKEN as a bearer token, as Node answers it.
    async fn metrics(&self, info: &RequestInfo, headers: &HeaderMap) -> Response {
        let allowed = match &self.config.metrics_token {
            Some(token) => headers
                .get(header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| v.as_bytes().ct_eq(format!("Bearer {token}").as_bytes()).into()),
            None => info
                .ip
                .parse::<std::net::IpAddr>()
                .is_ok_and(|ip| ip.is_loopback() || ip.to_canonical().is_loopback()),
        };
        if !allowed {
            let error = if self.config.metrics_token.is_some() {
                "Send the METRICS_TOKEN as a bearer token."
            } else {
                "Set METRICS_TOKEN to read metrics from another machine."
            };
            return json_response(StatusCode::FORBIDDEN, json!({ "error": error }));
        }
        futures_util::future::join_all(self.metrics_sources.iter().map(|source| async move {
            let _ = tokio::time::timeout(Duration::from_secs(2), source()).await;
        }))
        .await;
        set_gauges(
            self.started.elapsed(),
            self.load.in_flight.load(Ordering::Relaxed),
            self.load.shed.load(Ordering::Relaxed),
        );
        let mut body = tylix_core::metrics::DEFAULT.render();
        if let Some(renderer) = &self.renderer {
            body += &renderer.metrics();
        }
        let mut res = html_response(
            StatusCode::OK,
            "text/plain; version=0.0.4; charset=utf-8",
            body.into_bytes(),
        );
        res.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        res
    }

    // Everything no app route took: PWA files, pages, /health and /ready,
    // public/ files, then a 404 (the closest _not-found page, the app's
    // 404 page or the built-in one for browsers; JSON for the rest).
    async fn fallback(&self, info: &RequestInfo, headers: &HeaderMap) -> Response {
        if matches!(info.method, Method::GET | Method::HEAD) {
            if let Some(res) = self.bundle_asset(&info.path, headers) {
                return res;
            }
            if let Some(res) = self.pwa_file(&info.path) {
                return res;
            }
            // /_tylix/nav: a page's data for client navigation, with `ssr`.
            if info.path == "/_tylix/nav"
                && let Some(renderer) = &self.page_renderer
            {
                return self.navigation_data(renderer, info, headers).await;
            }
            // router.redirects (contract/router): before pages, the query
            // string kept.
            if let Some(pages) = &self.pages {
                let search = info.url.find('?').map_or("", |at| &info.url[at..]);
                if let Some((status, location)) = pages.redirect_for(&info.path, search) {
                    let mut res = Response::new(Body::empty());
                    *res.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::FOUND);
                    if let Ok(location) = HeaderValue::from_str(&location) {
                        res.headers_mut().insert(header::LOCATION, location);
                    }
                    return res;
                }
            }
            if let Some(pages) = &self.pages {
                let search = info.url.find('?').map_or("", |at| &info.url[at..]);
                match pages.locate_page(&info.path, search) {
                    Err(_) => return failure_response(Failure::BadRequest),
                    // i18n.prefix: the URL with (or without) the locale.
                    Ok(Some(tylix_router::Localized::Redirect(status, location))) => {
                        let mut res = Response::new(Body::empty());
                        *res.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::FOUND);
                        if let Ok(location) = HeaderValue::from_str(&location) {
                            res.headers_mut().insert(header::LOCATION, location);
                        }
                        return res;
                    }
                    Ok(Some(tylix_router::Localized::Page(page, _))) => {
                        // The page's `permissions` block, on client
                        // navigation (contract/pages/guards.md).
                        if !page.permissions.is_empty()
                            && pages.manifest().permissions_enforced
                            && headers.contains_key("x-tylix-navigation")
                        {
                            let session = page_session(&self.in_process, info, headers).await;
                            if let Some((status, body)) =
                                tylix_pages::guard::check(&session, &page.permissions, &info.url)
                            {
                                let mut res =
                                    json_response(StatusCode::from_u16(status).unwrap_or(StatusCode::FORBIDDEN), body);
                                res.headers_mut()
                                    .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                                return res;
                            }
                        }
                        if let Some(res) = self.prerendered(&page, info, headers) {
                            return res;
                        }
                        return match self.render_page(&page.file, &page.props, info) {
                            Some(html) => match &self.page_renderer {
                                Some(renderer) => self.server_render_page(renderer, html, info, headers).await,
                                None => {
                                    // The same for every visitor: compressed once.
                                    let mut res = html_response(StatusCode::OK, "text/html", html);
                                    res.extensions_mut().insert(KeepEncoded);
                                    res
                                }
                            },
                            None => failure_response(Failure::Internal(
                                format!("page {} failed to render", page.file),
                                None,
                            )),
                        };
                    }
                    Ok(None) => {}
                }
            }
            if info.path == "/health" {
                let mut res = json_response(
                    StatusCode::OK,
                    json!({ "status": "ok", "uptime": self.started.elapsed().as_secs_f64().round() as u64 }),
                );
                res.headers_mut()
                    .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                return res;
            }
            if info.path == "/ready" {
                return self.ready().await;
            }
            if info.path == "/metrics" && self.config.metrics {
                return self.metrics(info, headers).await;
            }
            if let Some(res) = self
                .static_files
                .respond(
                    &self.assets,
                    info,
                    headers,
                    self.config.compress_min_bytes,
                    self.config.production,
                )
                .await
            {
                return res;
            }
            // router.redirects of a hosted frontend: after its files, before
            // the document, for any GET or HEAD (as Node).
            if let Some(frontend) = &self.hosted
                && !info.path.starts_with("/api/")
            {
                let search = info.url.find('?').map_or("", |at| &info.url[at..]);
                if let Some((status, location)) = frontend.redirect_for(&info.path, search) {
                    let mut res = Response::new(Body::empty());
                    *res.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::FOUND);
                    if let Ok(location) = HeaderValue::from_str(&location) {
                        res.headers_mut().insert(header::LOCATION, location);
                    }
                    res.headers_mut()
                        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                    return res;
                }
            }
            // A hosted frontend: every other browser navigation gets its
            // document, and its own router decides what to show.
            if info.wants_html
                && !info.path.starts_with("/api/")
                && let Some(document) = &self.document
                && let Some(res) = document(DocumentRequest {
                    info: info.clone(),
                    headers: headers.clone(),
                    error: None,
                })
                .await
            {
                return res;
            }
        }

        if info.wants_html && !info.path.starts_with("/api/") {
            if let Some(pages) = &self.pages {
                if let Some(file) = pages.not_found_for(&info.path) {
                    let file = file.to_string();
                    return match self.render_page(&file, &Props::new(), info) {
                        Some(html) => html_response(StatusCode::NOT_FOUND, "text/html", html),
                        None => failure_response(Failure::Internal(format!("page {file} failed to render"), None)),
                    };
                }
                let (title, message) = describe_status(404, None);
                if let Some(html) = self.app_error_page(info, 404, &StatusPage::new(title, message)) {
                    return html_response(StatusCode::NOT_FOUND, "text/html", html);
                }
            }
            let mut page = StatusPage::new(
                "Page not found",
                "The page you're looking for doesn't exist or has been moved.",
            );
            page.tone = Tone::NotFound;
            page.code = Some("404".into());
            return html_response(StatusCode::NOT_FOUND, "text/html", page.render());
        }

        if info.wants_html {
            // A hosted frontend shows it as its own 404 page (the document
            // with the error), as for any error status.
            if self.document.is_some() {
                return failure_response(Failure::Http(tylix_core::HttpError::new(404)));
            }
            let mut page = StatusPage::new(
                "Page not found",
                "The page you're looking for doesn't exist or has been moved.",
            );
            page.tone = Tone::NotFound;
            page.code = Some("404".into());
            return self.status_page(info, 404, page);
        }
        json_response(StatusCode::NOT_FOUND, json!({ "error": "Not found" }))
    }

    /// The 503 for a request above `MAX_IN_FLIGHT`. Health checks and metrics
    /// still answer, or a load balancer would drop the server for being busy.
    fn overloaded(&self, info: &RequestInfo) -> Response {
        let shed = self.load.shed.fetch_add(1, Ordering::Relaxed) + 1;
        // One line now and then, not one per request.
        let now = tylix_core::time::now_ms();
        if now - self.load.warned.load(Ordering::Relaxed) > 10_000 {
            self.load.warned.store(now, Ordering::Relaxed);
            tracing::warn!(
                shed,
                limit = self.config.max_in_flight,
                "Overloaded: answering some requests 503"
            );
        }
        let mut res = if info.wants_html {
            let (title, message) = describe_status(503, None);
            let mut page = StatusPage::new(title, message);
            page.code = Some("503".into());
            html_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "text/html; charset=utf-8",
                page.render(),
            )
        } else {
            json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                json!({ "error": "The server is busy. Try again shortly." }),
            )
        };
        res.headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from(OVERLOADED_RETRY_AFTER));
        res.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        res
    }

    // Metrics and the access log, once a request is answered.
    fn finished(
        &self,
        info: &RequestInfo,
        route: Option<&MatchedRoute>,
        span: &trace::Span,
        status: StatusCode,
        elapsed: Duration,
    ) {
        if let Some(route) = route.and_then(MatchedRoute::get) {
            span.set_name(format!("{} {route}", info.method));
            span.set("http.route", route);
        }
        span.set("http.response.status_code", status.as_u16());
        if status.is_server_error() {
            span.fail(format_args!("HTTP {}", status.as_u16()));
        }
        span.end();
        if let Some(metrics) = &self.metrics {
            metrics.record(&info.method, route, status, elapsed);
        }
        self.log_request(info, status, elapsed);
    }

    fn log_request(&self, info: &RequestInfo, status: StatusCode, elapsed: Duration) {
        let ms = elapsed.as_millis() as u64;
        if self.config.slow_request_ms > 0 && ms > self.config.slow_request_ms {
            tracing::warn!(method = %info.method, path = %info.path, status = status.as_u16(), ms, request_id = %info.id, "Slow request");
            return;
        }
        if matches!(info.path.as_str(), "/health" | "/ready" | "/metrics") {
            return;
        }
        let log = match self.config.access_log {
            AccessLog::All => true,
            AccessLog::Api => info.path.starts_with("/api/"),
            AccessLog::Off => false,
        };
        if log {
            tracing::info!(request_id = %info.id, "{} {} {} {ms}ms", info.method, info.path, status.as_u16());
        }
    }
}

// The request as a span, part of the caller's trace when it sent a
// `traceparent`; `finished` adds how it ended.
async fn pipeline(State(shared): State<Shared>, req: Request, next: Next) -> Response {
    let started = Instant::now();
    let info = request_info(&req, shared.config.trust_proxy);
    let span = if !trace::enabled() || matches!(info.path.as_str(), "/health" | "/ready" | "/metrics") {
        trace::Span::default()
    } else {
        let parent = req.headers().get("traceparent").and_then(|v| v.to_str().ok());
        let span = trace::Span::start_as(trace::Kind::Server, parent, info.method.to_string());
        span.set("http.request.method", info.method.as_str());
        span.set("url.path", info.path.as_str());
        span.set("tylix.request_id", info.id.as_str());
        span
    };
    span.clone().scope(answer(shared, req, next, info, started, span)).await
}

async fn answer(
    shared: Shared,
    mut req: Request,
    next: Next,
    info: RequestInfo,
    started: Instant,
    span: trace::Span,
) -> Response {
    let req_version = req.version();
    req.extensions_mut().insert(info.clone());
    let route = (shared.metrics.is_some() || trace::enabled()).then(MatchedRoute::default);
    if let Some(route) = &route {
        req.extensions_mut().insert(route.clone());
    }
    let request_headers = req.headers().clone();
    let counted = {
        shared.load.in_flight.fetch_add(1, Ordering::Relaxed);
        InFlight(shared.clone())
    };
    let limit = shared.config.max_in_flight;
    let overloaded = limit > 0
        && shared.load.in_flight.load(Ordering::Relaxed) > limit
        && !matches!(info.path.as_str(), "/health" | "/ready" | "/metrics");

    let applied = shared.rules.find(info.method.as_str(), &info.path);
    let rule_cache = applied
        .cache
        .filter(|_| info.method == Method::GET || info.method == Method::HEAD);
    let mut res = if header_bytes(&req) > shared.config.max_header_bytes {
        let mut res = StatusCode::REQUEST_HEADER_FIELDS_TOO_LARGE.into_response();
        res.headers_mut()
            .insert(header::CONNECTION, HeaderValue::from_static("close"));
        res
    } else if overloaded {
        shared.overloaded(&info)
    } else if shared.is_cross_site_write(req.method(), req.uri().path(), req.headers()) {
        json_response(StatusCode::FORBIDDEN, json!({ "error": "Cross-site request blocked." }))
    } else if let Some(down) = shared.maintenance.holds(&info, req.headers()) {
        // "tylix off": the site is offline and this visitor isn't let through.
        shared.maintenance.respond(down, &info, req).await
    } else if let Some(retry_after) = match applied.rate_limit {
        Some((limit, index)) => shared.rule_refusal(index, limit, &info.ip).await,
        None => None,
    } {
        // A rule's rate limit is used up for this client.
        let mut res = json_response(StatusCode::TOO_MANY_REQUESTS, json!({ "error": "Too many requests" }));
        res.headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from(retry_after));
        res.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        res
    } else {
        match AssertUnwindSafe(next.run(req)).catch_unwind().await {
            Ok(res) => res,
            Err(panic) => failure_response(Failure::Internal(
                panic_message(panic.as_ref()),
                crate::trace::take_panic().map(Box::new),
            )),
        }
    };
    // The answer is made anew below; a body still on the wire stays unread.
    let closes = res.headers().get(header::CONNECTION).cloned();
    if let Some(failure) = res.extensions_mut().remove::<Failure>() {
        // A hosted frontend shows errors on browser navigations with its
        // own error page (its document with the error embedded).
        let document = match (&shared.document, info.wants_html) {
            (Some(document), true) => match shared.failure_error(&info, &failure) {
                Some((status, error, headers)) => {
                    shared.log_failure(&info, &failure);
                    document(DocumentRequest {
                        info: info.clone(),
                        headers: request_headers.clone(),
                        error: Some(error),
                    })
                    .await
                    .map(|mut res| {
                        *res.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
                        for (name, value) in headers {
                            if let (Ok(name), Ok(value)) =
                                (HeaderName::try_from(name.as_str()), HeaderValue::from_str(&value))
                                && !res.headers().contains_key(&name)
                            {
                                res.headers_mut().insert(name, value);
                            }
                        }
                        res
                    })
                }
                None => None,
            },
            _ => None,
        };
        res = match document {
            Some(res) => res,
            None => shared.render_failure(&info, failure),
        };
        if let Some(closes) = closes {
            res.headers_mut().insert(header::CONNECTION, closes);
        }
    }
    shared.apply_security_headers(&info, res.headers_mut());
    if shared.load.draining.load(Ordering::Relaxed) && req_version == axum::http::Version::HTTP_11 {
        // The client's next request goes to a server that stays up.
        res.headers_mut()
            .insert(header::CONNECTION, HeaderValue::from_static("close"));
    }
    // A rule's Cache-Control replaces whatever the route or server set.
    if let Some(cache) = rule_cache
        && (res.status().is_success() || res.status() == StatusCode::NOT_MODIFIED)
        && let Ok(value) = HeaderValue::from_str(cache)
    {
        res.headers_mut().insert(header::CACHE_CONTROL, value);
    }
    let res = if res.extensions().get::<Streamed>().is_some() {
        compress_stream(res, &request_headers, shared.config.compress_min_bytes)
    } else {
        let min_bytes = shared.config.compress_min_bytes;
        let res = page_etag(res, &info.method, &request_headers, min_bytes).await;
        compress_body(res, &request_headers, min_bytes).await
    };
    if res.extensions().get::<Streamed>().is_some() {
        let (parts, body) = res.into_parts();
        let guard = LogOnEnd {
            shared: shared.clone(),
            info,
            route,
            span,
            status: parts.status,
            started,
        };
        let body = body.into_data_stream().map(move |chunk| {
            let _ = (&guard, &counted);
            chunk
        });
        return Response::from_parts(parts, Body::from_stream(body));
    }
    shared.finished(&info, route.as_ref(), &span, res.status(), started.elapsed());
    res
}

// A fetch, not a browser loading the page: client navigation's, which gets
// the plain document.
fn is_navigation_fetch(headers: &HeaderMap) -> bool {
    let header = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    header("x-tylix-navigation").is_some() || header("sec-fetch-mode").is_some_and(|mode| mode != "navigate")
}

// The request a kept page's loads are made for: nobody's.
fn nobody(info: &RequestInfo) -> RequestInfo {
    RequestInfo {
        ip: "127.0.0.1".into(),
        ..info.clone()
    }
}

// Whether a page request carries credentials worth checking: a non-empty
// tylix_access_token cookie or an Authorization header (session.js).
fn has_credentials(headers: &HeaderMap) -> bool {
    headers.contains_key(header::AUTHORIZATION)
        || headers.get_all(header::COOKIE).iter().any(|value| {
            value.to_str().is_ok_and(|cookies| {
                cookies.split(';').any(|pair| {
                    pair.trim()
                        .strip_prefix("tylix_access_token=")
                        .is_some_and(|v| !v.is_empty())
                })
            })
        })
}

// The router as handlers see it, and the server (weakly: it holds the
// document function, which holds this), for in-process requests.
struct InProcess {
    router: axum::Router,
    shared: std::sync::Weak<Inner>,
}

// GET `url` through the app's own router (no pipeline: no maintenance,
// logging or compression), as the visitor of `headers`: their Cookie and
// Authorization, `Accept: application/json`. A failure is answered as an
// API client gets it (JSON). Set-Cookie is never passed on.
// The visitor's headers an in-process GET gets: a hosted frontend's load()
// (contract/frontend/render.md), and a .tyx page's fetch, which a browser
// would also send with its language and user agent (contract/pages).
const VISITOR: [header::HeaderName; 2] = [header::COOKIE, header::AUTHORIZATION];
const PAGE_VISITOR: [header::HeaderName; 4] = [
    header::COOKIE,
    header::AUTHORIZATION,
    header::ACCEPT_LANGUAGE,
    header::USER_AGENT,
];

async fn in_process_get(
    cell: &OnceLock<InProcess>,
    info: &RequestInfo,
    headers: &HeaderMap,
    url: &str,
    forward: &[header::HeaderName],
) -> Option<(StatusCode, Vec<u8>)> {
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    let in_process = cell.get()?;
    let mut builder = Request::builder()
        .method(Method::GET)
        .uri(url)
        .header(header::ACCEPT, "application/json");
    for name in forward {
        for value in headers.get_all(name) {
            builder = builder.header(name, value.clone());
        }
    }
    let Ok(mut req) = builder.body(Body::empty()) else {
        return Some((StatusCode::BAD_REQUEST, br#"{"error":"Bad request"}"#.to_vec()));
    };
    let call = RequestInfo {
        method: Method::GET,
        path: url.split('?').next().unwrap_or(url).to_string(),
        url: url.to_string(),
        wants_html: false,
        ..info.clone()
    };
    req.extensions_mut().insert(call.clone());
    let span = trace::Span::start(format!("GET {}", call.path));
    span.set("http.request.method", "GET");
    let route = MatchedRoute::default();
    if trace::enabled() {
        req.extensions_mut().insert(route.clone());
    }
    let mut res = span.scope(in_process.router.clone().oneshot(req)).await.ok()?;
    if let Some(route) = route.get() {
        span.set_name(format!("GET {route}"));
        span.set("http.route", route);
    }
    span.end();
    if let Some(failure) = res.extensions_mut().remove::<Failure>() {
        res = Shared(in_process.shared.upgrade()?).render_failure(&call, failure);
    }
    let status = res.status();
    let bytes = res.into_body().collect().await.ok()?.to_bytes();
    Some((status, bytes.to_vec()))
}

// The app's own GET /api/me, in-process with the page request's
// credentials: its body when it answers 200 with an object.
async fn session_user(cell: &OnceLock<InProcess>, info: &RequestInfo, headers: &HeaderMap) -> Option<Value> {
    let (status, body) = in_process_get(cell, info, headers, "/api/me", &VISITOR).await?;
    if status != StatusCode::OK {
        return None;
    }
    serde_json::from_slice::<Value>(&body).ok().filter(Value::is_object)
}

// { page, loads } from a server-rendered document's payload
// (<script type="application/json" id="tylix-ssr">), or None; as Node's payloadData.
fn payload_data(html: &str) -> Option<Value> {
    const MARK: &str = "<script type=\"application/json\" id=\"tylix-ssr\">";
    let start = html.find(MARK)? + MARK.len();
    let end = start + html[start..].find("</script>")?;
    let payload: Value = serde_json::from_str(&html[start..end]).ok()?;
    let loads = payload
        .get("loads")
        .filter(|l| l.is_array())
        .cloned()
        .unwrap_or_else(|| json!([]));
    Some(json!({ "page": payload.get("page").cloned().unwrap_or(Value::Null), "loads": loads }))
}

// The visitor's session for a page guard: the app's own GET /api/me,
// in-process with the request's credentials.
async fn page_session(
    cell: &OnceLock<InProcess>,
    info: &RequestInfo,
    headers: &HeaderMap,
) -> tylix_pages::guard::Session {
    use tylix_pages::guard::Session;
    match in_process_get(cell, info, headers, "/api/me", &VISITOR).await {
        Some((StatusCode::OK, body)) => serde_json::from_slice::<Value>(&body)
            .ok()
            .filter(Value::is_object)
            .map_or(Session::Unknown, Session::User),
        Some((StatusCode::UNAUTHORIZED, _)) => Session::SignedOut,
        _ => Session::Unknown,
    }
}

// The standard hosted-frontend document (contract/frontend/README.md,
// "Building the document"): server rendered through `renderer` when the
// build has SSR (contract/frontend/render.md), else client rendered.
fn hosted_document(
    frontend: Arc<Frontend>,
    in_process: Arc<OnceLock<InProcess>>,
    auth: bool,
    channels_port_env: Option<String>,
    renderer: Option<Arc<RenderPool>>,
) -> DocumentFn {
    Arc::new(move |req: DocumentRequest| {
        let frontend = frontend.clone();
        let in_process = in_process.clone();
        let channels_port_env = channels_port_env.clone();
        let renderer = renderer.clone();
        Box::pin(async move {
            let manifest = &frontend.manifest;
            // Without app/views/pages/errors the server's own page is used.
            if req.error.is_some() && !manifest.errors {
                return None;
            }
            // A URL with a broken %-escape can't be routed by anyone: a 400
            // (the error document, when the app has one).
            if req.error.is_none() && tylix_pages::decode_uri_component(&req.info.path).is_err() {
                return Some(failure_response(Failure::BadRequest));
            }
            let session = if auth {
                let user = if has_credentials(&req.headers) {
                    session_user(&in_process, &req.info, &req.headers).await
                } else {
                    None
                };
                Some(json!({ "user": user.unwrap_or(Value::Null) }))
            } else {
                None
            };
            let signed_in = session.as_ref().is_some_and(|s| !s["user"].is_null());
            if req.error.is_none()
                && !signed_in
                && req.info.path != manifest.login
                && frontend.is_protected(&req.info.path)
            {
                let mut res = Response::new(Body::empty());
                *res.status_mut() = StatusCode::FOUND;
                if let Ok(location) = HeaderValue::from_str(&frontend.login_location(&req.info.url)) {
                    res.headers_mut().insert(header::LOCATION, location);
                }
                res.headers_mut()
                    .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                return Some(res);
            }
            // router.strictNotFound: a URL no page has is a 404, whatever
            // the render says.
            let not_found = req.error.is_none() && frontend.not_found(&req.info.path);
            let links = match req.error {
                Some(_) => String::new(),
                None => frontend.links_for(&req.info.path).to_owned(),
            };
            // The globals block (contract/frontend/README.md, "The globals").
            let mut scripts = vec![frontend.channels_port_global(channels_port_env.as_deref())];
            if let Some(session) = &session {
                scripts.push(("SESSION", serialize_for_script(session)));
            }
            if let Some(error) = &req.error {
                scripts.push(("ERROR", serialize_for_script(error)));
            }
            if let Some(renderer) = &renderer {
                // The page cache: only a page the server rendered, for a
                // visitor who isn't signed in.
                let server = in_process.get().and_then(|p| p.shared.upgrade());
                if req.error.is_none()
                    && !signed_in
                    && !not_found
                    && let Some(server) = &server
                    && let Some((rule, cache)) = server.page_cache_for(&req.info, &req.headers)
                {
                    let (origin, _) = server.page_visitor(&req.headers);
                    let source = frontend.document(&links, &scripts);
                    let build = manifest.server_build.as_deref().unwrap_or("");
                    let name = cache_name(&req.info.url, &origin, "", &source, build);
                    let (in_process, info) = (in_process.clone(), nobody(&req.info));
                    let (load, failed) = watched(move |url: String| -> LoadFuture {
                        let (in_process, info) = (in_process.clone(), info.clone());
                        Box::pin(async move {
                            match in_process_get(&in_process, &info, &HeaderMap::new(), &url, &[]).await {
                                Some((status, body)) => (status.as_u16(), body),
                                None => (500, br#"{"error":"Server error"}"#.to_vec()),
                            }
                        })
                    });
                    let (renderer, url) = (renderer.clone(), req.info.url.clone());
                    let (frontend, links, session, mut scripts) = (
                        frontend.clone(),
                        links.clone(),
                        session.clone().unwrap_or(Value::Null),
                        scripts.clone(),
                    );
                    let kept = cached_page(cache, rule, name, move || async move {
                        match renderer.render(&url, session, None, &load).await {
                            RenderOutcome::Page {
                                status: 200,
                                html,
                                head,
                                data,
                            } if !failed.load(Ordering::Relaxed) => {
                                scripts.push(("SSR", "true".to_string()));
                                scripts.push(("DATA", data));
                                String::from_utf8(frontend.rendered_document(&links, &scripts, &html, &head)).ok()
                            }
                            _ => None,
                        }
                    })
                    .await;
                    if let Some((html, hit)) = kept {
                        let mut res = html_response(StatusCode::OK, "text/html; charset=utf-8", html);
                        page_cache::mark(&mut res, hit);
                        return Some(res);
                    }
                }
                let load = {
                    let (in_process, info, headers) = (in_process.clone(), req.info.clone(), req.headers.clone());
                    move |url: String| -> LoadFuture {
                        let (in_process, info, headers) = (in_process.clone(), info.clone(), headers.clone());
                        Box::pin(async move {
                            match in_process_get(&in_process, &info, &headers, &url, &VISITOR).await {
                                Some((status, body)) => (status.as_u16(), body),
                                None => (500, br#"{"error":"Server error"}"#.to_vec()),
                            }
                        })
                    }
                };
                let session_value = session.clone().unwrap_or(Value::Null);
                match renderer
                    .render(&req.info.url, session_value, req.error.clone(), &load)
                    .await
                {
                    RenderOutcome::Redirect(location) if req.error.is_none() => {
                        let mut res = Response::new(Body::empty());
                        *res.status_mut() = StatusCode::FOUND;
                        if let Ok(location) = HeaderValue::from_str(&location) {
                            res.headers_mut().insert(header::LOCATION, location);
                        }
                        res.headers_mut()
                            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                        return Some(res);
                    }
                    RenderOutcome::Page {
                        status,
                        html,
                        head,
                        data,
                    } => {
                        scripts.push(("SSR", "true".to_string()));
                        scripts.push(("DATA", data));
                        let status = if not_found {
                            StatusCode::NOT_FOUND
                        } else {
                            StatusCode::from_u16(status).unwrap_or(StatusCode::OK)
                        };
                        let mut res = html_response(
                            status,
                            "text/html; charset=utf-8",
                            frontend.rendered_document(&links, &scripts, &html, &head),
                        );
                        res.headers_mut()
                            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                        return Some(res);
                    }
                    RenderOutcome::Failed { error, quiet: false } => {
                        tracing::error!(request_id = %req.info.id, "Server rendering failed for {}; sending the client-rendered page instead: {error}", req.info.url);
                    }
                    _ => {}
                }
            }
            let status = if not_found {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::OK
            };
            let mut res = html_response(status, "text/html; charset=utf-8", frontend.document(&links, &scripts));
            res.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            Some(res)
        })
    })
}

impl Default for App {
    fn default() -> Self {
        Self::new()
    }
}

impl App {
    /// An app configured from the environment and the `.env` files in the
    /// current folder. A release build runs in production unless
    /// `NODE_ENV` says otherwise.
    pub fn new() -> Self {
        Self::load(Path::new("."), None)
    }

    /// [`App::new`] for the app in `base_dir`, with `shell` in place of the
    /// process's environment when given (tests).
    pub fn load(base_dir: &Path, shell: Option<std::collections::HashMap<String, String>>) -> Self {
        let default_mode = if cfg!(debug_assertions) {
            "development"
        } else {
            "production"
        };
        let env = match shell {
            Some(shell) => Env::load_with_shell(base_dir, default_mode, shell),
            None => Env::load(base_dir, default_mode),
        };
        let mut app = match env {
            Ok(env) => Self::with_env(env),
            Err(err) => {
                let mut app = Self::with_env(Env::from_map(Default::default()));
                app.errors.push(format!("Reading .env: {err}"));
                app
            }
        };
        // tylix.config as `tylix dev` / `tylix build` resolved it. A release
        // binary's embedded copy (see App::pack) replaces it.
        match AppConfig::load(base_dir) {
            Some(Ok(config)) => app.apply_config(config),
            Some(Err(err)) => app.errors.push(err),
            None => {}
        }
        app
    }

    fn server_config(env: &Env) -> ServerConfig {
        if env.get_non_empty("NODE_ENV").is_none() && !cfg!(debug_assertions) {
            ServerConfig::from_env(&env.clone().with_default("NODE_ENV", "production"))
        } else {
            ServerConfig::from_env(env)
        }
    }

    /// Layers a resolved `tylix.config` under the environment (see
    /// [`Env::with_config`]) and derives the server settings again;
    /// changes made with [`App::configure`] are kept.
    pub fn apply_config(&mut self, config: AppConfig) {
        self.env = self.env.clone().with_config(config);
        self.config = Self::server_config(&self.env);
        for f in &self.configurators {
            f(&mut self.config);
        }
    }

    /// The pack the app serves (when it has one).
    pub fn pack_handle(&self) -> Option<Arc<Pack>> {
        self.pack.clone()
    }

    /// An app configured from `env`.
    pub fn with_env(env: Env) -> Self {
        let config = Self::server_config(&env);
        Self {
            env,
            config,
            configurators: Vec::new(),
            pack: None,
            router: Router::new(),
            pages: None,
            assets: Assets::none(),
            checks: Vec::new(),
            metrics_sources: Vec::new(),
            rule_counter: None,
            page_cache: None,
            document: None,
            frontend: None,
            port_cell: None,
            layers: Vec::new(),
            errors: Vec::new(),
            maintenance_file: PathBuf::from(MAINTENANCE_FILE),
            draining: Arc::default(),
            app_root: None,
        }
    }

    pub fn env(&self) -> &Env {
        &self.env
    }

    pub fn config(&self) -> &ServerConfig {
        &self.config
    }

    /// Changes the server settings.
    pub fn configure(mut self, f: impl Fn(&mut ServerConfig) + Send + 'static) -> Self {
        f(&mut self.config);
        self.configurators.push(Box::new(f));
        self
    }

    /// Serves the pages and files in a pack embedded with
    /// [`tylix_pages::include_pack!`], then `public/` on disk for files the
    /// app writes at runtime.
    pub fn pack(self, bytes: &'static [u8]) -> Self {
        self.with_pack(Pack::from_static(bytes), PathBuf::from("public"))
    }

    /// [`App::pack`] for a pack read at runtime.
    pub fn pack_file(self, file: impl AsRef<Path>, public_dir: impl Into<PathBuf>) -> Self {
        let pack = std::fs::read(file.as_ref()).and_then(Pack::from_vec);
        self.with_pack(pack, public_dir.into())
    }

    fn with_pack(mut self, pack: io::Result<Arc<Pack>>, public_dir: PathBuf) -> Self {
        match pack {
            Ok(pack) => {
                match pack.read("config.json") {
                    Ok(Some(bytes)) => match AppConfig::parse(&bytes) {
                        Ok(config) => self.apply_config(config),
                        Err(err) => self.errors.push(err),
                    },
                    Ok(None) => {}
                    Err(err) => self.errors.push(format!("The embedded config can't be read: {err}")),
                }
                self.pack = Some(pack.clone());
                match Bundle::from_pack(pack.clone()) {
                    Ok(pages) => self.pages = pages,
                    Err(err) => self.errors.push(err.to_string()),
                }
                match Frontend::from_pack(&pack) {
                    Some(Ok(frontend)) => self.frontend = Some(Arc::new(frontend)),
                    Some(Err(err)) => self.errors.push(err),
                    None => {}
                }
                self.assets = Assets::from_pack(pack, Some(public_dir));
            }
            Err(err) => self.errors.push(format!("The embedded pack can't be read: {err}")),
        }
        self
    }

    /// The file whose presence takes the site offline ("tylix off"):
    /// `storage/framework/maintenance.json` in the current folder, or in
    /// the folder given to [`App::app_dir`].
    pub fn maintenance_file(mut self, file: impl Into<PathBuf>) -> Self {
        self.maintenance_file = file.into();
        self
    }

    /// Serves an app folder from disk: its `.tylix/pages` (when built) and
    /// `public/`.
    pub fn app_dir(mut self, dir: impl AsRef<Path>) -> Self {
        let dir = dir.as_ref();
        self.maintenance_file = dir.join(MAINTENANCE_FILE);
        self.app_root = Some(dir.to_path_buf());
        // The folder's resolved tylix.config (router.rules,
        // frontend.protected, ...), when tylix dev or tylix build wrote one.
        if dir != Path::new(".") {
            match AppConfig::load(dir) {
                Some(Ok(config)) => self.apply_config(config),
                Some(Err(err)) => self.errors.push(err),
                None => {}
            }
        }
        let pages = dir.join(".tylix").join("pages");
        if pages.join("manifest.json").exists() {
            match Bundle::from_dir(&pages) {
                Ok(bundle) => self.pages = Some(bundle),
                Err(err) => self.errors.push(err.to_string()),
            }
        }
        self.assets = Assets::from_app_dir(dir);
        match Frontend::from_dir(dir) {
            Some(Ok(frontend)) => self.frontend = Some(Arc::new(frontend)),
            Some(Err(err)) => self.errors.push(err),
            None => self.frontend = None,
        }
        self
    }

    /// The `serverBuild` of the hosted frontend this app serves, when it
    /// is server rendered: the digest its render workers must report
    /// (contract/frontend/render.md; `tylix doctor` compares it).
    pub fn server_build(&self) -> Option<&str> {
        self.frontend
            .as_ref()
            .filter(|f| f.manifest.ssr)
            .and_then(|f| f.manifest.server_build.as_deref())
    }

    /// Adds routes. App routes are matched before pages and files.
    pub fn routes(mut self, f: impl FnOnce(&mut Router)) -> Self {
        f(&mut self.router);
        self
    }

    /// A check `/ready` runs: it passes by returning `Ok` within 2 s.
    pub fn readiness_check<F, Fut>(mut self, name: &str, check: F) -> Self
    where
        F: Fn() -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<(), String>> + Send + 'static,
    {
        let check: Check = Arc::new(move || Box::pin(check()) as CheckFuture);
        self.checks.push((name.to_string(), check));
        self
    }

    /// Runs before `/metrics` is answered, to set gauges
    /// ([`tylix_core::metrics`]) that are read rather than kept, such as a
    /// queue's length. Given 2 s.
    pub fn metrics_source<F, Fut>(mut self, source: F) -> Self
    where
        F: Fn() -> Fut + Send + Sync + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        self.metrics_sources.push(Arc::new(move || {
            Box::pin(source()) as Pin<Box<dyn Future<Output = ()> + Send>>
        }));
        self
    }

    /// Counts route rules' rate limits (`router.rules`) with `counter`, a
    /// store every worker and server shares, instead of in this process:
    /// fixed windows under `ratelimit:rule:<index>:<ip>:<window start>`,
    /// the same keys as the Node and Go servers. A counter that fails lets
    /// the request through.
    pub fn shared_rule_counter<F, Fut>(mut self, counter: F) -> Self
    where
        F: Fn(String, u64) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<i64, String>> + Send + 'static,
    {
        self.rule_counter = Some(Arc::new(move |key, ttl| Box::pin(counter(key, ttl)) as CounterFuture));
        self
    }

    /// Keeps rendered pages in `cache`, the app's own, for the route rules
    /// that ask for it (`cache: { server, stale }`; see
    /// [`crate::page_cache`]). Without it those pages are rendered each time.
    pub fn page_cache<F, Fut>(mut self, cache: F) -> Self
    where
        F: Fn(String, u64, u64, PageCompute) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Value, String>> + Send + 'static,
    {
        self.page_cache = Some(Arc::new(move |name, ttl, stale, compute| {
            Box::pin(cache(name, ttl, stale, compute))
        }));
        self
    }

    /// Where to record the port the server binds (for requests the app
    /// makes to itself).
    pub fn track_port(mut self, cell: Arc<std::sync::atomic::AtomicU16>) -> Self {
        self.port_cell = Some(cell);
        self
    }

    /// A hosted frontend's document renderer (React, Vue, Svelte,
    /// Angular): browser navigations no route, page or file answered get
    /// it, and so do error statuses on browser navigations. An app whose
    /// folder or pack has a built frontend (`.tylix/frontend`) gets the
    /// standard one (contract/frontend) without calling this.
    pub fn document(mut self, document: DocumentFn) -> Self {
        self.document = Some(document);
        self
    }

    /// Shares `value` with every handler, which reads it with
    /// `axum::Extension<T>` (or from the request's extensions).
    pub fn extension<T: Clone + Send + Sync + 'static>(mut self, value: T) -> Self {
        self.layers.push(Box::new(move |router: axum::Router| {
            router.layer(axum::Extension(value))
        }));
        self
    }

    /// Records a problem that stops the server from starting (reported by
    /// [`App::into_router`] and [`App::run`]).
    pub fn fail(mut self, error: impl Into<String>) -> Self {
        self.errors.push(error.into());
        self
    }

    /// The finished router (for tests, or to serve it yourself).
    pub fn into_router(self) -> io::Result<axum::Router> {
        if !self.errors.is_empty() {
            return Err(io::Error::other(self.errors.join("\n")));
        }
        let rules = rules_from_config(self.env.config("router.rules")).map_err(io::Error::other)?;
        // APP_DEBUG: crashes are placed (file, line, stack) in their answer.
        if self.config.debug {
            crate::trace::enable();
        }
        // The router as handlers see it, for in-process requests (a hosted
        // frontend's /api/me and its pages' loads), set once it is built.
        let in_process: Arc<OnceLock<InProcess>> = Arc::new(OnceLock::new());
        let mut pool = None;
        let mut hosted = None;
        let document = match (self.document, self.frontend) {
            (Some(document), _) => Some(document),
            (None, Some(frontend)) => {
                hosted = Some(frontend.clone());
                // SSR: render workers, started now so the first page is
                // rendered too (contract/frontend/render.md).
                let renderer = frontend.manifest.ssr.then(|| {
                    let env = &self.env;
                    RenderPool::new(RenderOptions::new(
                        &frontend.dir,
                        frontend.manifest.server_build.clone(),
                        |key| env.get(key),
                    ))
                });
                pool.clone_from(&renderer);
                if let Some(pool) = &renderer
                    && tokio::runtime::Handle::try_current().is_ok()
                {
                    pool.warm();
                }
                Some(hosted_document(
                    frontend,
                    in_process.clone(),
                    self.router.gets.iter().any(|p| p == "/api/me"),
                    self.env.get("CHANNELS_PORT"),
                    renderer,
                ))
            }
            (None, None) => None,
        };
        // Native .tyx pages with `ssr`: page render workers
        // (contract/pages/render.md).
        let page_renderer = match (&self.pages, &pool) {
            (Some(pages), None) if pages.manifest().ssr => {
                let env = &self.env;
                let dir = self
                    .app_root
                    .clone()
                    .or_else(|| std::env::current_dir().ok())
                    .unwrap_or_else(|| PathBuf::from("."));
                let renderer = RenderPool::new(RenderOptions::for_pages(
                    &dir,
                    pages.manifest().built_with.compiler.clone(),
                    |key| env.get(key),
                ));
                if tokio::runtime::Handle::try_current().is_ok() {
                    renderer.warm();
                }
                Some(renderer)
            }
            _ => None,
        };
        let mut page_assets = HashMap::new();
        if page_renderer.is_some() {
            pool.clone_from(&page_renderer);
            if let Some(pages) = &self.pages {
                for url in pages.manifest().assets.keys() {
                    if let Ok(Some((bytes, _))) = pages.asset(url, "") {
                        page_assets.insert(url.clone(), Arc::<[u8]>::from(bytes));
                    }
                }
            }
        }
        // The inline scripts of what the app serves; a bundle or frontend
        // build without them predates the strict policy.
        let mut page_hashes = Vec::new();
        let mut csp_ready = true;
        if let Some(pages) = &self.pages {
            match &pages.manifest().csp {
                Some(csp) => page_hashes.extend(csp.script_hashes.iter().cloned()),
                None => csp_ready = false,
            }
        }
        if let Some(frontend) = &hosted {
            match &frontend.manifest.script_hashes {
                Some(hashes) => page_hashes.extend(hashes.iter().cloned()),
                None => csp_ready = false,
            }
        }
        if !csp_ready
            && self.config.csp_mode == crate::config::CspMode::Enforce
            && self.config.csp_strict == crate::config::CspStrict::Enforce
            && self.config.csp == crate::config::DEFAULT_CSP
        {
            tracing::warn!("{}", crate::csp::NOT_READY_WARNING);
        }
        let csp_headers = crate::csp::csp_headers(&self.config, &page_hashes, csp_ready);
        let shared = Shared(Arc::new(Inner {
            csp_headers,
            metrics: self.config.metrics.then(HttpMetrics::new),
            metrics_sources: self.metrics_sources,
            config: self.config,
            rules,
            rule_counts: RuleCounts::default(),
            multipart_routes: self.router.multipart.into_iter().collect(),
            rule_counter: self.rule_counter,
            page_cache: self.page_cache,
            pages: self.pages,
            assets: self.assets,
            static_files: StaticFiles::default(),
            checks: self.checks,
            document,
            hosted,
            renderer: pool,
            page_renderer,
            page_assets: Arc::new(page_assets),
            in_process: in_process.clone(),
            started: Instant::now(),
            maintenance: Maintenance::new(self.maintenance_file),
            load: Load {
                draining: self.draining,
                ..Load::default()
            },
        }));
        let fallback = {
            let shared = shared.clone();
            move |req: Request| {
                let shared = shared.clone();
                async move {
                    let info = req
                        .extensions()
                        .get::<RequestInfo>()
                        .cloned()
                        .unwrap_or_else(|| request_info(&req, false));
                    shared.fallback(&info, req.headers()).await
                }
            }
        };
        let mut routes = self
            .router
            .inner
            .route_layer(from_fn_with_state(shared.clone(), read_body));
        if shared.metrics.is_some() || trace::enabled() {
            routes = routes.route_layer(from_fn(note_route));
        }
        let mut router = routes.fallback(fallback.clone()).method_not_allowed_fallback(fallback);
        for layer in self.layers {
            router = layer(router);
        }
        let _ = in_process.set(InProcess {
            router: router.clone(),
            shared: Arc::downgrade(&shared.0),
        });
        Ok(router.layer(from_fn_with_state(shared, pipeline)))
    }

    /// Listens on `PORT` (the next free one with `AUTO_PORT`) until
    /// SIGINT/SIGTERM. `on_listen` gets the port actually bound.
    pub async fn serve_with(self, on_listen: impl FnOnce(u16)) -> io::Result<()> {
        let config = self.config.clone();
        let port_cell = self.port_cell.clone();
        let draining = self.draining.clone();
        let router = self.into_router()?;
        let mut port = config.port;
        let mut attempts = 0;
        let listener = loop {
            let bound = match tokio::net::TcpListener::bind(("::", port)).await {
                Err(err) if err.kind() != io::ErrorKind::AddrInUse => {
                    tokio::net::TcpListener::bind(("0.0.0.0", port)).await
                }
                other => other,
            };
            match bound {
                Ok(listener) => break listener,
                Err(err)
                    if err.kind() == io::ErrorKind::AddrInUse
                        && config.auto_port
                        && port != 0
                        && attempts < config.port_attempts =>
                {
                    tracing::warn!("Port {port} is already in use, trying {}...", port + 1);
                    attempts += 1;
                    port += 1;
                }
                Err(err) => {
                    let hint = if err.kind() == io::ErrorKind::AddrInUse && !config.auto_port {
                        " Set AUTO_PORT=true to use the next free port, or change PORT."
                    } else {
                        ""
                    };
                    return Err(io::Error::new(err.kind(), format!("Port {port}: {err}.{hint}")));
                }
            }
        };
        let bound = listener.local_addr()?.port();
        if let Some(cell) = port_cell {
            cell.store(bound, std::sync::atomic::Ordering::SeqCst);
        }
        on_listen(bound);
        connections::serve(
            listener,
            router,
            Timeouts {
                keep_alive: Duration::from_millis(config.keep_alive_timeout_ms),
                shutdown_delay: Duration::from_millis(config.shutdown_delay_ms),
                shutdown: Duration::from_millis(config.shutdown_timeout_ms),
            },
            shutdown_signal(),
            move || {
                draining.store(true, Ordering::Relaxed);
                // A second signal doesn't wait.
                tokio::spawn(async {
                    shutdown_signal().await;
                    std::process::exit(1);
                });
            },
        )
        .await
    }

    /// [`App::serve_with`], printing where it listens.
    pub async fn serve(self) -> io::Result<()> {
        let production = self.config.production;
        self.serve_with(|port| {
            println!(
                "Tylix (Rust) {} server listening on http://localhost:{port}",
                if production { "production" } else { "development" }
            );
        })
        .await
    }

    /// Sets up logging, starts a Tokio runtime and serves until stopped.
    /// Exits the process with status 1 if the server can't start.
    pub fn run(self) {
        crate::logging::init(&self.env, self.config.production);
        let result = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .and_then(|rt| rt.block_on(self.serve()));
        if let Err(err) = result {
            if err.kind() == io::ErrorKind::TimedOut {
                eprintln!("{err}");
            } else {
                eprintln!("✘ Failed to start: {err}");
            }
            std::process::exit(1);
        }
    }
}

async fn shutdown_signal() {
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

/// The `tylix_locale` cookie (a page's `setLocale()`), for the render
/// worker: letters, digits and `-` only, at most 35 characters.
fn locale_cookie(header: &str) -> String {
    header
        .split(';')
        .filter_map(|pair| pair.trim().strip_prefix("tylix_locale="))
        .next()
        .filter(|value| {
            !value.is_empty() && value.len() <= 35 && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        .unwrap_or("")
        .to_string()
}

/// `[("page", 12.3ms), ("render", 40ms)]` → `page;dur=12.3, render;dur=40.0`.
pub(crate) fn server_timing(phases: &[(&str, std::time::Duration)]) -> String {
    phases
        .iter()
        .map(|(name, d)| format!("{name};dur={:.1}", d.as_secs_f64() * 1000.0))
        .collect::<Vec<_>>()
        .join(", ")
}

#[cfg(test)]
mod locale_cookie_tests {
    #[test]
    fn reads_only_a_plain_locale() {
        assert_eq!(super::locale_cookie("a=1; tylix_locale=fr-CA; b=2"), "fr-CA");
        assert_eq!(super::locale_cookie("tylix_locale=<script>"), "");
        assert_eq!(super::locale_cookie("session=x"), "");
    }
}
