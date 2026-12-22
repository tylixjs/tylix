//! The Tylix router's matcher for Rust (contract/router/README.md): the
//! same answers as `@tylix/router/match` and Go's `go.tylix.dev/router`,
//! pinned by `contract/router/vectors.json`. Standard library only.
//!
//! ```
//! use tylix_router::{Router, Match};
//!
//! let router = Router::new(["/posts/new", "/posts/:id"]).unwrap();
//! match router.find("/posts/a%20b") {
//!     Some(Match::Found { index, params }) => {
//!         assert_eq!(index, 1);
//!         assert_eq!(params, vec![("id".to_string(), "a b".to_string())]);
//!     }
//!     _ => unreachable!(),
//! }
//! ```
//!
//! The rules, in short: a path is split on `/` and its segments compared
//! raw (still percent-encoded) and case-sensitively; `:name` takes any
//! non-empty segment; of the routes that fit, the earliest wins; params are
//! decoded after matching, and a bad escape is [`Match::BadEscape`] (a 400),
//! never a later route.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;

mod locales;
mod rules;
mod text;

pub use locales::{LocaleMode, LocalePrefix, Localized, match_localized};
pub use rules::{Applied, RateLimit, RouteRule, RouteRules, ServerCache, rule_path_matches};

pub use text::{decode_uri_component, encode_uri_component, parse_query, stringify_query};

// ---- the tree ----

// The tree's static children. Only the app's own patterns are ever
// inserted, so a request path can't crowd a bucket: a fast fixed hash
// (Fx, as rustc uses) is safe here and much cheaper than SipHash on short
// segments.
#[derive(Debug, Default, Clone, Copy)]
struct FxHasher(u64);

impl std::hash::Hasher for FxHasher {
    fn write(&mut self, bytes: &[u8]) {
        const K: u64 = 0x51_7c_c1_b7_27_22_0a_95;
        let (chunks, rest) = bytes.as_chunks::<8>();
        for c in chunks {
            let word = u64::from_le_bytes(*c);
            self.0 = (self.0.rotate_left(5) ^ word).wrapping_mul(K);
        }
        for &b in rest {
            self.0 = (self.0.rotate_left(5) ^ b as u64).wrapping_mul(K);
        }
    }

    fn write_u8(&mut self, b: u8) {
        self.write(&[b]);
    }

    fn finish(&self) -> u64 {
        self.0
    }
}

type FxBuild = std::hash::BuildHasherDefault<FxHasher>;

#[derive(Debug, Clone, Default)]
struct Node {
    statics: HashMap<String, Node, FxBuild>,
    param: Option<Box<Node>>,
    /// (order, value): the route of this shape with the lowest order.
    entry: Option<(usize, usize)>,
}

impl Node {
    fn add(&mut self, pattern: &str, value: usize, order: usize) {
        let mut node = self;
        for segment in pattern.split('/') {
            node = if segment.starts_with(':') {
                node.param.get_or_insert_with(Box::default)
            } else {
                node.statics.entry(segment.to_string()).or_default()
            };
        }
        if node.entry.is_none_or(|(o, _)| order < o) {
            node.entry = Some((order, value));
        }
    }

    /// The lowest-order entry that fits, and its params' raw segments.
    fn find<'p>(&self, segments: &[&'p str], captured: &mut Vec<&'p str>) -> Option<((usize, usize), Vec<&'p str>)> {
        let Some((first, rest)) = segments.split_first() else {
            return self.entry.map(|e| (e, captured.clone()));
        };
        let mut best = self.statics.get(*first).and_then(|next| next.find(rest, captured));
        if let Some(param) = &self.param
            && !first.is_empty()
        {
            captured.push(first);
            let via = param.find(rest, captured);
            captured.pop();
            if let Some(via) = via
                && best.as_ref().is_none_or(|b| via.0.0 < b.0.0)
            {
                best = Some(via);
            }
        }
        best
    }

    /// The earliest entry that matches every path `segments` (a pattern)
    /// matches.
    fn covering(&self, segments: &[&str]) -> Option<(usize, usize)> {
        let Some((first, rest)) = segments.split_first() else {
            return self.entry;
        };
        let is_param = first.starts_with(':');
        let mut best = if is_param {
            None
        } else {
            self.statics.get(*first).and_then(|n| n.covering(rest))
        };
        if let Some(param) = &self.param
            && (is_param || !first.is_empty())
            && let Some(via) = param.covering(rest)
            && best.is_none_or(|b| via.0 < b.0)
        {
            best = Some(via);
        }
        best
    }
}

