//! A hosted frontend's document (React, Vue, Svelte, Angular), served the
//! way `tylix start` serves it: `contract/frontend/README.md`, from the
//! manifest and shell `tylix build` writes to `.tylix/frontend/`.
//!
//! [`App`](crate::App) loads them with its app folder or pack and answers
//! browser navigations no route or file took with the document: the
//! session from the app's own `GET /api/me` (called in-process), the
//! `frontend.protected` redirect, and error statuses as the frontend's own
//! error page. Pages render in the browser; server rendering comes with
//! the render worker (rfcs/0003, F3).

use std::path::Path;

use serde::Deserialize;
use serde_json::Value;
use tylix_pages::Pack;

/// Where `tylix build` writes the manifest and shell, in the app folder.
pub const FRONTEND_DIR: &str = ".tylix/frontend";
/// The manifest format this server reads.
pub const MANIFEST_VERSION: u64 = 1;
const OUTLET: &str = "<!--ssr-outlet-->";

/// `.tylix/frontend/manifest.json`.
/// The script after the globals block (contract/frontend/README.md, "The
/// globals"): the same for every document, so a Content-Security-Policy
/// allows it by its hash. It copies the block to `window.__TYLIX_<NAME>__`.
pub const GLOBALS_SCRIPT: &str = r#"(function(){var e=document.getElementById("tylix-globals");if(!e)return;var d=JSON.parse(e.textContent);for(var k in d)window["__TYLIX_"+k+"__"]=d[k]})()"#;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub version: u64,
    #[serde(default)]
    pub driver: String,
    pub shell: String,
    /// Byte offset just after `<head ...>`.
    pub head: usize,
    /// Byte offset of `</head>`.
    pub head_end: usize,
    /// Byte offset just after `<body ...>`.
    pub body: usize,
    /// Byte offset of `<!--ssr-outlet-->`, when the shell has one.
    pub outlet: Option<usize>,
    /// What the outlet becomes when the page isn't server rendered.
    #[serde(default)]
    pub fallback: String,
    #[serde(default)]
    pub ssr: bool,
    #[serde(default)]
    pub protected: Vec<String>,
    #[serde(default = "default_login")]
    pub login: String,
    /// `app/views/pages/errors` exists: error statuses get the document.
    #[serde(default)]
    pub errors: bool,
    pub channels_port: Option<Value>,
    pub loading_screen: Option<String>,
    #[serde(default)]
    pub extra_head: String,
    /// The inline scripts every document has (`'sha256-…'`, sorted): the
    /// shell's, the loading screen's, the extra head's and
    /// [`GLOBALS_SCRIPT`]. `None` for builds by 3.1 or earlier,
    /// whose inline scripts aren't known.
    #[serde(default)]
    pub script_hashes: Option<Vec<String>>,
    /// With SSR: the digest of `dist/server` the render worker must report
    /// (contract/frontend/render.md).
    #[serde(default)]
    pub server_build: Option<String>,
    /// The Tylix router's page table (`frontend.router: "tylix"`), in match
    /// order, or `None` when the app routes itself.
    #[serde(default)]
    pub pages: Option<Vec<PageRef>>,
    /// `router.strictNotFound`: a URL no page has answers 404.
    #[serde(default)]
    pub strict_not_found: bool,
    /// `router.redirects`, `to` already a path.
    #[serde(default)]
    pub redirects: Vec<RedirectRef>,
}

/// A page in the manifest's table: its route ID and path pattern.
#[derive(Debug, Clone, Deserialize)]
pub struct PageRef {
    #[serde(default)]
    pub id: Option<String>,
    pub path: String,
    /// `<link>` tags for the page's own scripts and styles.
    #[serde(default)]
    pub links: String,
}

/// A redirect in the manifest (contract/router, "Redirects").
#[derive(Debug, Clone, Deserialize)]
pub struct RedirectRef {
    pub from: String,
    pub to: String,
    #[serde(default)]
    pub status: Option<u16>,
}

