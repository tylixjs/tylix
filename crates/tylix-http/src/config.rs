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
    /// `BODY_TIMEOUT_MS` (default 60000): how long a request's body may take
    /// to arrive; slower ones get a 408.
    pub body_timeout_ms: u64,
    /// `MAX_HEADER_BYTES` (default 16 KB): request line and headers
    /// together; bigger gets a 431.
    pub max_header_bytes: usize,
    /// `MAX_IN_FLIGHT` (default 0, no limit): requests answered at the same
    /// time; more get a 503 with Retry-After.
    pub max_in_flight: usize,
    /// `KEEP_ALIVE_TIMEOUT_MS` (default 65000): how long an idle connection
    /// stays open. Above the 60 s of common load balancers.
    pub keep_alive_timeout_ms: u64,
    /// `SHUTDOWN_DELAY_MS` (default 0): after SIGTERM, how long to keep
    /// accepting connections while `/ready` answers 503.
    pub shutdown_delay_ms: u64,
    /// `SHUTDOWN_TIMEOUT_MS` (default 10000): after that, how long open
    /// requests may take to finish.
    pub shutdown_timeout_ms: u64,
    /// `TRUSTED_ORIGINS` and `APP_URL`: origins allowed to send browser
    /// write requests from another site.
    pub trusted_origins: HashSet<String>,
    pub csp_mode: CspMode,
    /// `CSP_POLICY`, else [`DEFAULT_CSP`].
    pub csp: String,
    pub csp_strict: CspStrict,
    /// `CSP_TRUSTED_TYPES`: Trusted Types in the strict policy.
    pub csp_trusted_types: bool,
    /// `Strict-Transport-Security`, sent over HTTPS only
    /// (`HSTS_INCLUDE_SUBDOMAINS`, `HSTS_PRELOAD`).
    pub hsts: String,
    /// `CROSS_ORIGIN_RESOURCE_POLICY` (default same-origin): which sites may
    /// load the app's responses as images, scripts or media. `None` (`off`)
    /// sends no header.
    pub resource_policy: Option<&'static str>,
    /// Compress JSON responses of at least this many bytes (0: never).
    pub compress_min_bytes: usize,
    pub access_log: AccessLog,
    /// `SLOW_REQUEST_MS` (default 1000, 0 turns it off).
    pub slow_request_ms: u64,
    /// `SLOW_QUERY_MS`: database statements slower than this are logged as
    /// warnings (default 200, 0 turns it off).
    pub slow_query_ms: u64,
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

/// The preload list takes only sites that include their subdomains, so
/// `preload` implies that.
fn hsts_header(include_subdomains: bool, preload: bool) -> String {
    format!(
        "max-age=31536000{}{}",
        if include_subdomains || preload {
            "; includeSubDomains"
        } else {
            ""
        },
        if preload { "; preload" } else { "" }
    )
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
            body_timeout_ms: number("BODY_TIMEOUT_MS").unwrap_or(60_000),
            max_header_bytes: number("MAX_HEADER_BYTES").map_or(16 * 1024, |n| n as usize),
            max_in_flight: number("MAX_IN_FLIGHT").map_or(0, |n| n as usize),
            keep_alive_timeout_ms: number("KEEP_ALIVE_TIMEOUT_MS").unwrap_or(65_000),
            shutdown_delay_ms: number("SHUTDOWN_DELAY_MS").unwrap_or(0),
            shutdown_timeout_ms: number("SHUTDOWN_TIMEOUT_MS").unwrap_or(10_000),
            trusted_origins,
            csp_mode,
            csp: env
                .get_non_empty("CSP_POLICY")
                .unwrap_or_else(|| DEFAULT_CSP.to_string()),
            csp_strict,
            csp_trusted_types: env.is_true("CSP_TRUSTED_TYPES"),
            hsts: hsts_header(env.is_true("HSTS_INCLUDE_SUBDOMAINS"), env.is_true("HSTS_PRELOAD")),
            resource_policy: match env
                .get_non_empty("CROSS_ORIGIN_RESOURCE_POLICY")
                .map(|s| s.to_ascii_lowercase())
                .as_deref()
            {
                Some("same-site") => Some("same-site"),
                Some("cross-origin") => Some("cross-origin"),
                Some("off") => None,
                _ => Some("same-origin"),
            },
            compress_min_bytes: 1024,
            access_log,
            slow_request_ms: env
                .get("SLOW_REQUEST_MS")
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(1000),
            slow_query_ms: env
                .get("SLOW_QUERY_MS")
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(200),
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
        assert_eq!(dev.hsts, "max-age=31536000");
        assert_eq!(dev.resource_policy, Some("same-origin"));
        assert_eq!(hsts_header(true, false), "max-age=31536000; includeSubDomains");
        assert_eq!(hsts_header(false, true), "max-age=31536000; includeSubDomains; preload");
        assert!(dev.auto_port);
        assert_eq!(dev.access_log, AccessLog::Api);
    }
}
