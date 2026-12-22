use serde_json::Value;

use tylix_router::{Match, RouteDef, Router, Severity, validate_routes};

use crate::manifest::{NotFoundEntry, PageEntry, Prerendered};
use crate::props::Props;
use crate::uri::decode_uri_component;

/// A request path that matched a page route.
#[derive(Debug, Clone, PartialEq)]
pub struct PageMatch {
    pub route: String,
    pub file: String,
    /// The route params, percent-decoded, in route order.
    pub props: Props,
    /// The page's `permissions` block: checked on client navigation when
    /// the app has roles and permissions ([`crate::guard`]).
    pub permissions: Vec<String>,
    /// The page as `tylix build` rendered it (contract/pages/README.md,
    /// "Prerendered pages"); empty when it is rendered per request.
    pub prerendered: Vec<Prerendered>,
}

/// A route matched but one of its params has a bad `%` escape: `400`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RouteError;

/// The page routes, matched by `tylix-router` (contract/router): the
/// earliest route that fits wins, segments compared raw and
/// case-sensitively, a `:param` takes any non-empty segment.
#[derive(Debug, Clone)]
pub(crate) struct CompiledRoutes {
    router: Router,
    /// The manifest entry of each route in the router.
    entries: Vec<PageEntry>,
}

pub(crate) fn compile_routes(pages: &[PageEntry]) -> CompiledRoutes {
    // A route the contract calls an error (a bundle `tylix build` didn't
    // write) is left out rather than refusing the whole bundle.
    let problems = validate_routes(&pages.iter().map(|p| RouteDef::new(p.route.clone())).collect::<Vec<_>>());
    let entries: Vec<PageEntry> = pages
        .iter()
        .enumerate()
        .filter(|(i, _)| !problems.iter().any(|p| p.index == *i && p.severity == Severity::Error))
        .map(|(_, p)| p.clone())
        .collect();
    let router = Router::new(entries.iter().map(|e| e.route.clone())).unwrap_or_default();
    CompiledRoutes { router, entries }
}

/// The first page route that matches `path` (query string already
/// removed), with its params percent-decoded; `Err` for a bad escape.
pub(crate) fn match_page(routes: &CompiledRoutes, path: &str) -> Result<Option<PageMatch>, RouteError> {
    match routes.router.find(path) {
        None => Ok(None),
        Some(Match::BadEscape { .. }) => Err(RouteError),
        Some(Match::Found { index, params }) => {
            let entry = &routes.entries[index];
            let mut props = Props::new();
            for (name, value) in params {
                props.insert(name, Value::String(value));
            }
            Ok(Some(PageMatch {
                route: entry.route.clone(),
                file: entry.file.clone(),
                props,
                permissions: entry.permissions.clone(),
                prerendered: entry.prerendered.clone(),
            }))
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct CompiledNotFound {
    segments: Vec<String>,
    file: String,
}

pub(crate) fn compile_not_found(entries: &[NotFoundEntry]) -> Vec<CompiledNotFound> {
    entries
        .iter()
        .map(|e| CompiledNotFound {
            segments: e
                .prefix
                .split('/')
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect(),
            file: e.file.clone(),
        })
        .collect()
}

/// The closest `_not-found` page for a path (pickNotFound in
/// packages/cli/src/server/pageSources.js): decoded, lowercased, the entry
/// with the most matching prefix segments; the earlier one on a tie.
pub(crate) fn pick_not_found<'a>(entries: &'a [CompiledNotFound], path: &str) -> Option<&'a str> {
    let decoded = decode_uri_component(path).ok()?;
    let parts: Vec<String> = decoded.split('/').filter(|s| !s.is_empty()).map(js_lowercase).collect();
    let mut best: Option<&CompiledNotFound> = None;
    for entry in entries {
        if entry.segments.len() > parts.len() {
            continue;
        }
        let fits = entry
            .segments
            .iter()
            .zip(&parts)
            .all(|(seg, part)| seg.starts_with(':') || seg == part);
        if fits && best.is_none_or(|b| entry.segments.len() > b.segments.len()) {
            best = Some(entry);
        }
    }
    best.map(|b| b.file.as_str())
}

// String.prototype.toLowerCase(): Unicode default lowercasing, which is
// what str::to_lowercase does too (final sigma included).
fn js_lowercase(s: &str) -> String {
    s.to_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(route: &str, file: &str) -> PageEntry {
        let params = route
            .split('/')
            .filter_map(|s| s.strip_prefix(':'))
            .map(String::from)
            .collect();
        PageEntry {
            route: route.into(),
            file: file.into(),
            params,
            permissions: Vec::new(),
            prerendered: Vec::new(),
        }
    }

    #[test]
    fn first_match_wins_and_params_decode() {
        let routes = compile_routes(&[
            page("/posts/new", "posts/new.html"),
            page("/posts/:id", "posts/[id].html"),
            page("/", "Home.html"),
        ]);
        assert_eq!(
            match_page(&routes, "/posts/new").unwrap().unwrap().file,
            "posts/new.html"
        );
        let m = match_page(&routes, "/posts/a%20b").unwrap().unwrap();
        assert_eq!(m.props["id"], "a b");
        assert_eq!(match_page(&routes, "/").unwrap().unwrap().file, "Home.html");
        assert!(match_page(&routes, "/posts/").unwrap().is_none(), "empty param");
        assert!(match_page(&routes, "/Posts/1").unwrap().is_none(), "case-sensitive");
        assert!(match_page(&routes, "/posts/1/").unwrap().is_none(), "trailing slash");
        assert_eq!(match_page(&routes, "/posts/%E0%A4%A"), Err(RouteError));
    }

    #[test]
    fn closest_not_found_page() {
        let entries = compile_not_found(&[
            NotFoundEntry {
                prefix: "/".into(),
                file: "_not-found.html".into(),
            },
            NotFoundEntry {
                prefix: "/docs".into(),
                file: "docs/_not-found.html".into(),
            },
            NotFoundEntry {
                prefix: "/teams/:team".into(),
                file: "teams/[team]/_not-found.html".into(),
            },
        ]);
        assert_eq!(pick_not_found(&entries, "/nope"), Some("_not-found.html"));
        assert_eq!(pick_not_found(&entries, "/DOCS/x"), Some("docs/_not-found.html"));
        assert_eq!(
            pick_not_found(&entries, "/teams/a/b"),
            Some("teams/[team]/_not-found.html")
        );
        assert_eq!(pick_not_found(&entries, "/teams"), Some("_not-found.html"));
        assert_eq!(pick_not_found(&entries, "/%E0%A4%A"), None);
    }
}