fn default_login() -> String {
    "/login".into()
}

/// A built hosted frontend: its manifest and shell.
#[derive(Debug, Clone)]
pub struct Frontend {
    pub manifest: Manifest,
    shell: Vec<u8>,
    /// The page table as a matcher, when the manifest has one.
    pages: Option<tylix_router::Router>,
    redirects: tylix_router::Redirects,
    /// The app folder (`.` for a pack): where `dist/server` is for SSR.
    pub dir: std::path::PathBuf,
}

impl Frontend {
    /// Checks the manifest against its shell.
    pub fn new(manifest_json: &[u8], shell: Vec<u8>) -> Result<Self, String> {
        let manifest: Manifest =
            serde_json::from_slice(manifest_json).map_err(|e| format!("{FRONTEND_DIR}/manifest.json: {e}"))?;
        if manifest.version != MANIFEST_VERSION {
            return Err(format!(
                "{FRONTEND_DIR}/manifest.json is format version {}; this server reads {MANIFEST_VERSION}. Run `tylix build` again.",
                manifest.version
            ));
        }
        let ordered = manifest.head <= manifest.head_end
            && manifest.head_end < manifest.body
            && manifest.body <= shell.len()
            && match manifest.outlet {
                Some(at) => at >= manifest.body && shell.get(at..at + OUTLET.len()) == Some(OUTLET.as_bytes()),
                None => true,
            };
        if !ordered {
            return Err(format!(
                "{FRONTEND_DIR}/manifest.json doesn't match {FRONTEND_DIR}/{}. Run `tylix build` again.",
                manifest.shell
            ));
        }
        let pages = match &manifest.pages {
            Some(list) => Some(
                tylix_router::Router::new(list.iter().map(|p| p.path.clone())).map_err(|e| {
                    format!("{FRONTEND_DIR}/manifest.json has a bad page table ({e}). Run `tylix build` again.")
                })?,
            ),
            None => None,
        };
        let redirects = tylix_router::Redirects::new(
            manifest
                .redirects
                .iter()
                .map(|r| tylix_router::Redirect {
                    from: r.from.clone(),
                    to: r.to.clone(),
                    status: r.status.unwrap_or(tylix_router::DEFAULT_REDIRECT_STATUS),
                })
                .collect(),
        );
        Ok(Self {
            manifest,
            shell,
            pages,
            redirects,
            dir: ".".into(),
        })
    }

