//! The page cache (`contract/pages/README.md`, "Page cache"): with a route
//! rule `cache: { server: '30s', stale: '5m' }`, a server-rendered page is
//! rendered once and kept in the app's store, so every worker and server
//! answers it. As `packages/cli/src/server/pageCache.js` does.
//!
//! Kept pages are the same for everybody, so they are rendered as nobody:
//! the page's loads carry no cookies, no Authorization and no user agent,
//! and its language is only the locale that was picked for the visitor. A
//! request with a login never reads or writes the cache.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, header};
use axum::response::Response;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tylix_router::ServerCache;

use crate::compress::KeepEncoded;
use crate::render::LoadFuture;

/// Renders the value to keep; `Null` when there is nothing to keep.
pub type PageCompute = Box<dyn FnOnce() -> Pin<Box<dyn Future<Output = Value> + Send>> + Send>;
type PageCacheFuture = Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>;
/// The app's cache, as [`crate::App::page_cache`] takes it: the value under
/// a name, or the computed one, kept for the seconds given and then for the
/// stale seconds while the next one is computed.
pub type PageCacheFn = Arc<dyn Fn(String, u64, u64, PageCompute) -> PageCacheFuture + Send + Sync>;

/// A longer URL is rendered each time.
const MAX_CACHED_URL: usize = 512;
/// Bigger pages aren't kept.
const MAX_CACHED_HTML: usize = 4 * 1024 * 1024;
const NAME_URL: usize = 150;
/// What the pages this process keeps may take together. Every address has a
/// page of its own, and anybody can make up addresses (/posts?x=1,
/// /posts?x=2...): without an end to it they fill the store.
const MAX_KEPT: usize = 256 * 1024 * 1024;
/// For the entry around a page.
const PER_PAGE: usize = 1024;

/// The pages this process has put in the store and that are still there.
struct KeptPages {
    max: usize,
    size: usize,
    pages: HashMap<String, (usize, Instant)>,
    swept: Option<Instant>,
    warned: bool,
}

static KEPT: LazyLock<Mutex<KeptPages>> = LazyLock::new(|| Mutex::new(KeptPages::new(MAX_KEPT)));

impl KeptPages {
    fn new(max: usize) -> Self {
        KeptPages {
            max,
            size: 0,
            pages: HashMap::new(),
            swept: None,
            warned: false,
        }
    }

    /// Whether another page may be kept under this name.
    fn has_room(&mut self, name: &str, now: Instant) -> bool {
        if self.size < self.max || self.pages.contains_key(name) {
            return true;
        }
        if self
            .swept
            .is_none_or(|at| now.duration_since(at) >= Duration::from_secs(1))
        {
            self.swept = Some(now);
            self.pages.retain(|_, (_, until)| *until > now);
            self.size = self.pages.values().map(|(size, _)| size).sum();
        }
        if self.size < self.max {
            return true;
        }
        if !self.warned {
            self.warned = true;
            tracing::warn!(
                "The page cache is full: pages that are not in it are rendered for each request, until older ones expire."
            );
        }
        false
    }

    fn add(&mut self, name: String, length: usize, until: Instant) {
        let size = length + PER_PAGE;
        let before = self.pages.insert(name, (size, until)).map_or(0, |(size, _)| size);
        self.size = self.size + size - before;
    }
}