/// The names of a pattern's params, in order: `/a/:x/b/:y` gives `x`, `y`.
pub fn param_names(pattern: &str) -> Vec<&str> {
    pattern.split('/').filter_map(|s| s.strip_prefix(':')).collect()
}

// ---- the matcher ----

/// What [`Router::find`] answers for a path that fits a route.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Match {
    /// The route at `index`, with its params percent-decoded, in pattern order.
    Found {
        index: usize,
        params: Vec<(String, String)>,
    },
    /// The route at `index` fits, but a param has a bad `%` escape: servers answer 400.
    BadEscape { index: usize },
}

impl Match {
    pub fn index(&self) -> usize {
        match self {
            Match::Found { index, .. } | Match::BadEscape { index } => *index,
        }
    }
}

/// A route table: patterns in order, the earliest that fits wins.
#[derive(Debug, Clone, Default)]
pub struct Router {
    root: Node,
    patterns: Vec<String>,
    names: Vec<Vec<String>>,
    ids: HashMap<String, usize>,
    // Paths without params that the tree answers with that route: a
    // lookup found here skips the tree.
    exact: HashMap<String, usize>,
}

/// A table [`validate_routes`] finds errors in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouterError {
    pub problems: Vec<Problem>,
}

impl fmt::Display for RouterError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Invalid route table:")?;
        for p in &self.problems {
            write!(f, "\n  routes[{}] {}", p.index, p.message)?;
        }
        Ok(())
    }
}

impl std::error::Error for RouterError {}

/// A route for [`Router::with_routes`] and [`validate_routes`]: its path
/// (`None` when it has none, which is an error) and an optional ID.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RouteDef {
    pub path: Option<String>,
    pub id: Option<String>,
}

impl RouteDef {
    pub fn new(path: impl Into<String>) -> Self {
        RouteDef {
            path: Some(path.into()),
            id: None,
        }
    }

    pub fn with_id(path: impl Into<String>, id: impl Into<String>) -> Self {
        RouteDef {
            path: Some(path.into()),
            id: Some(id.into()),
        }
    }
}

impl Router {
    /// A table of patterns. Errs when [`validate_routes`] finds an error;
    /// unreachable routes are allowed.
    pub fn new<I, S>(patterns: I) -> Result<Router, RouterError>
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        Router::with_routes(patterns.into_iter().map(RouteDef::new).collect())
    }

    /// A table of routes with IDs, for [`Router::href`].
    pub fn with_routes(routes: Vec<RouteDef>) -> Result<Router, RouterError> {
        let errors: Vec<Problem> = validate_routes(&routes)
            .into_iter()
            .filter(|p| p.severity == Severity::Error)
            .collect();
        if !errors.is_empty() {
            return Err(RouterError { problems: errors });
        }
        let mut router = Router::default();
        for (index, route) in routes.into_iter().enumerate() {
            let path = route.path.unwrap_or_default();
            router.root.add(&path, index, index);
            router
                .names
                .push(param_names(&path).into_iter().map(String::from).collect());
            if let Some(id) = route.id {
                router.ids.entry(id).or_insert(index);
            }
            router.patterns.push(path);
        }
        for index in 0..router.patterns.len() {
            let path = &router.patterns[index];
            if !router.names[index].is_empty() || router.exact.contains_key(path) {
                continue;
            }
            let segments: Vec<&str> = path.split('/').collect();
            if let Some(((_, found), _)) = router.root.find(&segments, &mut Vec::new())
                && found == index
            {
                router.exact.insert(path.clone(), index);
            }
        }
        Ok(router)
    }

    /// The number of routes.
    pub fn len(&self) -> usize {
        self.patterns.len()
    }

    pub fn is_empty(&self) -> bool {
        self.patterns.is_empty()
    }

    /// The pattern of the route at `index`.
    pub fn pattern(&self, index: usize) -> Option<&str> {
        self.patterns.get(index).map(String::as_str)
    }

    /// The route at `index` and its params' raw (still encoded) segments.
    pub fn find_raw<'p>(&self, path: &'p str) -> Option<(usize, Vec<&'p str>)> {
        if let Some(&index) = self.exact.get(path) {
            return Some((index, Vec::new()));
        }
        let segments: Vec<&str> = path.split('/').collect();
        self.root
            .find(&segments, &mut Vec::new())
            .map(|((_, index), values)| (index, values))
    }

    /// The earliest route that fits `path` (no query string), or `None`.
    pub fn find(&self, path: &str) -> Option<Match> {
        let (index, values) = self.find_raw(path)?;
        let mut params = Vec::with_capacity(values.len());
        for (name, value) in self.names[index].iter().zip(values) {
            match decode_uri_component(value) {
                Some(decoded) => params.push((name.clone(), decoded)),
                None => return Some(Match::BadEscape { index }),
            }
        }
        Some(Match::Found { index, params })
    }

    /// A route ID's path with `params` filled in (see [`build_path`]).
    pub fn href(&self, id: &str, params: &[(&str, &str)]) -> Result<String, BuildError> {
        let index = *self.ids.get(id).ok_or_else(|| BuildError {
            pattern: id.to_string(),
            missing: vec![],
        })?;
        build_path(&self.patterns[index], params, None)
    }
}

