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

/// `CSP_TRUSTED_TYPES=true`: added to the strict policy. The browser then
/// refuses plain strings as markup and script URLs; only values from these
/// policies pass (`tylix` is the page runtime's).
pub const TRUSTED_TYPES: &str = "require-trusted-types-for 'script'; trusted-types tylix default dompurify vue svelte-trusted-html angular angular#bundler goog#html";

/// Logged once when the pages predate the strict policy.
pub const NOT_READY_WARNING: &str = "The pages were built by Tylix 3.1 or earlier, so the strict Content-Security-Policy (CSP_STRICT=enforce) is only reported, not enforced. Run `tylix build` again to enforce it.";

/// The `CSP_STRICT` a server uses: `enforce` only when the pages it serves
/// were built for the strict policy (`ready`); for older pages, whose
/// inline page script it would block, `report`.
pub fn effective_strict(strict: CspStrict, ready: bool) -> CspStrict {
    if strict == CspStrict::Enforce && !ready {
        CspStrict::Report
    } else {
        strict
    }
}

/// The CSP headers for every response. `hashes` are the inline scripts of
/// the app's pages (the page bundle's `manifest.csp.scriptHashes`, a hosted
/// frontend's `scriptHashes`); `ready` is false when the pages predate
/// them ([`effective_strict`]).
///
/// `CSP_STRICT`: `enforce` (the default) enforces the strict policy in
/// place of the policy, `report` sends it as
/// Content-Security-Policy-Report-Only next to the enforced one, `off`
/// sends only the policy. A custom `CSP_POLICY` is sent as it is. With
/// `CSP_MODE=report-only` the strict policy is the reported one.
pub fn csp_headers(config: &ServerConfig, hashes: &[String], ready: bool) -> Vec<(&'static str, String)> {
    let strict_setting = effective_strict(config.csp_strict, ready);
    let mode = config.csp_mode;
    if mode == CspMode::Off {
        return Vec::new();
    }
    let custom = config.csp != DEFAULT_CSP;
    if custom || strict_setting == CspStrict::Off {
        let name = if mode == CspMode::Enforce {
            "content-security-policy"
        } else {
            "content-security-policy-report-only"
        };
        return vec![(name, config.csp.clone())];
    }
    let mut all = built_in_script_hashes();
    all.extend(hashes.iter().cloned());
    let mut strict = strict_csp(&config.csp, &all);
    if config.csp_trusted_types {
        strict = format!("{strict}; {TRUSTED_TYPES}");
    }
    match (mode, strict_setting) {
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
    fn enforce_is_the_default_unless_the_pages_predate_it() {
        use crate::config::CspMode;
        use std::collections::HashMap;
        use tylix_core::Env;
        let env = Env::from_map(HashMap::from([
            ("NODE_ENV".into(), "production".into()),
            ("CSP_MODE".into(), "enforce".into()),
        ]));
        let config = ServerConfig::from_env(&env);
        assert_eq!(config.csp_mode, CspMode::Enforce);
        let ready = csp_headers(&config, &[], true);
        assert_eq!(ready.len(), 1);
        assert_eq!(ready[0].0, "content-security-policy");
        assert!(!ready[0].1.contains("'unsafe-inline' https://challenges"));
        let old = csp_headers(&config, &[], false);
        assert_eq!(old.len(), 2);
        assert_eq!(old[0], ("content-security-policy", DEFAULT_CSP.to_string()));
        assert_eq!(old[1].0, "content-security-policy-report-only");
        assert_eq!(effective_strict(CspStrict::Off, false), CspStrict::Off);
    }

    #[test]
    fn built_in_hashes_cover_the_status_and_maintenance_scripts() {
        let hashes = built_in_script_hashes();
        assert_eq!(hashes.len(), 2);
        assert!(hashes.iter().all(|h| h.starts_with("'sha256-") && h.ends_with("='")));
    }
}