/// Whether this request's page may come from the cache: no login.
pub(crate) fn may_cache(method: &Method, url: &str, headers: &HeaderMap) -> bool {
    matches!(*method, Method::GET | Method::HEAD)
        && url.len() <= MAX_CACHED_URL
        && headers.get(header::AUTHORIZATION).is_none_or(HeaderValue::is_empty)
        && !headers.get_all(header::COOKIE).iter().any(|value| {
            String::from_utf8_lossy(value.as_bytes()).split(';').any(|pair| {
                let pair = pair.trim();
                ["tylix_access_token=", "tylix_refresh_token="]
                    .iter()
                    .any(|name| pair.strip_prefix(name).is_some_and(|v| !v.is_empty()))
            })
        })
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// `page:<path and query>:<hash>`, so `cache.clear("page:/posts")` drops the
/// pages below /posts. The hash holds the document before it was rendered:
/// a new build never answers an old page.
pub(crate) fn cache_name(url: &str, origin: &str, locale: &str, source: &[u8], build: &str) -> String {
    let shown: String = url
        .chars()
        .map(|c| if c.is_ascii_graphic() { c } else { '?' })
        .take(NAME_URL)
        .collect();
    let source = hex(&Sha256::digest(source));
    let hash = Sha256::digest(["1", origin, url, locale, &source, build].join("\n"));
    format!("page:{shown}:{}", hex(&hash[..16]))
}

/// The kept page and whether it was there already; `None` when there is
/// none: the request is then rendered as one without a rule. A store that
/// fails never stops a page.
pub(crate) async fn cached_page<F, Fut>(
    cache: &PageCacheFn,
    rule: ServerCache,
    name: String,
    render: F,
) -> Option<(String, bool)>
where
    F: FnOnce() -> Fut + Send + 'static,
    Fut: Future<Output = Option<String>> + Send + 'static,
{
    let by = uuid::Uuid::new_v4().to_string();
    let compute: PageCompute = {
        let (by, name) = (by.clone(), name.clone());
        let stays = Duration::from_millis(rule.ttl_ms + rule.stale_ms);
        Box::new(move || {
            Box::pin(async move {
                if !KEPT.lock().expect("kept pages").has_room(&name, Instant::now()) {
                    return Value::Null;
                }
                match render().await {
                    Some(html) if html.len() <= MAX_CACHED_HTML => {
                        let mut kept = KEPT.lock().expect("kept pages");
                        kept.add(name, html.len(), Instant::now() + stays);
                        json!({ "html": html, "by": by })
                    }
                    _ => Value::Null,
                }
            })
        })
    };
    let (ttl, stale) = (rule.ttl_ms.div_ceil(1000), rule.stale_ms.div_ceil(1000));
    match cache(name.clone(), ttl, stale, compute).await {
        Ok(mut value) => {
            let hit = value["by"].as_str() != Some(by.as_str());
            match value.get_mut("html").map(Value::take) {
                Some(Value::String(html)) => Some((html, hit)),
                _ => None,
            }
        }
        Err(err) => {
            tracing::warn!("The page cache failed for {name}: {err}");
            None
        }
    }
}

/// The kept page's headers. Browsers ask again each time (the ETag answers
/// 304), unless the rule has a Cache-Control of its own.
pub(crate) fn mark(res: &mut Response, hit: bool) {
    let headers = res.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-cache"));
    headers.insert(
        HeaderName::from_static("cache-status"),
        HeaderValue::from_static(if hit { "Tylix; hit" } else { "Tylix; fwd=miss" }),
    );
    res.extensions_mut().insert(KeepEncoded);
}

/// A page's load for a kept page, and whether one of its answers was 429 or
/// 5xx: a page with a passing failure in it isn't kept.
pub(crate) fn watched<L>(load: L) -> (impl Fn(String) -> LoadFuture + Send + Sync + 'static, Arc<AtomicBool>)
where
    L: Fn(String) -> LoadFuture + Send + Sync + 'static,
{
    let failed = Arc::new(AtomicBool::new(false));
    let seen = failed.clone();
    let load = move |url: String| -> LoadFuture {
        let (answer, seen) = (load(url), seen.clone());
        Box::pin(async move {
            let (status, body) = answer.await;
            if status == 429 || status >= 500 {
                seen.store(true, Ordering::Relaxed);
            }
            (status, body)
        })
    };
    (load, failed)
}

// ---- the visitor's locale ----

fn attribute<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    let at = tag.find(&format!(" {name}=\""))? + name.len() + 3;
    tag[at..].split('"').next()
}

fn is_locale(value: &str) -> bool {
    !value.is_empty() && value.len() <= 35 && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn match_locale<'a>(wanted: &str, locales: &[&'a str]) -> Option<&'a str> {
    if wanted.is_empty() {
        return None;
    }
    let base = |l: &str| l.split('-').next().unwrap_or("").to_ascii_lowercase();
    let want = base(wanted);
    locales
        .iter()
        .find(|l| l.eq_ignore_ascii_case(wanted))
        .or_else(|| locales.iter().find(|l| l.eq_ignore_ascii_case(&want)))
        .or_else(|| locales.iter().find(|l| base(l) == want))
        .copied()
}

/// The locale a document is rendered in for a visitor (`visitorLocale` in
/// `@tylix/compiler`): their `tylix_locale` cookie, then Accept-Language by
/// its q-values, then the default. Empty when the document has no
/// translations, or its URL names the locale.
pub(crate) fn visitor_locale(document: &[u8], cookie: &str, accept_language: &str) -> String {
    let head = document
        .windows(7)
        .position(|w| w == b"</head>")
        .map_or(document, |end| &document[..end]);
    let head = String::from_utf8_lossy(head);
    let lower = head.to_ascii_lowercase();
    let Some(start) = lower.match_indices("<html").map(|(at, _)| at).find(|at| {
        lower[at + 5..]
            .chars()
            .next()
            .is_some_and(|c| c.is_whitespace() || c == '>')
    }) else {
        return String::new();
    };
    let tag = head[start..].split('>').next().unwrap_or("");
    let locales: Vec<&str> = attribute(tag, "data-tylix-locales")
        .unwrap_or("")
        .split_whitespace()
        .filter(|l| is_locale(l))
        .collect();
    if locales.is_empty() {
        return String::new();
    }
    if matches!(
        attribute(tag, "data-tylix-locale-prefix"),
        Some("except-default" | "all")
    ) {
        return String::new();
    }
    choose_locale(&locales, cookie, accept_language)
}

