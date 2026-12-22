use std::collections::HashSet;

use tylix_core::Env;

/// The default Content-Security-Policy, as in `@tylix/core`'s `http/csp.js`.
/// 'unsafe-inline' in script-src is only for pages built by 3.1 or earlier
/// (an inline page script); the strict policy ([`crate::csp`]) drops it.
pub const DEFAULT_CSP: &str = "default-src 'self'; script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self' ws: wss:; frame-src https://challenges.cloudflare.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'";

/// `CSP_MODE`: off, report-only or enforce.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CspMode {
    Off,
    ReportOnly,
    Enforce,
}

/// `CSP_STRICT`: how the policy without 'unsafe-inline' scripts is sent:
/// enforce (default), report or off. See [`crate::csp::csp_headers`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CspStrict {
    Report,
    Enforce,
    Off,
}

/// When to write an access log line.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AccessLog {
    Off,
    /// Only `/api/` requests (the development default).
    Api,
    All,
}

/// The server settings, from the same environment variables the Node
/// server reads (`.env` included).
#[derive(Debug, Clone)]
pub struct ServerConfig {
    /// `NODE_ENV=production`.
    pub production: bool,
    /// `APP_DEBUG=true`: error details in responses.
    pub debug: bool,
    /// `TRUST_PROXY=true`: believe X-Forwarded-* headers.
    pub trust_proxy: bool,
    /// `MAX_BODY_BYTES` (default 1 MB).
    pub max_body_bytes: usize,
    /// `TRUSTED_ORIGINS` and `APP_URL`: origins allowed to send browser
    /// write requests from another site.
    pub trusted_origins: HashSet<String>,
    pub csp_mode: CspMode,
    /// `CSP_POLICY`, else [`DEFAULT_CSP`].
    pub csp: String,
    pub csp_strict: CspStrict,
    /// Compress JSON responses of at least this many bytes (0: never).
    pub compress_min_bytes: usize,
    pub access_log: AccessLog,
    /// `SLOW_REQUEST_MS` (default 1000, 0 turns it off).
    pub slow_request_ms: u64,
    /// `PORT` (default 3000).
    pub port: u16,
    /// `AUTO_PORT`: take the next free port (default: outside production).
    pub auto_port: bool,
    /// `PORT_ATTEMPTS` (default 10).
    pub port_attempts: u16,
    /// `METRICS=true`: serve `/metrics`.
    pub metrics: bool,
    /// `METRICS_TOKEN`: the bearer token `/metrics` wants from clients
    /// that aren't on this machine (without it, loopback only).
    pub metrics_token: Option<String>,
}

/// `scheme://host[:port]` of a URL, lowercased, or `None`.
pub(crate) fn origin_of(value: &str) -> Option<String> {
    let (scheme, rest) = value.split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    if scheme.is_empty() || !scheme.chars().all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c)) {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let host = authority.rsplit('@').next().unwrap_or_default().to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }
    // The URL standard drops the scheme's default port.
    let host = match (scheme.as_str(), host.rsplit_once(':')) {
        ("http", Some((h, "80"))) | ("https", Some((h, "443"))) => h.to_string(),
        _ => host,
    };
    Some(format!("{scheme}://{host}"))
}

impl ServerConfig {
    pub fn from_env(env: &Env) -> Self {
        let production = env.get("NODE_ENV").as_deref() == Some("production");
        let number = |key: &str| {
            env.get(key)
                .and_then(|v| v.trim().parse::<u64>().ok())
                .filter(|&n| n > 0)
        };
        let mut trusted_origins: HashSet<String> = env
            .get("TRUSTED_ORIGINS")
            .unwrap_or_default()
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .filter_map(origin_of)
            .collect();
        if let Some(url) = env.get_non_empty("APP_URL").and_then(|u| origin_of(&u)) {
            trusted_origins.insert(url);
        }
        let csp_mode = match env
            .get_non_empty("CSP_MODE")
            .unwrap_or_else(|| if production { "report-only".into() } else { "off".into() })
            .to_ascii_lowercase()
            .as_str()
        {
            "enforce" => CspMode::Enforce,
            "report-only" => CspMode::ReportOnly,
            _ => CspMode::Off,
        };
        let csp_strict = match env
            .get_non_empty("CSP_STRICT")
            .map(|s| s.to_ascii_lowercase())
            .as_deref()
        {
            Some("report") => CspStrict::Report,
            Some("off") => CspStrict::Off,
            _ => CspStrict::Enforce,
        };
        let access_log = match env.get_non_empty("ACCESS_LOG").as_deref() {
            Some("false") => AccessLog::Off,
            Some("api") => AccessLog::Api,
            Some("true") => AccessLog::All,
            _ if production => AccessLog::All,
            _ => AccessLog::Api,
        };
        Self {
            production,
            debug: env.is_true("APP_DEBUG"),
            trust_proxy: env.is_true("TRUST_PROXY"),
            max_body_bytes: number("MAX_BODY_BYTES").map_or(1024 * 1024, |n| n as usize),
            trusted_origins,
            csp_mode,
            csp: env
                .get_non_empty("CSP_POLICY")
                .unwrap_or_else(|| DEFAULT_CSP.to_string()),
            csp_strict,
            compress_min_bytes: 1024,
            access_log,
            slow_request_ms: env
                .get("SLOW_REQUEST_MS")
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(1000),
            port: env.get("PORT").and_then(|p| p.trim().parse().ok()).unwrap_or(3000),
            auto_port: match env.get("AUTO_PORT").as_deref() {
                Some(v) => v == "true",
                None => !production,
            },
            port_attempts: number("PORT_ATTEMPTS").map_or(10, |n| n.min(1000) as u16),
            metrics: env.is_true("METRICS"),
            metrics_token: env.get_non_empty("METRICS_TOKEN"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn origins_are_normalised() {
        assert_eq!(
            origin_of("https://App.Example.com/x?y").as_deref(),
            Some("https://app.example.com")
        );
        assert_eq!(origin_of("http://localhost:80").as_deref(), Some("http://localhost"));
        assert_eq!(
            origin_of("http://localhost:3000").as_deref(),
            Some("http://localhost:3000")
        );
        assert_eq!(origin_of("not a url"), None);
    }

    #[test]
    fn defaults_follow_node() {
        let env = Env::from_map(HashMap::from([("NODE_ENV".into(), "production".into())]));
        let c = ServerConfig::from_env(&env);
        assert_eq!(c.csp_mode, CspMode::ReportOnly);
        assert_eq!(c.csp_strict, CspStrict::Enforce);
        assert!(!c.auto_port);
        assert_eq!(c.max_body_bytes, 1024 * 1024);
        let dev = ServerConfig::from_env(&Env::from_map(HashMap::new()));
        assert_eq!(dev.csp_mode, CspMode::Off);
        assert!(dev.auto_port);
        assert_eq!(dev.access_log, AccessLog::Api);
    }
}