    /// From `<app_dir>/.tylix/frontend`, when `tylix build` wrote it.
    pub fn from_dir(app_dir: &Path) -> Option<Result<Self, String>> {
        let dir = app_dir.join(FRONTEND_DIR);
        let manifest = match std::fs::read(dir.join("manifest.json")) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return None,
            Err(err) => return Some(Err(format!("{FRONTEND_DIR}/manifest.json: {err}"))),
        };
        Some(shell_name(&manifest).and_then(|name| {
            let shell = std::fs::read(dir.join(&name)).map_err(|e| format!("{FRONTEND_DIR}/{name}: {e}"))?;
            Ok(Self {
                dir: app_dir.to_path_buf(),
                ..Self::new(&manifest, shell)?
            })
        }))
    }

    /// From a release pack (`frontend/` in it), when the app has one.
    pub fn from_pack(pack: &Pack) -> Option<Result<Self, String>> {
        let manifest = match pack.read("frontend/manifest.json") {
            Ok(Some(bytes)) => bytes,
            Ok(None) => return None,
            Err(err) => return Some(Err(format!("The embedded frontend manifest can't be read: {err}"))),
        };
        Some(shell_name(&manifest).and_then(|name| {
            let shell = pack
                .read(&format!("frontend/{name}"))
                .map_err(|e| format!("The embedded frontend shell can't be read: {e}"))?
                .ok_or_else(|| format!("The pack has no frontend/{name}. Run `tylix build` again."))?;
            Self::new(&manifest, shell)
        }))
    }

    /// Whether `frontend.protected` covers `path` (contract/frontend:
    /// "/x", "/x/*", "/x/**", trailing slashes ignored).
    pub fn is_protected(&self, path: &str) -> bool {
        is_protected(&self.manifest.protected, path)
    }

    /// `router.redirects` for a GET or HEAD request no route or file took:
    /// its status and Location, the query string kept.
    pub fn redirect_for(&self, path: &str, search: &str) -> Option<(u16, String)> {
        self.redirects.find(path, search)
    }

    /// With `router.strictNotFound`: no page has this (raw) path.
    pub fn not_found(&self, path: &str) -> bool {
        self.manifest.strict_not_found && self.pages.as_ref().is_some_and(|pages| pages.find_raw(path).is_none())
    }

    /// The `<link>` tags of the page at this (raw) path, `""` for none: its
    /// files then load with the document, not after the app's first script.
    pub fn links_for(&self, path: &str) -> &str {
        let found = self.pages.as_ref().and_then(|pages| pages.find_raw(path));
        let page = found.and_then(|(index, _)| self.manifest.pages.as_ref()?.get(index));
        page.map_or("", |page| page.links.as_str())
    }

    /// Where a guest asking for `target` (path and query) is sent.
    pub fn login_location(&self, target: &str) -> String {
        format!("{}?next={}", self.manifest.login, encode_uri_component(target))
    }

    /// The document: the shell with `scripts` after `<head ...>`, the
    /// page's `links` and the extra head before `</head>`, the loading screen after `<body ...>`
    /// and the fallback in the outlet (a client-rendered page).
    pub fn document(&self, links: &str, globals: &[(&str, String)]) -> Vec<u8> {
        self.assemble(links, globals, None)
    }

    /// The document of a server-rendered page: `html` in the outlet,
    /// `head` before `</head>` (ahead of the extra head), no loading screen.
    pub fn rendered_document(&self, links: &str, globals: &[(&str, String)], html: &str, head: &str) -> Vec<u8> {
        self.assemble(links, globals, Some((html, head)))
    }

    fn assemble(&self, links: &str, globals: &[(&str, String)], rendered: Option<(&str, &str)>) -> Vec<u8> {
        let m = &self.manifest;
        let shell = &self.shell;
        let mut out = Vec::with_capacity(shell.len() + 8192);
        out.extend_from_slice(&shell[..m.head]);
        if !globals.is_empty() {
            out.extend_from_slice(b"<script type=\"application/json\" id=\"tylix-globals\">{");
            for (i, (name, value)) in globals.iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                out.push(b'"');
                out.extend_from_slice(name.as_bytes());
                out.extend_from_slice(b"\":");
                out.extend_from_slice(value.as_bytes());
            }
            out.extend_from_slice(b"}</script><script>");
            out.extend_from_slice(GLOBALS_SCRIPT.as_bytes());
            out.extend_from_slice(b"</script>");
        }
        out.extend_from_slice(&shell[m.head..m.head_end]);
        out.extend_from_slice(links.as_bytes());
        if let Some((_, head)) = rendered {
            out.extend_from_slice(head.as_bytes());
        }
        if !m.extra_head.is_empty() {
            out.extend_from_slice(m.extra_head.as_bytes());
            out.push(b'\n');
        }
        out.extend_from_slice(&shell[m.head_end..m.body]);
        if let Some(screen) = m
            .loading_screen
            .as_ref()
            .filter(|s| rendered.is_none() && !s.is_empty())
        {
            out.extend_from_slice(b"\n  ");
            out.extend_from_slice(screen.as_bytes());
        }
        match m.outlet {
            Some(at) => {
                out.extend_from_slice(&shell[m.body..at]);
                out.extend_from_slice(rendered.map_or(m.fallback.as_str(), |(html, _)| html).as_bytes());
                out.extend_from_slice(&shell[at + OUTLET.len()..]);
            }
            None => out.extend_from_slice(&shell[m.body..]),
        }
        out
    }

    /// The `CHANNELS_PORT` global: the manifest's port, else
    /// `channels_port_env` (CHANNELS_PORT) as a number, else 6001.
    pub fn channels_port_global(&self, channels_port_env: Option<&str>) -> (&'static str, String) {
        let port = match &self.manifest.channels_port {
            Some(port) if !port.is_null() => serialize_for_script(port),
            _ => js_number(channels_port_env).unwrap_or_else(|| "6001".into()),
        };
        ("CHANNELS_PORT", port)
    }
}

