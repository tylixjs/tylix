//! The Content-Security-Policy headers (`CSP_MODE`, `CSP_POLICY`,
//! `CSP_STRICT`), as `@tylix/core`'s `http/csp.js` builds them: the same
//! header values byte for byte (contract/pages/README.md,
//! "Content-Security-Policy").

use base64::Engine;
use sha2::{Digest, Sha256};

use crate::config::{CspMode, CspStrict, DEFAULT_CSP, ServerConfig};
use crate::maintenance_text::LIVE_SCRIPT;
use crate::status_page_text::AFTER_TITLE;

/// A script-src source for one inline script: `'sha256-<base64>'`.
pub fn script_hash(code: &str) -> String {
    let digest = Sha256::digest(code.as_bytes());
    format!("'sha256-{}'", base64::engine::general_purpose::STANDARD.encode(digest))
}

/// The inline scripts of the server's own pages: the status page (its
/// theme script) and the maintenance page. Sorted.
pub fn built_in_script_hashes() -> Vec<String> {
    let theme = AFTER_TITLE
        .split_once("<script>")
        .and_then(|(_, rest)| rest.split_once("</script>"))
        .map_or("", |(code, _)| code);
    let mut hashes = vec![script_hash(theme), script_hash(LIVE_SCRIPT)];
    hashes.sort();
    hashes
}

/// `policy` without `'unsafe-inline'` in script-src: the hashes (sorted,
/// once each) go right after `'self'`. A policy without script-src gets
/// one, from default-src.
pub fn strict_csp(policy: &str, hashes: &[String]) -> String {
    let mut sorted: Vec<&str> = hashes.iter().map(String::as_str).collect();
    sorted.sort_unstable();
    sorted.dedup();
    let mut directives: Vec<String> = policy
        .split(';')
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .map(str::to_string)
        .collect();
    let name_is = |d: &str, name: &str| {
        let first = d.split_whitespace().next().unwrap_or("");
        first.eq_ignore_ascii_case(name)
    };
    let at = directives.iter().position(|d| name_is(d, "script-src"));
    let sources: Vec<String> = match at {
        Some(i) => directives[i]
            .split_whitespace()
            .skip(1)
            .filter(|s| !s.eq_ignore_ascii_case("'unsafe-inline'"))
            .map(str::to_string)
            .collect(),
        None => directives
            .iter()
            .find(|d| name_is(d, "default-src"))
            .map(|d| d.split_whitespace().skip(1).map(str::to_string).collect())
            .unwrap_or_else(|| vec!["'self'".to_string()]),
    };
    let mut value = vec!["script-src".to_string()];
    if sources.iter().any(|s| s == "'self'") {
        value.push("'self'".to_string());
    }
    value.extend(sorted.iter().map(|s| s.to_string()));
    value.extend(sources.into_iter().filter(|s| s != "'self'"));
    let value = value.join(" ");
    match at {
        Some(i) => directives[i] = value,
        None => directives.insert(1.min(directives.len()), value),
    }
    directives.join("; ")
}

/// The CSP headers for every response. `hashes` are the inline scripts of
/// the app's pages (the page bundle's `manifest.csp.scriptHashes`).
///
/// `CSP_STRICT`: `report` (the default) sends the strict policy as
/// Content-Security-Policy-Report-Only next to the enforced one,
/// `enforce` enforces it instead, `off` sends only the policy. A custom
/// `CSP_POLICY` is sent as it is. With `CSP_MODE=report-only` the strict
/// policy is the reported one.
pub fn csp_headers(config: &ServerConfig, hashes: &[String]) -> Vec<(&'static str, String)> {
    let mode = config.csp_mode;
    if mode == CspMode::Off {
        return Vec::new();
    }
    let custom = config.csp != DEFAULT_CSP;
    if custom || config.csp_strict == CspStrict::Off {
        let name = if mode == CspMode::Enforce {
            "content-security-policy"
        } else {
            "content-security-policy-report-only"
        };
        return vec![(name, config.csp.clone())];
    }
    let mut all = built_in_script_hashes();
    all.extend(hashes.iter().cloned());
    let strict = strict_csp(&config.csp, &all);
    match (mode, config.csp_strict) {
        (CspMode::ReportOnly, _) => vec![("content-security-policy-report-only", strict)],
        (_, CspStrict::Enforce) => vec![("content-security-policy", strict)],
        _ => vec![
            ("content-security-policy", config.csp.clone()),
            ("content-security-policy-report-only", strict),
        ],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strict_drops_unsafe_inline_and_adds_sorted_hashes_after_self() {
        let strict = strict_csp(
            DEFAULT_CSP,
            &["'sha256-b'".into(), "'sha256-a'".into(), "'sha256-b'".into()],
        );
        assert!(strict.contains("script-src 'self' 'sha256-a' 'sha256-b' https://challenges.cloudflare.com;"));
        assert!(strict.contains("style-src 'self' 'unsafe-inline'"));
        assert_eq!(
            strict_csp("default-src 'self' https://x", &[]),
            "default-src 'self' https://x; script-src 'self' https://x"
        );
    }

    #[test]
    fn built_in_hashes_cover_the_status_and_maintenance_scripts() {
        let hashes = built_in_script_hashes();
        assert_eq!(hashes.len(), 2);
        assert!(hashes.iter().all(|h| h.starts_with("'sha256-") && h.ends_with("='")));
    }
}