// ---- building paths ----

/// A param [`build_path`] needs and wasn't given (or was given empty).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuildError {
    pub pattern: String,
    pub missing: Vec<String>,
}

impl fmt::Display for BuildError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.missing.is_empty() {
            return write!(f, "no route \"{}\"", self.pattern);
        }
        let names: Vec<String> = self.missing.iter().map(|m| format!("\"{m}\"")).collect();
        write!(f, "{} needs {}", self.pattern, names.join(", "))
    }
}

impl std::error::Error for BuildError {}

/// The query part of [`build_path`]: a ready string (with or without its
/// `?`), or pairs (a key given several times is repeated, in order).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Search<'a> {
    Text(&'a str),
    Pairs(Vec<(&'a str, &'a str)>),
}

/// `/posts/:id` with `id` = `a b` gives `/posts/a%20b`: each param
/// percent-encoded as `encodeURIComponent` does. A missing or empty param
/// is an error.
pub fn build_path(pattern: &str, params: &[(&str, &str)], search: Option<Search<'_>>) -> Result<String, BuildError> {
    let mut missing = Vec::new();
    let path: Vec<String> = pattern
        .split('/')
        .map(|segment| match segment.strip_prefix(':') {
            None => segment.to_string(),
            Some(name) => match params.iter().find(|(k, _)| *k == name) {
                Some((_, value)) if !value.is_empty() => encode_uri_component(value),
                _ => {
                    missing.push(name.to_string());
                    String::new()
                }
            },
        })
        .collect();
    if !missing.is_empty() {
        return Err(BuildError {
            pattern: pattern.to_string(),
            missing,
        });
    }
    let path = path.join("/");
    Ok(match search {
        None | Some(Search::Text("")) => path,
        Some(Search::Text(text)) => match text.strip_prefix('?') {
            Some(_) => path + text,
            None => format!("{path}?{text}"),
        },
        Some(Search::Pairs(pairs)) => path + &stringify_query(&pairs),
    })
}

// ---- locations ----

/// A request target or URL, split: `search` keeps its `?` and `hash` its
/// `#` (empty when absent); `query` is `search` parsed ([`parse_query`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Location {
    pub pathname: String,
    pub search: String,
    pub hash: String,
    pub query: Vec<(String, Vec<String>)>,
}

/// Never fails: `""` is `/`, a scheme and host are dropped.
pub fn parse_location(target: &str) -> Location {
    let mut rest = target;
    if let Some(after) = strip_scheme_and_host(rest) {
        rest = after;
    }
    let mut hash = "";
    if let Some(at) = rest.find('#') {
        hash = &rest[at..];
        rest = &rest[..at];
    }
    let mut search = "";
    if let Some(at) = rest.find('?') {
        search = &rest[at..];
        rest = &rest[..at];
    }
    let search = if search == "?" { "" } else { search };
    let hash = if hash == "#" { "" } else { hash };
    Location {
        pathname: if rest.is_empty() {
            "/".to_string()
        } else {
            rest.to_string()
        },
        search: search.to_string(),
        hash: hash.to_string(),
        query: parse_query(search),
    }
}