fn shell_name(manifest: &[u8]) -> Result<String, String> {
    #[derive(Deserialize)]
    struct Shell {
        shell: Option<String>,
    }
    let shell: Shell = serde_json::from_slice(manifest).map_err(|e| format!("{FRONTEND_DIR}/manifest.json: {e}"))?;
    let name = shell.shell.unwrap_or_else(|| "index.html".into());
    if name.contains('/') || name.contains('\\') || name.starts_with('.') {
        return Err(format!("{FRONTEND_DIR}/manifest.json: bad shell name {name:?}"));
    }
    Ok(name)
}

// `Number(value) || 6001` as Node writes it: None for a missing value,
// zero or something that isn't a number.
fn js_number(value: Option<&str>) -> Option<String> {
    let trimmed = value?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let n: f64 = trimmed.parse().ok()?;
    if !n.is_finite() || n == 0.0 {
        return None;
    }
    Some(if n.fract() == 0.0 && n.abs() < 1e21 {
        format!("{}", n as i64)
    } else {
        format!("{n}")
    })
}

/// The `frontend.protected` match (session.js `isProtectedPath`).
pub fn is_protected(patterns: &[String], pathname: &str) -> bool {
    if patterns.is_empty() {
        return false;
    }
    let path = if pathname.len() > 1 {
        pathname.trim_end_matches('/')
    } else {
        pathname
    };
    patterns.iter().any(|pattern| {
        if !pattern.starts_with('/') {
            return false;
        }
        if let Some(base) = pattern.strip_suffix("/**") {
            let base = if base.is_empty() { "/" } else { base };
            return base == "/" || path == base || path.starts_with(&format!("{base}/"));
        }
        if let Some(base) = pattern.strip_suffix("/*") {
            return match path.strip_prefix(&format!("{base}/")) {
                Some(rest) => !rest.is_empty() && !rest.contains('/'),
                None => false,
            };
        }
        let pattern = match pattern.trim_end_matches('/') {
            "" => "/",
            p => p,
        };
        segments_match(pattern, path)
    })
}

// "/posts/:id/edit" against "/posts/7/edit": a ":name" segment matches any
// one non-empty segment, the rest must be equal (session.js).
fn segments_match(pattern: &str, path: &str) -> bool {
    if !pattern.contains("/:") {
        return path == pattern;
    }
    let want: Vec<&str> = pattern.split('/').collect();
    let have: Vec<&str> = path.split('/').collect();
    want.len() == have.len()
        && want.iter().zip(&have).all(|(w, h)| {
            if w.len() > 1 && w.starts_with(':') {
                !h.is_empty()
            } else {
                w == h
            }
        })
}

