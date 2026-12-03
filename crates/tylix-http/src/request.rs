use std::net::SocketAddr;

use axum::extract::{ConnectInfo, FromRequestParts};
use axum::http::request::Parts;
use axum::http::{HeaderMap, Method, Request};

/// What the server knows about a request before any handler runs.
/// Handlers can take it as an extractor.
#[derive(Debug, Clone)]
pub struct RequestInfo {
    /// `X-Request-Id`: the client's when it looks like an id, else a new
    /// UUID. It is on the response and on every log line.
    pub id: String,
    pub method: Method,
    /// The raw path (still percent-encoded), without the query string.
    pub path: String,
    /// The path and query as sent.
    pub url: String,
    /// The client's address (the last X-Forwarded-For hop with TRUST_PROXY).
    pub ip: String,
    /// HTTPS, directly or (with TRUST_PROXY) per X-Forwarded-Proto.
    pub secure: bool,
    /// A browser navigation that should get a page, not JSON.
    pub wants_html: bool,
}

impl<S: Send + Sync> FromRequestParts<S> for RequestInfo {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        Ok(parts
            .extensions
            .get::<RequestInfo>()
            .cloned()
            .unwrap_or_else(|| RequestInfo {
                id: String::new(),
                method: parts.method.clone(),
                path: parts.uri.path().to_string(),
                url: parts.uri.to_string(),
                ip: "unknown".into(),
                secure: false,
                wants_html: false,
            }))
    }
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

// The last comma-separated value of a forwarding header.
fn last_hop(value: &str) -> Option<&str> {
    value.split(',').map(str::trim).rfind(|s| !s.is_empty())
}

fn is_request_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

/// A browser opening a page: `Sec-Fetch-Mode: navigate` (also a page load a
/// service worker passes on, which Chrome sends with `Sec-Fetch-Dest: empty`),
/// `Sec-Fetch-Dest: document`, or without those an `Accept` with `text/html`
/// outside `/api/`. GET only. Same rule as Server.js in @tylix/core.
pub(crate) fn wants_html(method: &Method, path: &str, headers: &HeaderMap) -> bool {
    if method != Method::GET {
        return false;
    }
    if header(headers, "sec-fetch-mode") == Some("navigate") {
        return true;
    }
    match header(headers, "sec-fetch-dest") {
        Some(dest) if !dest.is_empty() => dest == "document",
        _ => !path.starts_with("/api/") && header(headers, "accept").unwrap_or_default().contains("text/html"),
    }
}

pub(crate) fn request_info<B>(req: &Request<B>, trust_proxy: bool) -> RequestInfo {
    let headers = req.headers();
    let id = match header(headers, "x-request-id") {
        Some(given) if is_request_id(given) => given.to_string(),
        _ => uuid::Uuid::new_v4().to_string(),
    };
    let remote = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|c| c.0.ip().to_string());
    let ip = trust_proxy
        .then(|| header(headers, "x-forwarded-for").and_then(last_hop).map(String::from))
        .flatten()
        .or(remote)
        .unwrap_or_else(|| "unknown".into());
    let secure = trust_proxy
        && header(headers, "x-forwarded-proto")
            .and_then(last_hop)
            .is_some_and(|p| p.eq_ignore_ascii_case("https"));
    let path = req.uri().path().to_string();
    let url = req
        .uri()
        .path_and_query()
        .map_or_else(|| path.clone(), |pq| pq.as_str().to_string());
    RequestInfo {
        wants_html: wants_html(req.method(), &path, headers),
        id,
        method: req.method().clone(),
        path,
        url,
        ip,
        secure,
    }
}

/// The host the request was sent to (X-Forwarded-Host with TRUST_PROXY).
pub(crate) fn request_host(headers: &HeaderMap, trust_proxy: bool) -> String {
    let forwarded = if trust_proxy {
        header(headers, "x-forwarded-host").unwrap_or_default()
    } else {
        ""
    };
    let raw = if forwarded.is_empty() {
        header(headers, "host").unwrap_or_default()
    } else {
        forwarded.rsplit(',').next().unwrap_or_default()
    };
    raw.trim().to_ascii_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_ids() {
        assert!(is_request_id("abc-123_x.y:z"));
        assert!(!is_request_id("has space"));
        assert!(!is_request_id(&"a".repeat(129)));
    }

    #[test]
    fn html_navigations() {
        let mut h = HeaderMap::new();
        h.insert("accept", "text/html".parse().unwrap());
        assert!(wants_html(&Method::GET, "/x", &h));
        assert!(!wants_html(&Method::GET, "/api/x", &h));
        assert!(!wants_html(&Method::HEAD, "/x", &h));
        h.insert("sec-fetch-dest", "document".parse().unwrap());
        assert!(wants_html(&Method::GET, "/api/x", &h));
        h.insert("sec-fetch-dest", "empty".parse().unwrap());
        assert!(!wants_html(&Method::GET, "/x", &h));
        // A navigation a service worker passed on with fetch(event.request).
        h.insert("sec-fetch-mode", "navigate".parse().unwrap());
        assert!(wants_html(&Method::GET, "/x", &h));
        assert!(!wants_html(&Method::POST, "/x", &h));
    }
}
