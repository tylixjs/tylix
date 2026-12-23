//! What `METRICS=true` records about requests, under the names the Node
//! server uses, in [`tylix_core::metrics::DEFAULT`] with the app's own.

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use axum::extract::{MatchedPath, Request};
use axum::http::{Method, StatusCode};
use axum::middleware::Next;
use axum::response::Response;
use tylix_core::metrics::{self, BUCKETS, Counter, Histogram};

/// The app route that answers a request, set once it is matched: on the
/// request's extensions from the start when metrics or tracing are on.
#[derive(Clone, Default)]
pub(crate) struct MatchedRoute(Arc<OnceLock<String>>);

impl MatchedRoute {
    pub(crate) fn get(&self) -> Option<&str> {
        self.0.get().map(String::as_str)
    }
}

/// Inside the router: notes the route's pattern, as Node writes it.
pub(crate) async fn note_route(req: Request, next: Next) -> Response {
    if let (Some(route), Some(path)) = (
        req.extensions().get::<MatchedRoute>(),
        req.extensions().get::<MatchedPath>(),
    ) {
        let _ = route.0.set(node_path(path.as_str()));
    }
    next.run(req).await
}

/// `/posts/{id}` as Node writes it: `/posts/:id`.
fn node_path(path: &str) -> String {
    path.split('/')
        .map(|s| match s.strip_prefix('{').and_then(|s| s.strip_suffix('}')) {
            Some(name) if name.starts_with('*') => name.to_string(),
            Some(name) => format!(":{name}"),
            None => s.to_string(),
        })
        .collect::<Vec<_>>()
        .join("/")
}

pub(crate) struct HttpMetrics {
    requests: Arc<Counter>,
    duration: Arc<Histogram>,
}

impl HttpMetrics {
    pub(crate) fn new() -> Self {
        let labels = &["method", "route"];
        Self {
            requests: metrics::counter(
                "http_requests_total",
                "HTTP requests by method, route and status",
                &["method", "route", "status"],
            ),
            duration: metrics::histogram(
                "http_request_duration_seconds",
                "HTTP request duration by method and route",
                BUCKETS,
                labels,
            ),
        }
    }

    pub(crate) fn record(&self, method: &Method, route: Option<&MatchedRoute>, status: StatusCode, elapsed: Duration) {
        // The route's pattern, not the URL: /posts/:id stays one series.
        // The same for a method nobody defined: a client can send any word.
        let route = match route.and_then(MatchedRoute::get) {
            Some(route) => route,
            None if status == StatusCode::NOT_FOUND => "not_found",
            None => "other",
        };
        let method = match method.as_str() {
            m @ ("GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS") => m,
            _ => "other",
        };
        self.requests.inc(&[method, route, status.as_str()]);
        self.duration.observe(elapsed.as_secs_f64(), &[method, route]);
    }
}

/// Sets the gauges read when the metrics are.
pub(crate) fn set_gauges(uptime: Duration, in_flight: usize, shed: usize) {
    if let Some(bytes) = resident_memory() {
        metrics::gauge("process_resident_memory_bytes", "Resident memory", &[]).set(bytes as f64, &[]);
    }
    metrics::gauge("process_uptime_seconds", "Seconds since the process started", &[])
        .set(uptime.as_secs() as f64, &[]);
    metrics::gauge("http_requests_in_flight", "Requests being answered", &[]).set(in_flight as f64, &[]);
    metrics::gauge(
        "http_requests_shed",
        "Requests answered 503 because the server was overloaded",
        &[],
    )
    .set(shed as f64, &[]);
}

/// The process's memory in use, in bytes (Linux only).
fn resident_memory() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let line = status.lines().find_map(|l| l.strip_prefix("VmRSS:"))?;
    let kilobytes: u64 = line.trim().strip_suffix("kB")?.trim().parse().ok()?;
    Some(kilobytes * 1024)
}

#[cfg(test)]
mod tests {
    #[test]
    fn captures_become_params() {
        assert_eq!(super::node_path("/posts/{id}/files/{*path}"), "/posts/:id/files/*path");
        assert_eq!(super::node_path("/"), "/");
    }
}
