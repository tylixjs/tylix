//! `router.rules` on the Rust server (contract/router/README.md, "Route
//! rules"): read from `.tylix/config.json` (embedded in a release pack),
//! matched by `tylix-router`, with an in-process sliding-window count per
//! rule and client address.

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::Value;
use tylix_router::{RateLimit, RouteRule, RouteRules, ServerCache};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileRule {
    path: String,
    #[serde(default)]
    methods: Option<Vec<String>>,
    #[serde(default)]
    cache: Option<String>,
    #[serde(default)]
    server_cache: Option<FileServerCache>,
    #[serde(default)]
    rate_limit: Option<FileRate>,
    #[serde(default)]
    body_limit: Option<u64>,
    #[serde(default)]
    index: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileServerCache {
    ttl_ms: u64,
    #[serde(default)]
    stale_ms: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileRate {
    max: u64,
    window_ms: u64,
}

/// `config.router.rules` of `.tylix/config.json` (`Env::config
/// ("router.rules")`): the rules `tylix build` normalized. None: no rules.
pub fn rules_from_config(list: Option<&Value>) -> Result<RouteRules, String> {
    let Some(list) = list else {
        return Ok(RouteRules::default());
    };
    let rules: Vec<FileRule> = serde_json::from_value(list.clone())
        .map_err(|e| format!(".tylix/config.json router.rules: {e}. Run `tylix build` again."))?;
    Ok(RouteRules::new(
        rules
            .into_iter()
            .map(|r| RouteRule {
                path: r.path,
                methods: r
                    .methods
                    .map(|m| m.into_iter().map(|x| x.to_ascii_uppercase()).collect()),
                cache: r.cache,
                server_cache: r.server_cache.filter(|c| c.ttl_ms > 0).map(|c| ServerCache {
                    ttl_ms: c.ttl_ms,
                    stale_ms: c.stale_ms,
                }),
                rate_limit: r
                    .rate_limit
                    .filter(|r| r.max > 0 && r.window_ms > 0)
                    .map(|r| RateLimit {
                        max: r.max,
                        window_ms: r.window_ms,
                    }),
                body_limit: r.body_limit,
                index: r.index,
            })
            .collect(),
    ))
}

/// One client's hits on one rule: the rule's window and the hits in it.
type RuleHits = (Duration, VecDeque<Instant>);

/// Requests per rule and client, in this process.
#[derive(Default)]
pub(crate) struct RuleCounts {
    // (rule, client) -> the rule's window and the client's recent hits.
    hits: Mutex<HashMap<(usize, String), RuleHits>>,
    last_sweep: Mutex<Option<Instant>>,
}

impl RuleCounts {
    /// `Ok(())` when the request may go on, else `Err(seconds)` to send in
    /// `Retry-After` (at least 1).
    pub(crate) fn check(&self, rule: usize, limit: RateLimit, client: &str) -> Result<(), u64> {
        let now = Instant::now();
        let window = Duration::from_millis(limit.window_ms);
        let mut hits = self.hits.lock().unwrap_or_else(|e| e.into_inner());
        // Drop clients that have gone quiet, so the map can't grow without
        // bound: each entry by its own rule's window, so a short-window rule
        // can't wipe a long one's counts.
        {
            let mut last = self.last_sweep.lock().unwrap_or_else(|e| e.into_inner());
            if last.is_none_or(|t| now.duration_since(t) > window) {
                hits.retain(|_, (w, times)| times.back().is_some_and(|t| now.duration_since(*t) < *w));
                *last = Some(now);
            }
        }
        let (_, times) = hits
            .entry((rule, client.to_string()))
            .or_insert_with(|| (window, VecDeque::new()));
        while times.front().is_some_and(|t| now.duration_since(*t) >= window) {
            times.pop_front();
        }
        if times.len() as u64 >= limit.max {
            let oldest = *times.front().expect("max is at least 1");
            let wait = (oldest + window).saturating_duration_since(now);
            return Err(wait.as_millis().div_ceil(1000).max(1) as u64);
        }
        times.push_back(now);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_short_window_rule_keeps_a_long_ones_counts() {
        let counts = RuleCounts::default();
        let long = RateLimit {
            max: 1,
            window_ms: 3_600_000,
        };
        let short = RateLimit { max: 100, window_ms: 1 };
        assert!(counts.check(0, long, "a").is_ok());
        std::thread::sleep(Duration::from_millis(5));
        // Sweeps with the 1 ms window.
        assert!(counts.check(1, short, "b").is_ok());
        assert!(counts.check(0, long, "a").is_err());
    }

    #[test]
    fn counts_per_rule_and_client() {
        let counts = RuleCounts::default();
        let limit = RateLimit {
            max: 2,
            window_ms: 60_000,
        };
        assert!(counts.check(0, limit, "a").is_ok());
        assert!(counts.check(0, limit, "a").is_ok());
        assert_eq!(counts.check(0, limit, "a"), Err(60));
        assert!(counts.check(0, limit, "b").is_ok());
        assert!(counts.check(1, limit, "a").is_ok());
    }

    #[test]
    fn reads_the_config() {
        let list = serde_json::json!([
            { "path": "/x", "methods": ["POST"], "bodyLimit": 10, "rateLimit": { "max": 1, "windowMs": 1000 }, "index": 0 }
        ]);
        let rules = rules_from_config(Some(&list)).unwrap();
        assert_eq!(rules.find("POST", "/x/").body_limit, Some(10));
        assert!(rules_from_config(None).unwrap().is_empty());
        assert!(rules_from_config(Some(&serde_json::json!(3))).is_err());
    }
}
