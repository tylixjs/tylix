//! Maintenance mode, as `@tylix/core`'s `http/maintenance.js` does it:
//! while `storage/framework/maintenance.json` exists ("tylix off"), every
//! request gets a 503 (a page for browsers, JSON otherwise), except
//! `/health`, `/ready` and `/metrics`, client IPs on the allow list and
//! visitors with the bypass cookie, which the page's password form sets.
//! "tylix on" removes the file. The file is looked at once a second at
//! most, and a file that can't be read as JSON still means "offline".
//!
//! Responses are the Node server's byte for byte (contract/http).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use axum::body::Body;
use axum::extract::Request;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};

use crate::maintenance_text::{LIVE_SCRIPT, PAGE_START};
use crate::request::RequestInfo;

/// Where the state lives, relative to the app folder.
pub const MAINTENANCE_FILE: &str = "storage/framework/maintenance.json";
const PATH: &str = "/_maintenance";
const COOKIE: &str = "tylix_maintenance";
const COOKIE_SECONDS: u64 = 12 * 60 * 60;
const EXEMPT_PATHS: [&str; 3] = ["/health", "/ready", "/metrics"];
const CHECK_EVERY: Duration = Duration::from_secs(1);
const MAX_ATTEMPTS: u32 = 10;
const ATTEMPT_WINDOW: Duration = Duration::from_secs(5 * 60);
const MAX_FORM_BYTES: usize = 8 * 1024;
const FORM_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
const DEFAULT_MESSAGE: &str = "We're making some improvements and will be back shortly.";

/// The site's maintenance settings while it is offline.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct State {
    pub message: Option<String>,
    pub retry_after: Option<u64>,
    /// The password's hash (`tylix-auth`'s format).
    pub password: Option<String>,
    /// The bypass cookie's value.
    pub token: Option<String>,
    pub allow: Vec<String>,
}

impl State {
    /// Reads the file's text the way `parseState` does.
    pub fn parse(text: &str) -> Self {
        let data = match serde_json::from_str::<Value>(text) {
            Ok(Value::Object(map)) => map,
            _ => Default::default(),
        };
        let string = |key: &str| data.get(key).and_then(Value::as_str);
        let retry_after = match data.get("retryAfter") {
            Some(Value::Number(n)) => n.as_f64(),
            Some(Value::String(s)) => s.trim().parse::<f64>().ok(),
            _ => None,
        }
        .filter(|n| n.fract() == 0.0 && *n > 0.0 && *n < 9e15)
        .map(|n| n as u64);
        let token = string("token").filter(|t| {
            (32..=128).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        });
        Self {
            message: string("message").filter(|m| !m.trim().is_empty()).map(str::to_string),
            retry_after,
            password: string("password").filter(|p| !p.is_empty()).map(str::to_string),
            token: token.map(str::to_string),
            allow: data
                .get("allow")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter_map(Value::as_str)
                        .filter(|ip| !ip.is_empty())
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default(),
        }
    }

    fn has_password(&self) -> bool {
        self.password.is_some() && self.token.is_some()
    }
}

#[derive(Default)]
struct Cached {
    checked: Option<Instant>,
    seen: Option<(Option<SystemTime>, u64)>,
    state: Option<Arc<State>>,
}

/// One per server: reads the file and answers for it.
pub(crate) struct Maintenance {
    file: PathBuf,
    cached: Mutex<Cached>,
    attempts: Mutex<HashMap<String, (u32, Instant)>>,
}

impl Maintenance {
    pub(crate) fn new(file: PathBuf) -> Self {
        Self {
            file,
            cached: Mutex::new(Cached::default()),
            attempts: Mutex::new(HashMap::new()),
        }
    }

    /// The current state, or `None` when the site is online.
    pub(crate) fn current(&self) -> Option<Arc<State>> {
        let mut cached = self.cached.lock().expect("maintenance state");
        if cached.checked.is_some_and(|at| at.elapsed() < CHECK_EVERY) {
            return cached.state.clone();
        }
        cached.checked = Some(Instant::now());
        let Ok(meta) = std::fs::metadata(&self.file) else {
            cached.seen = None;
            cached.state = None;
            return None;
        };
        let key = (meta.modified().ok(), meta.len());
        if cached.seen != Some(key) {
            cached.seen = Some(key);
            let text = std::fs::read_to_string(&self.file).unwrap_or_default();
            cached.state = Some(Arc::new(State::parse(&text)));
        }
        cached.state.clone()
    }

    /// The state when this request is held back by it; `None` lets it
    /// through (online, an exempt path, an allowed IP or the cookie).
    pub(crate) fn holds(&self, info: &RequestInfo, headers: &HeaderMap) -> Option<Arc<State>> {
        let down = self.current()?;
        if EXEMPT_PATHS.contains(&info.path.as_str()) {
            return None;
        }
        if down.allow.iter().any(|ip| plain_ip(ip) == plain_ip(&info.ip)) {
            return None;
        }
        if let Some(token) = &down.token
            && cookie(headers, COOKIE).is_some_and(|given| same_token(given, token))
        {
            return None;
        }
        Some(down)
    }