// /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*/
fn strip_scheme_and_host(s: &str) -> Option<&str> {
    let bytes = s.as_bytes();
    if !bytes.first()?.is_ascii_alphabetic() {
        return None;
    }
    let mut i = 1;
    while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'+' | b'.' | b'-')) {
        i += 1;
    }
    let rest = s[i..].strip_prefix("://")?;
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    Some(&rest[end..])
}

// ---- folder pages ----

const PAGE_EXTENSIONS: [&str; 7] = [".tyx", ".tsx", ".jsx", ".ts", ".js", ".vue", ".svelte"];

enum PageSegment {
    Param(String),
    Text { text: String, index: bool },
}

/// A route group folder: `_` and at least one more character.
fn is_group_folder(segment: &str) -> bool {
    segment.len() > 1 && segment.starts_with('_')
}

fn page_segments(file: &str) -> Vec<PageSegment> {
    let file = PAGE_EXTENSIONS
        .iter()
        .find_map(|ext| file.strip_suffix(ext))
        .unwrap_or(file);
    let all: Vec<&str> = file.split(['/', '\\']).filter(|s| !s.is_empty()).collect();
    // A `_name` folder is a route group: no segment in the path or the ID.
    let file_at = all.len().saturating_sub(1);
    let parts: Vec<&str> = all
        .into_iter()
        .enumerate()
        .filter(|&(i, segment)| i == file_at || !is_group_folder(segment))
        .map(|(_, segment)| segment)
        .collect();
    let last = parts.len().saturating_sub(1);
    parts
        .iter()
        .enumerate()
        .map(
            |(i, segment)| match segment.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
                Some(name) if !name.is_empty() => PageSegment::Param(name.to_string()),
                _ => PageSegment::Text {
                    text: segment.to_lowercase(),
                    index: i == last && *segment == "Index",
                },
            },
        )
        .collect()
}

/// A page file (relative to the pages folder, either slash) to its route:
/// `posts/[id].tyx` is `/posts/:id`, `posts/Index.tyx` is `/posts`.
pub fn page_route(file: &str) -> String {
    let parts: Vec<String> = page_segments(file)
        .into_iter()
        .filter_map(|s| match s {
            PageSegment::Param(name) => Some(format!(":{name}")),
            PageSegment::Text { index: true, .. } => None,
            PageSegment::Text { text, .. } => Some(text),
        })
        .collect();
    format!("/{}", parts.join("/"))
}

/// A page file to its route ID: `posts/[id]/Edit.tyx` is `posts.$id.edit`.
pub fn page_route_id(file: &str) -> String {
    page_segments(file)
        .into_iter()
        .map(|s| match s {
            PageSegment::Param(name) => format!("${name}"),
            PageSegment::Text { text, .. } => text,
        })
        .collect::<Vec<_>>()
        .join(".")
}

/// Folder pages in discovery order to match order: fewer params first,
/// discovery order within the same number. Returns the new order as indexes.
pub fn rank_pages<S: AsRef<str>>(paths: &[S]) -> Vec<usize> {
    let mut order: Vec<usize> = (0..paths.len()).collect();
    order.sort_by_key(|&i| param_names(paths[i].as_ref()).len());
    order
}

// ---- validation ----

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Severity {
    Error,
    Warning,
}

/// A problem in a route table: `code` is one of `path-type`,
/// `path-absolute`, `empty-param`, `duplicate-param`, `duplicate-id`
/// (errors) or `unreachable` (a warning). `other` is the earlier route a
/// `duplicate-id` or `unreachable` refers to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Problem {
    pub index: usize,
    pub code: &'static str,
    pub severity: Severity,
    pub message: String,
    pub other: Option<usize>,
}

