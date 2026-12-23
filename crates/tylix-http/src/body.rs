use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::{FromRequestParts, MatchedPath, Request, State};
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use http_body_util::{BodyExt, LengthLimitError, Limited};
use serde_json::{Value, json};

use crate::server::Shared;

/// The exact bytes the client sent (webhook signatures are computed over
/// these, so they must not be re-serialised). Empty without a body.
#[derive(Debug, Clone, Default)]
pub struct RawBody(pub Bytes);

/// The request body as JSON, like `req.body` in Node: the parsed value
/// for a JSON request, `{}` for an empty or non-JSON one. Invalid JSON
/// never reaches a handler (the server answers `400`).
#[derive(Debug, Clone)]
pub struct JsonBody(pub Value);

impl<S: Send + Sync> FromRequestParts<S> for RawBody {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        Ok(parts.extensions.get::<RawBody>().cloned().unwrap_or_default())
    }
}

impl<S: Send + Sync> FromRequestParts<S> for JsonBody {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        Ok(parts
            .extensions
            .get::<JsonBody>()
            .cloned()
            .unwrap_or_else(|| JsonBody(json!({}))))
    }
}

/// A multipart body the server left alone, for a route that reads it itself
/// once its guards let the request through ([`crate::Router::reads_multipart`]).
#[derive(Clone)]
pub struct UnreadBody(Arc<Unread>);

struct Unread {
    body: Mutex<Option<Body>>,
    finished: AtomicBool,
    limits: BodyLimits,
}

/// What the server would have held the body to.
#[derive(Debug, Clone, Copy)]
pub struct BodyLimits {
    /// `MAX_BODY_BYTES`.
    pub max_body_bytes: usize,
    /// A matching `router.rules` `bodyLimit`.
    pub rule: Option<u64>,
    /// `BODY_TIMEOUT_MS`.
    pub timeout: Duration,
}

impl UnreadBody {
    /// The body, the first time.
    pub fn take(&self) -> Option<Body> {
        self.0.body.lock().unwrap_or_else(|e| e.into_inner()).take()
    }

    /// Says that it was read to its end, so the connection can be used
    /// again.
    pub fn finished(&self) {
        self.0.finished.store(true, Ordering::Relaxed);
    }

    pub fn limits(&self) -> BodyLimits {
        self.0.limits
    }
}

fn is_multipart(content_type: &str) -> bool {
    let kind = content_type.split(';').next().unwrap_or_default();
    kind.trim().eq_ignore_ascii_case("multipart/form-data")
}

fn is_json(content_type: &str) -> bool {
    let t = content_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    t == "application/json" || t.ends_with("+json")
}

// HTTP/1.1: a request has a body only when it says so.
fn has_body(headers: &HeaderMap) -> bool {
    match headers.get(header::CONTENT_LENGTH) {
        Some(len) => len.as_bytes() != b"0",
        None => headers.contains_key(header::TRANSFER_ENCODING),
    }
}

fn error(status: StatusCode, message: &str) -> Response {
    (status, axum::Json(json!({ "error": message }))).into_response()
}

fn too_large() -> Response {
    unread(StatusCode::PAYLOAD_TOO_LARGE, "Request body too large")
}

fn unread(status: StatusCode, message: &str) -> Response {
    let mut res = error(status, message);
    // The rest of the body may still be on the wire: don't reuse the
    // connection.
    res.headers_mut()
        .insert(header::CONNECTION, HeaderValue::from_static("close"));
    res
}

/// Reads the body of a request a route matched, once, as `readBody` in
/// `@tylix/core` does: `413` over MAX_BODY_BYTES, `408` past BODY_TIMEOUT_MS, `400` for
/// invalid JSON.
pub(crate) async fn read_body(State(shared): State<Shared>, req: Request, next: Next) -> Response {
    let (mut parts, body) = req.into_parts();
    if !has_body(&parts.headers) {
        parts.extensions.insert(RawBody::default());
        parts.extensions.insert(JsonBody(json!({})));
        return next.run(Request::from_parts(parts, Body::empty())).await;
    }
    // router.rules' bodyLimit for this route, else MAX_BODY_BYTES.
    let rule = shared.rules.find(parts.method.as_str(), parts.uri.path()).body_limit;
    let max = rule.map_or(shared.config.max_body_bytes, |n| n as usize);
    let limit = Duration::from_millis(shared.config.body_timeout_ms);
    let content_type = parts
        .headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let reads_it = is_multipart(content_type)
        && parts.extensions.get::<MatchedPath>().is_some_and(|path| {
            let route = (parts.method.clone(), path.as_str().to_owned());
            shared.multipart_routes.contains(&route)
        });
    if reads_it {
        let unread = UnreadBody(Arc::new(Unread {
            body: Mutex::new(Some(body)),
            finished: AtomicBool::new(false),
            limits: BodyLimits {
                max_body_bytes: shared.config.max_body_bytes,
                rule,
                timeout: limit,
            },
        }));
        parts.extensions.insert(unread.clone());
        parts.extensions.insert(RawBody::default());
        parts.extensions.insert(JsonBody(json!({})));
        let mut res = next.run(Request::from_parts(parts, Body::empty())).await;
        // A guard answered, and the files are still on the wire.
        if !unread.0.finished.load(Ordering::Relaxed) {
            res.headers_mut()
                .insert(header::CONNECTION, HeaderValue::from_static("close"));
        }
        return res;
    }
    let declared = parts
        .headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok()?.trim().parse::<u64>().ok());
    if declared.is_some_and(|n| n > max as u64) {
        return too_large();
    }
    let Ok(read) = tokio::time::timeout(limit, Limited::new(body, max).collect()).await else {
        return unread(StatusCode::REQUEST_TIMEOUT, "Request body took too long");
    };
    let bytes = match read {
        Ok(collected) => collected.to_bytes(),
        Err(err) if err.downcast_ref::<LengthLimitError>().is_some() => return too_large(),
        Err(err) => return error(StatusCode::BAD_REQUEST, &err.to_string()),
    };
    let parsed = if bytes.is_empty() || !is_json(content_type) {
        json!({})
    } else {
        // Node decodes the bytes as UTF-8 (replacing bad sequences) first.
        match serde_json::from_str::<Value>(&String::from_utf8_lossy(&bytes)) {
            Ok(value) => value,
            Err(_) => return error(StatusCode::BAD_REQUEST, "Invalid JSON body"),
        }
    };
    parts.extensions.insert(RawBody(bytes.clone()));
    parts.extensions.insert(JsonBody(parsed));
    next.run(Request::from_parts(parts, Body::from(bytes))).await
}

#[cfg(test)]
mod tests {
    use super::*;

    // RUSTSEC-2026-0650: with serde_json's raw_value feature (axum and sqlx
    // turn it on), layers of this key got past the nesting limit and
    // overflowed the stack, which aborts the process.
    #[test]
    fn a_body_of_nested_raw_values_is_refused_not_a_stack_overflow() {
        let mut body = "1".to_string();
        for _ in 0..50 {
            let text = format!("{}{body}{}", "[".repeat(120), "]".repeat(120))
                .replace('\\', "\\u005c")
                .replace('"', "\\u0022");
            body = format!(r#"{{"$serde_json::private::RawValue":"{text}"}}"#);
        }
        assert!(body.len() < 64 * 1024);
        assert!(serde_json::from_str::<Value>(&body).is_err());
    }
}