    fn limited(&self, ip: &str) -> bool {
        let mut attempts = self.attempts.lock().expect("maintenance attempts");
        let now = Instant::now();
        if attempts.len() > 10_000 {
            attempts.retain(|_, (_, reset)| *reset > now);
        }
        let entry = attempts.entry(ip.to_string()).or_insert((0, now + ATTEMPT_WINDOW));
        if entry.1 <= now {
            *entry = (0, now + ATTEMPT_WINDOW);
        }
        entry.0 += 1;
        entry.0 > MAX_ATTEMPTS
    }

    /// The answer to a request [`Maintenance::holds`] held back.
    pub(crate) async fn respond(&self, down: Arc<State>, info: &RequestInfo, req: Request) -> Response {
        if info.path == PATH && req.method() == axum::http::Method::POST && down.has_password() {
            return self.login(down, info, req).await;
        }
        if info.wants_html {
            let page = render(
                down.message.as_deref(),
                down.has_password(),
                &next_path(&info.url),
                None,
            );
            page_response(StatusCode::SERVICE_UNAVAILABLE, page, down.retry_after)
        } else {
            let message = down.message.as_deref().unwrap_or(DEFAULT_MESSAGE);
            json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                json!({ "error": message, "maintenance": true }),
                down.retry_after,
            )
        }
    }

    // A form post (the page's own form) is answered with the page or a
    // redirect; a JSON post with JSON.
    async fn login(&self, down: Arc<State>, info: &RequestInfo, req: Request) -> Response {
        let content_type = req
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        let raw = tokio::time::timeout(FORM_TIMEOUT, axum::body::to_bytes(req.into_body(), MAX_FORM_BYTES))
            .await
            .unwrap_or_else(|_| Ok(Default::default()))
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default();
        let json_body = content_type == "application/json";
        let (password, next) = if json_body {
            match serde_json::from_str::<Value>(&raw) {
                Ok(data) => (
                    data.get("password")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    data.get("next").and_then(Value::as_str).map(str::to_string),
                ),
                Err(_) => (String::new(), None),
            }
        } else {
            let form = parse_form(&raw);
            (
                form.get("password").cloned().unwrap_or_default(),
                form.get("next").cloned(),
            )
        };
        let next = next_path(next.as_deref().unwrap_or("/"));
        let answer = |status: StatusCode, error: &str| {
            if json_body {
                json_response(status, json!({ "error": error, "maintenance": true }), down.retry_after)
            } else {
                let page = render(down.message.as_deref(), true, &next, Some(error));
                page_response(status, page, down.retry_after)
            }
        };

        if self.limited(&info.ip) {
            return answer(
                StatusCode::TOO_MANY_REQUESTS,
                "Too many attempts. Try again in a few minutes.",
            );
        }
        let hash = down.password.clone();
        let verified = crate::passwords::verify(password, hash).await.unwrap_or(false);
        if !verified {
            return answer(StatusCode::UNAUTHORIZED, "That password isn't right.");
        }

        let mut cookie = format!(
            "{COOKIE}={}; Path=/; Max-Age={COOKIE_SECONDS}; HttpOnly; SameSite=Lax",
            down.token.as_deref().unwrap_or_default()
        );
        if info.secure {
            cookie.push_str("; Secure");
        }
        let mut res = if json_body {
            json_response(StatusCode::OK, json!({ "ok": true }), None)
        } else {
            let mut res = Response::new(Body::empty());
            *res.status_mut() = StatusCode::SEE_OTHER;
            if let Ok(location) = HeaderValue::from_str(&next) {
                res.headers_mut().insert(header::LOCATION, location);
            }
            res
        };
        if let Ok(value) = HeaderValue::from_str(&cookie) {
            res.headers_mut().insert(header::SET_COOKIE, value);
        }
        res.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        res
    }
}

fn page_response(status: StatusCode, page: String, retry_after: Option<u64>) -> Response {
    let mut res = Response::new(Body::from(page));
    *res.status_mut() = status;
    let headers = res.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Some(seconds) = retry_after {
        headers.insert(header::RETRY_AFTER, HeaderValue::from(seconds));
    }
    res
}

fn json_response(status: StatusCode, body: Value, retry_after: Option<u64>) -> Response {
    let mut res = (status, axum::Json(body)).into_response();
    let headers = res.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Some(seconds) = retry_after {
        headers.insert(header::RETRY_AFTER, HeaderValue::from(seconds));
    }
    res
}