pub fn validate_routes(routes: &[RouteDef]) -> Vec<Problem> {
    let mut problems = Vec::new();
    let mut ids: HashMap<&str, usize> = HashMap::new();
    let mut earlier = Node::default();
    for (index, route) in routes.iter().enumerate() {
        let mut add = |code, severity, message: String, other| {
            problems.push(Problem {
                index,
                code,
                severity,
                message,
                other,
            })
        };
        let Some(path) = route.path.as_deref() else {
            add("path-type", Severity::Error, "has no path".into(), None);
            continue;
        };
        if !path.starts_with('/') {
            add(
                "path-absolute",
                Severity::Error,
                format!("path \"{path}\" must start with \"/\""),
                None,
            );
        }
        let names = param_names(path);
        if names.iter().any(|n| n.is_empty()) {
            add(
                "empty-param",
                Severity::Error,
                format!("path \"{path}\" has a \":\" without a name"),
                None,
            );
        }
        let mut seen = HashSet::new();
        for name in &names {
            if !name.is_empty() && !seen.insert(*name) {
                add(
                    "duplicate-param",
                    Severity::Error,
                    format!("path \"{path}\" uses the param \"{name}\" twice"),
                    None,
                );
            }
        }
        if let Some(id) = route.id.as_deref() {
            match ids.get(id) {
                Some(&first) => add(
                    "duplicate-id",
                    Severity::Error,
                    format!("id \"{id}\" is also routes[{first}]"),
                    Some(first),
                ),
                None => {
                    ids.insert(id, index);
                }
            }
        }
        let segments: Vec<&str> = path.split('/').collect();
        if let Some((_, cover)) = earlier.covering(&segments) {
            let other = routes[cover].path.as_deref().unwrap_or_default();
            add(
                "unreachable",
                Severity::Warning,
                format!(
                    "path \"{path}\" can never match: routes[{cover}] (\"{other}\") comes first and matches every path it does"
                ),
                Some(cover),
            );
        }
        earlier.add(path, index, index);
    }
    problems
}

// ---- redirects ----

/// A redirect (contract/router/README.md, "Redirects"): `to` is a
/// same-origin path pattern whose params come from `from`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Redirect {
    pub from: String,
    pub to: String,
    pub status: u16,
}

/// The status of a redirect that names none.
pub const DEFAULT_REDIRECT_STATUS: u16 = 302;

/// A redirect table: the earliest `from` that fits wins.
#[derive(Debug, Clone, Default)]
pub struct Redirects {
    root: Node,
    redirects: Vec<Redirect>,
    names: Vec<Vec<String>>,
}

impl Redirects {
    /// Leaves out a redirect that could point off-site or uses a param its
    /// `from` lacks (the CLI refuses those before a server sees them).
    pub fn new(redirects: Vec<Redirect>) -> Redirects {
        let mut table = Redirects::default();
        for r in redirects {
            let have: HashSet<&str> = param_names(&r.from).into_iter().collect();
            let same_origin = r.to.starts_with('/') && !r.to.starts_with("//") && !r.to.contains(['\\', '?', '#']);
            if !r.from.starts_with('/') || !same_origin || !param_names(&r.to).iter().all(|n| have.contains(n)) {
                continue;
            }
            let index = table.redirects.len();
            table.root.add(&r.from, index, index);
            table
                .names
                .push(param_names(&r.from).into_iter().map(String::from).collect());
            table.redirects.push(r);
        }
        table
    }

    pub fn is_empty(&self) -> bool {
        self.redirects.is_empty()
    }

    /// The redirect for a request path and its query string (with or
    /// without its `?`): its status and the Location to send.
    pub fn find(&self, path: &str, search: &str) -> Option<(u16, String)> {
        let segments: Vec<&str> = path.split('/').collect();
        let ((_, index), values) = self.root.find(&segments, &mut Vec::new())?;
        let redirect = &self.redirects[index];
        let raw: BTreeMap<&str, &str> = self.names[index].iter().map(String::as_str).zip(values).collect();
        let location: Vec<String> = redirect
            .to
            .split('/')
            .map(|s| match s.strip_prefix(':') {
                Some(name) => text::encode_outside(raw.get(name).copied().unwrap_or_default(), false),
                None => s.to_string(),
            })
            .collect();
        let mut location = location.join("/");
        if !search.is_empty() && search != "?" {
            let search = if search.starts_with('?') {
                search.to_string()
            } else {
                format!("?{search}")
            };
            location.push_str(&text::encode_outside(&search, true));
        }
        Some((redirect.status, location))
    }
}
