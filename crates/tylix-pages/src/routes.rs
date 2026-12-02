use serde_json::Value;

use crate::manifest::{NotFoundEntry, PageEntry};
use crate::props::Props;
use crate::uri::decode_uri_component;

/// A request path that matched a page route.
#[derive(Debug, Clone, PartialEq)]
pub struct PageMatch {
    pub route: String,
    pub file: String,
    /// The route params, percent-decoded, in route order.
    pub props: Props,
}

/// A route matched but one of its params has a bad `%` escape: `400`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RouteError;

#[derive(Debug, Clone)]
enum Segment {
    Static(String),
    Param(String),
}

#[derive(Debug, Clone)]
pub(crate) struct CompiledRoute {
    entry: PageEntry,
    segments: Vec<Segment>,
}

pub(crate) fn compile_routes(pages: &[PageEntry]) -> Vec<CompiledRoute> {
    pages
        .iter()
        .map(|entry| CompiledRoute {
            entry: entry.clone(),
            segments: entry
                .route
                .split('/')
                .map(|s| match s.strip_prefix(':') {
                    Some(name) => Segment::Param(name.to_string()),
                    None => Segment::Static(s.to_string()),
                })
                .collect(),
        })
        .collect()
}

/// The first page route that matches `path` (query string already
/// removed). Segments are compared raw (still percent-encoded) and
/// case-sensitively; a `:param` takes any non-empty segment.
pub(crate) fn match_page(routes: &[CompiledRoute], path: &str) -> Result<Option<PageMatch>, RouteError> {
    let parts: Vec<&str> = path.split('/').collect();
    for route in routes {
        if route.segments.len() != parts.len() {
            continue;
        }
        let fits = route.segments.iter().zip(&parts).all(|(seg, part)| match seg {
            Segment::Static(s) => s == part,
            Segment::Param(_) => !part.is_empty(),
        });
        if !fits {
            continue;
        }
        let mut props = Props::new();
        for (seg, part) in route.segments.iter().zip(&parts) {
            if let Segment::Param(name) = seg {
                let value = decode_uri_component(part).map_err(|_| RouteError)?;
                props.insert(name.clone(), Value::String(value));
            }
        }
        return Ok(Some(PageMatch {
            route: route.entry.route.clone(),
            file: route.entry.file.clone(),
            props,
        }));
    }
    Ok(None)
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