/// JSON safe inside `<script>`: `<`, `>`, `&`, U+2028 and U+2029 as
/// `\uXXXX` (session.js `serializeForScript`).
pub fn serialize_for_script(value: &Value) -> String {
    let json = serde_json::to_string(value).unwrap_or_else(|_| "null".into());
    let mut out = String::with_capacity(json.len() + 16);
    for c in json.chars() {
        match c {
            '<' => out.push_str("\\u003c"),
            '>' => out.push_str("\\u003e"),
            '&' => out.push_str("\\u0026"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            c => out.push(c),
        }
    }
    out
}

/// JavaScript's `encodeURIComponent` (on a string that is already valid
/// UTF-8).
pub fn encode_uri_component(text: &str) -> String {
    let mut out = String::with_capacity(text.len() * 3);
    for b in text.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SHELL: &str = "<!DOCTYPE html>\n<html>\n<head lang=\"x\">\n  <title>Café</title>\n</head>\n<body class=\"a\">\n  <div id=\"root\"><!--ssr-outlet--></div>\n</body>\n</html>\n";

    fn manifest(extra: Value) -> Vec<u8> {
        let head = SHELL.find("<head lang=\"x\">").unwrap() + "<head lang=\"x\">".len();
        let head_end = SHELL.find("</head>").unwrap();
        let body = SHELL.find("<body class=\"a\">").unwrap() + "<body class=\"a\">".len();
        let outlet = SHELL.find(OUTLET).unwrap();
        let mut m = json!({
            "version": 1, "driver": "react", "shell": "index.html",
            "head": head, "headEnd": head_end, "body": body, "outlet": outlet,
            "fallback": "", "ssr": false, "protected": ["/dashboard/**"], "login": "/login",
            "errors": true, "channelsPort": null, "loadingScreen": "<div id=\"ls\"></div>", "extraHead": "<link rel=\"manifest\">"
        });
        for (k, v) in extra.as_object().unwrap() {
            m[k] = v.clone();
        }
        serde_json::to_vec(&m).unwrap()
    }

    #[test]
    fn builds_the_document_at_the_offsets() {
        let f = Frontend::new(&manifest(json!({})), SHELL.as_bytes().to_vec()).unwrap();
        let html = String::from_utf8(f.document("", &[("A", "1".into()), ("B", "{\"b\":2}".into())])).unwrap();
        assert_eq!(
            html,
            format!(
                "<!DOCTYPE html>\n<html>\n<head lang=\"x\"><script type=\"application/json\" id=\"tylix-globals\">{{\"A\":1,\"B\":{{\"b\":2}}}}</script><script>{GLOBALS_SCRIPT}</script>\n  <title>Café</title>\n<link rel=\"manifest\">\n</head>\n<body class=\"a\">\n  <div id=\"ls\"></div>\n  <div id=\"root\"></div>\n</body>\n</html>\n"
            )
        );
        let angular = Frontend::new(
            &manifest(json!({ "fallback": "<app-root></app-root>", "loadingScreen": null, "extraHead": "" })),
            SHELL.as_bytes().to_vec(),
        )
        .unwrap();
        let html = String::from_utf8(angular.document("", &[])).unwrap();
        assert!(html.contains("<div id=\"root\"><app-root></app-root></div>"));
        assert!(html.contains("<head lang=\"x\">\n  <title>"));
    }

    #[test]
    fn a_rendered_document_has_the_markup_and_head_and_no_loading_screen() {
        let f = Frontend::new(&manifest(json!({})), SHELL.as_bytes().to_vec()).unwrap();
        let html = String::from_utf8(f.rendered_document(
            "<link>",
            &[("SSR", "true".into())],
            "<p>hi</p>",
            "<style>x</style>",
        ))
        .unwrap();
        assert_eq!(
            html,
            format!(
                "<!DOCTYPE html>\n<html>\n<head lang=\"x\"><script type=\"application/json\" id=\"tylix-globals\">{{\"SSR\":true}}</script><script>{GLOBALS_SCRIPT}</script>\n  <title>Café</title>\n<link><style>x</style><link rel=\"manifest\">\n</head>\n<body class=\"a\">\n  <div id=\"root\"><p>hi</p></div>\n</body>\n</html>\n"
            )
        );
    }

    #[test]
    fn refuses_a_manifest_that_does_not_fit() {
        assert!(
            Frontend::new(&manifest(json!({ "version": 2 })), SHELL.as_bytes().to_vec())
                .unwrap_err()
                .contains("version 2")
        );
        assert!(Frontend::new(&manifest(json!({ "outlet": 3 })), SHELL.as_bytes().to_vec()).is_err());
        assert!(Frontend::new(&manifest(json!({})), b"<html>".to_vec()).is_err());
    }

    #[test]
    fn protected_patterns() {
        let p = |patterns: &[&str], path: &str| {
            is_protected(&patterns.iter().map(|s| s.to_string()).collect::<Vec<_>>(), path)
        };
        assert!(p(&["/dashboard/**"], "/dashboard"));
        assert!(p(&["/dashboard/**"], "/dashboard/"));
        assert!(p(&["/dashboard/**"], "/dashboard/a/b"));
        assert!(!p(&["/dashboard/**"], "/dashboards"));
        assert!(p(&["/**"], "/anything"));
        assert!(p(&["/x/*"], "/x/a"));
        assert!(!p(&["/x/*"], "/x"));
        assert!(!p(&["/x/*"], "/x/a/b"));
        assert!(p(&["/x"], "/x/"));
        assert!(!p(&["/x"], "/x/a"));
        assert!(!p(&["x"], "/x"));
        assert!(!p(&[], "/x"));
        // Page paths: a ":name" segment is any one segment.
        assert!(p(&["/posts/:id/edit"], "/posts/7/edit"));
        assert!(p(&["/posts/:id/edit"], "/posts/7/edit/"));
        assert!(!p(&["/posts/:id/edit"], "/posts//edit"));
        assert!(!p(&["/posts/:id/edit"], "/posts/7/8/edit"));
        assert!(!p(&["/posts/:id"], "/posts"));
    }

    #[test]
    fn pages_and_redirects_from_the_manifest() {
        let with = manifest(json!({
            "pages": [{ "id": "index", "path": "/" }, { "id": "posts.$id", "path": "/posts/:id" }],
            "strictNotFound": true,
            "redirects": [{ "from": "/old/:id", "to": "/posts/:id", "status": 301 }, { "from": "/feed", "to": "/posts" }]
        }));
        let f = Frontend::new(&with, SHELL.as_bytes().to_vec()).unwrap();
        assert!(!f.not_found("/"));
        assert!(!f.not_found("/posts/7"));
        assert!(!f.not_found("/posts/%E0%A4%A"));
        assert!(f.not_found("/posts"));
        assert_eq!(f.redirect_for("/old/7", "?a=1"), Some((301, "/posts/7?a=1".into())));
        assert_eq!(f.redirect_for("/feed", ""), Some((302, "/posts".into())));
        assert_eq!(f.redirect_for("/posts", ""), None);
        // A manifest from before pages: no table, nothing is a 404.
        let without = Frontend::new(&manifest(json!({})), SHELL.as_bytes().to_vec()).unwrap();
        assert!(!without.not_found("/anything"));
        assert_eq!(without.redirect_for("/feed", ""), None);
    }

    #[test]
    fn script_values_and_urls_are_escaped_like_node() {
        assert_eq!(
            serialize_for_script(&json!({ "user": { "name": "</script>&\u{2028}\u{2029}é" } })),
            "{\"user\":{\"name\":\"\\u003c/script\\u003e\\u0026\\u2028\\u2029é\"}}"
        );
        assert_eq!(
            encode_uri_component("/dashboard/s/?tab=a&b=c%20d é"),
            "%2Fdashboard%2Fs%2F%3Ftab%3Da%26b%3Dc%2520d%20%C3%A9"
        );
        assert_eq!(encode_uri_component("-_.!~*'()"), "-_.!~*'()");
    }

    #[test]
    fn channels_port_follows_node() {
        let f = Frontend::new(&manifest(json!({})), SHELL.as_bytes().to_vec()).unwrap();
        let port = |env: Option<&str>| f.channels_port_global(env).1;
        assert_eq!(f.channels_port_global(None), ("CHANNELS_PORT", "6001".to_string()));
        assert_eq!(port(Some(" 7003 ")), "7003");
        assert_eq!(port(Some("abc")), "6001");
        assert_eq!(port(Some("0")), "6001");
        let fixed = Frontend::new(&manifest(json!({ "channelsPort": 7100 })), SHELL.as_bytes().to_vec()).unwrap();
        assert_eq!(fixed.channels_port_global(Some("7003")).1, "7100");
    }
}
