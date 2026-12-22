//! Route rules (contract/router/README.md, "Route rules"): `Cache-Control`,
//! rate limits and body limits declared per route in `router.rules` and
//! read by servers from `.tylix/routes.json`.

/// At most `max` requests per client in any `window_ms`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateLimit {
    pub max: u64,
    pub window_ms: u64,
}

/// How long a server keeps a rendered page (`cache: { server, stale }`):
/// `ttl_ms`, then `stale_ms` longer while the next one is rendered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ServerCache {
    pub ttl_ms: u64,
    pub stale_ms: u64,
}

/// One rule as `.tylix/routes.json` has it: one path, upper-case methods
/// (`None`: every method), and `index`, the rule's place in the config.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RouteRule {
    pub path: String,
    pub methods: Option<Vec<String>>,
    pub cache: Option<String>,
    pub server_cache: Option<ServerCache>,
    pub rate_limit: Option<RateLimit>,
    pub body_limit: Option<u64>,
    pub index: usize,
}

/// What the rules give a request: each setting from the first rule that
/// covers it and sets it. `rate_limit` carries the rule's index, the key
/// requests are counted under (with the client's address).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Applied<'a> {
    pub cache: Option<&'a str>,
    pub server_cache: Option<ServerCache>,
    pub rate_limit: Option<(RateLimit, usize)>,
    pub body_limit: Option<u64>,
}

impl Applied<'_> {
    pub fn is_empty(&self) -> bool {
        self.cache.is_none() && self.server_cache.is_none() && self.rate_limit.is_none() && self.body_limit.is_none()
    }
}

/// The rules, in order.
#[derive(Debug, Clone, Default)]
pub struct RouteRules {
    rules: Vec<RouteRule>,
}

fn trim_slashes(path: &str) -> &str {
    if path.len() <= 1 {
        return path;
    }
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() { "/" } else { trimmed }
}

/// Whether a coverage pattern (`/x`, `/x/:id`, `/x/*`, `/x/**`) takes a
/// raw path without its query string; trailing slashes are ignored.
pub fn rule_path_matches(pattern: &str, raw_path: &str) -> bool {
    let path = trim_slashes(raw_path);
    let pattern = trim_slashes(pattern);
    if let Some(base) = pattern.strip_suffix("/**") {
        return base.is_empty()
            || path == base
            || (path.starts_with(base) && path.as_bytes().get(base.len()) == Some(&b'/'));
    }
    let want: Vec<&str> = pattern.split('/').collect();
    let have: Vec<&str> = path.split('/').collect();
    want.len() == have.len()
        && want.iter().zip(&have).all(|(w, h)| {
            if *w == "*" || (w.len() > 1 && w.starts_with(':')) {
                !h.is_empty()
            } else {
                w == h
            }
        })
}

impl RouteRules {
    /// Leaves out a rule whose path doesn't start with `/`.
    pub fn new(rules: Vec<RouteRule>) -> RouteRules {
        RouteRules {
            rules: rules.into_iter().filter(|r| r.path.starts_with('/')).collect(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }

    pub fn rules(&self) -> &[RouteRule] {
        &self.rules
    }

    /// The settings for a request; `target` may carry a query string.
    pub fn find(&self, method: &str, target: &str) -> Applied<'_> {
        let mut out = Applied::default();
        if self.rules.is_empty() {
            return out;
        }
        let path = &target[..target.find(['?', '#']).unwrap_or(target.len())];
        let method = method.to_ascii_uppercase();
        for rule in &self.rules {
            if let Some(methods) = &rule.methods
                && !methods.contains(&method)
            {
                continue;
            }
            if !rule_path_matches(&rule.path, path) {
                continue;
            }
            if out.cache.is_none() {
                out.cache = rule.cache.as_deref();
            }
            if out.server_cache.is_none() {
                out.server_cache = rule.server_cache;
            }
            if out.rate_limit.is_none() {
                out.rate_limit = rule.rate_limit.map(|r| (r, rule.index));
            }
            if out.body_limit.is_none() {
                out.body_limit = rule.body_limit;
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_rule_per_setting() {
        let rules = RouteRules::new(vec![
            RouteRule {
                path: "/api/admin/**".into(),
                rate_limit: Some(RateLimit {
                    max: 10,
                    window_ms: 60_000,
                }),
                index: 0,
                ..Default::default()
            },
            RouteRule {
                path: "/api/**".into(),
                cache: Some("no-store".into()),
                body_limit: Some(10),
                rate_limit: Some(RateLimit {
                    max: 100,
                    window_ms: 60_000,
                }),
                index: 1,
                ..Default::default()
            },
        ]);
        let got = rules.find("get", "/api/admin/x/?q=1");
        assert_eq!(got.rate_limit.unwrap().1, 0);
        assert_eq!(got.cache, Some("no-store"));
        assert_eq!(got.body_limit, Some(10));
        assert!(rules.find("GET", "/apis").is_empty());
    }
}