/// Which of `locales` (the default first) a visitor gets.
pub(crate) fn choose_locale(locales: &[&str], cookie: &str, accept_language: &str) -> String {
    if let Some(found) = match_locale(if is_locale(cookie) { cookie } else { "" }, locales) {
        return found.to_string();
    }
    let mut wanted: Vec<(&str, f64)> = accept_language
        .split(',')
        .filter_map(|part| {
            let mut params = part.trim().split(';');
            let tag = params.next().unwrap_or("").trim();
            let q = params
                .find_map(|p| p.trim_start().strip_prefix("q="))
                .map_or(Some(1.0), |q| {
                    let end = q.find(|c: char| !c.is_ascii_digit() && c != '.').unwrap_or(q.len());
                    if end == 0 { Some(1.0) } else { q[..end].parse().ok() }
                })?;
            (is_locale(tag) && q > 0.0).then_some((tag, q))
        })
        .collect();
    wanted.sort_by(|a, b| b.1.total_cmp(&a.1));
    wanted
        .iter()
        .find_map(|(tag, _)| match_locale(tag, locales))
        .or(locales.first().copied())
        .unwrap_or("")
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_a_page_as_node_does() {
        // The same values are in pageCache.test.js and page_cache_test.go.
        assert_eq!(
            cache_name("/posts/1?page=2", "http://a.test", "fr", b"<html></html>", ""),
            NAME
        );
        assert!(cache_name(&format!("/{}", "a".repeat(400)), "", "", b"", "").len() < 200);
    }
    const NAME: &str = "page:/posts/1?page=2:f81960f70b8d1edabd4613ab1b9bd915";

    #[test]
    fn made_up_addresses_do_not_fill_the_store() {
        let now = Instant::now();
        let later = now + Duration::from_secs(60);
        let mut kept = KeptPages::new(10 * (1000 + PER_PAGE));
        let mut added = 0;
        for i in 0..50 {
            let name = format!("page:/?x={i}");
            if kept.has_room(&name, now) {
                kept.add(name, 1000, later);
                added += 1;
            }
        }
        assert_eq!(added, 10);
        // One that is there can be renewed, and expired ones make room.
        assert!(kept.has_room("page:/?x=3", now));
        kept.add("page:/?x=3".to_string(), 1000, later);
        assert_eq!(kept.size, 10 * (1000 + PER_PAGE));
        assert!(!kept.has_room("page:/new", now + Duration::from_secs(2)));
        assert!(kept.has_room("page:/new", later + Duration::from_secs(1)));
        assert_eq!(kept.size, 0);
    }

    #[test]
    fn a_login_or_a_long_url_is_never_cached() {
        let with = |name: &'static str, value: &'static str| {
            let mut headers = HeaderMap::new();
            headers.insert(name, HeaderValue::from_static(value));
            may_cache(&Method::GET, "/", &headers)
        };
        assert!(with("cookie", "theme=dark; tylix_access_token="));
        assert!(!with("cookie", "theme=dark; tylix_access_token=x"));
        assert!(!with("cookie", "tylix_refresh_token=x"));
        assert!(!with("authorization", "Bearer x"));
        assert!(!may_cache(&Method::POST, "/", &HeaderMap::new()));
        assert!(!may_cache(&Method::GET, &"/".repeat(513), &HeaderMap::new()));
    }

    #[test]
    fn picks_the_locale_the_render_would() {
        let doc = b"<!DOCTYPE html>\n<html lang=\"en\" data-tylix-locales=\"en fr pt-BR\">\n<head></head>";
        assert_eq!(visitor_locale(doc, "", "de;q=0.9, fr-CA;q=0.95, en;q=0.1"), "fr");
        assert_eq!(visitor_locale(doc, "en", "fr"), "en");
        assert_eq!(visitor_locale(doc, "", "pt"), "pt-BR");
        assert_eq!(visitor_locale(doc, "", "fr;q=0, *"), "en");
        assert_eq!(visitor_locale(doc, "<x>", ""), "en");
        let prefixed = b"<html data-tylix-locales=\"en fr\" data-tylix-locale-prefix=\"all\"><head></head>";
        assert_eq!(visitor_locale(prefixed, "fr", "fr"), "");
        assert_eq!(visitor_locale(b"<html><head></head>", "fr", "fr"), "");
    }
}