/// `maintenanceNext`: a plain same-site path, else "/".
fn next_path(value: &str) -> String {
    // Browsers leave tabs and line ends out of a URL: "/\t/x" is "//x" to them.
    let value = value.replace(['\t', '\r', '\n'], "");
    if value.starts_with('/') && !value.starts_with("//") && !value.starts_with("/\\") && !value.starts_with(PATH) {
        value
    } else {
        "/".to_string()
    }
}

/// `plainIp`: "::ffff:203.0.113.7" is 203.0.113.7.
fn plain_ip(ip: &str) -> &str {
    match ip.get(..7) {
        Some(prefix) if prefix.eq_ignore_ascii_case("::ffff:") && ip.contains('.') => &ip[7..],
        _ => ip,
    }
}

fn cookie<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .find_map(|part| {
            let (key, value) = part.split_once('=')?;
            (key.trim() == name).then(|| value.trim())
        })
}

fn same_token(given: &str, expected: &str) -> bool {
    given.len() == expected.len()
        && given
            .bytes()
            .zip(expected.bytes())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0
}

/// `application/x-www-form-urlencoded`, as `URLSearchParams` reads it (the
/// first value of each name wins).
fn parse_form(raw: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for pair in raw.split('&').filter(|p| !p.is_empty()) {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        out.entry(decode(key)).or_insert_with(|| decode(value));
    }
    out
}

fn decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < bytes.len() => match (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                (Some(h), Some(l)) => {
                    out.push(h * 16 + l);
                    i += 2;
                }
                _ => out.push(b'%'),
            },
            b => out.push(b),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn esc(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            c => out.push(c),
        }
    }
    out
}

/// `renderMaintenancePage`: the same bytes.
pub fn render(message: Option<&str>, password_form: bool, next: &str, error: Option<&str>) -> String {
    let form = if password_form {
        let invalid = if error.is_some() {
            " autofocus aria-invalid=\"true\" aria-describedby=\"error\""
        } else {
            ""
        };
        let error_line = match error {
            Some(error) => format!(
                "      <p class=\"error\" id=\"error\" role=\"alert\">{}</p>\n",
                esc(error)
            ),
            None => String::new(),
        };
        format!(
            "<form method=\"post\" action=\"{PATH}\">\n      <input type=\"hidden\" name=\"next\" value=\"{}\">\n      <label for=\"password\">Have the password?</label>\n      <div class=\"row\">\n        <input id=\"password\" name=\"password\" type=\"password\" autocomplete=\"current-password\" required{invalid}>\n        <button type=\"submit\">Enter</button>\n      </div>\n{error_line}    </form>\n",
            esc(next)
        )
    } else {
        String::new()
    };
    format!(
        "{PAGE_START}{}</p>\n    <p class=\"live\" id=\"live\" hidden>This page reloads by itself when the site is back.</p>\n    {form}</main>\n  <script data-next=\"{}\">{LIVE_SCRIPT}</script>\n</body>\n</html>\n",
        esc(message.unwrap_or(DEFAULT_MESSAGE)),
        esc(next)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_file_like_node() {
        let state = State::parse(
            r#"{"message":"Back soon","retryAfter":600,"password":"scrypt$x","token":"0123456789abcdef0123456789abcdef","allow":["1.2.3.4",""]}"#,
        );
        assert_eq!(state.message.as_deref(), Some("Back soon"));
        assert_eq!(state.retry_after, Some(600));
        assert_eq!(state.allow, vec!["1.2.3.4".to_string()]);
        assert!(state.has_password());

        let broken = State::parse("{ not json");
        assert_eq!(broken, State::default());
        assert_eq!(State::parse(r#"{"token":"XYZ","retryAfter":-1}"#).token, None);
    }

    #[test]
    fn forms_next_and_ips() {
        let form = parse_form("password=open+sesame%21&next=%2Fposts%3Fpage%3D2&password=second");
        assert_eq!(form["password"], "open sesame!");
        assert_eq!(form["next"], "/posts?page=2");
        assert_eq!(decode("100%"), "100%");
        assert_eq!(next_path("//evil.example"), "/");
        assert_eq!(next_path("/\t/evil.example"), "/");
        assert_eq!(next_path("/a\r\nb"), "/ab");
        assert_eq!(next_path("/_maintenance"), "/");
        assert_eq!(next_path("/a?b=1"), "/a?b=1");
        assert_eq!(plain_ip("::ffff:10.0.0.1"), "10.0.0.1");
        assert_eq!(plain_ip("::1"), "::1");
        assert!(same_token("abc", "abc"));
        assert!(!same_token("abc", "abd"));
    }

    #[test]
    fn page_escapes() {
        let html = render(Some("<b>"), true, "/\"x", Some("bad"));
        assert!(html.contains("<p class=\"msg\">&lt;b&gt;</p>"));
        assert!(html.contains("value=\"/&quot;x\""));
        assert!(html.contains("role=\"alert\">bad</p>"));
        assert!(html.ends_with("</html>\n"));
    }
}
