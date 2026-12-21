package tylix

import (
	"strconv"
	"strings"

	"go.tylix.dev/env"
)

// DefaultCSP is the default Content-Security-Policy, as in @tylix/core's
// http/csp.js. 'unsafe-inline' in script-src is only for pages built before
// 3.1 (an inline page script); the strict policy (csp.go) drops it.
const DefaultCSP = "default-src 'self'; script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self' ws: wss:; frame-src https://challenges.cloudflare.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'"

// CSPMode is CSP_MODE: off, report-only or enforce.
type CSPMode int

const (
	CSPOff CSPMode = iota
	CSPReportOnly
	CSPEnforce
)

// AccessLog is when to write an access log line.
type AccessLog int

const (
	AccessLogOff AccessLog = iota
	// AccessLogAPI logs /api/ requests only (the development default).
	AccessLogAPI
	AccessLogAll
)

// ServerConfig is the server settings, from the same environment
// variables the Node server reads (.env included).
type ServerConfig struct {
	// Production is NODE_ENV=production.
	Production bool
	// Debug is APP_DEBUG=true: error details in responses.
	Debug bool
	// TrustProxy is TRUST_PROXY=true: believe X-Forwarded-* headers.
	TrustProxy bool
	// MaxBodyBytes is MAX_BODY_BYTES (default 1 MB).
	MaxBodyBytes int64
	// TrustedOrigins are TRUSTED_ORIGINS and APP_URL: origins allowed to
	// send browser write requests from another site.
	TrustedOrigins map[string]bool
	CSPMode        CSPMode
	// CSP is CSP_POLICY, else DefaultCSP.
	CSP string
	// CSPStrict is CSP_STRICT: report (default), enforce or off.
	CSPStrict CSPStrict
	// CompressMinBytes: JSON and HTML responses at least this long are
	// compressed, and streamed pages whatever their size (0: never).
	CompressMinBytes int
	AccessLog        AccessLog
	// SlowRequestMS is SLOW_REQUEST_MS (default 1000, 0 turns it off).
	SlowRequestMS int64
	// SlowQueryMs is SLOW_QUERY_MS: statements slower than this are
	// logged as "Slow query" (default 200, 0 turns it off).
	SlowQueryMs int64
	// Host is HOST (default: every interface).
	Host string
	// Port is PORT (default 3000).
	Port int
	// AutoPort is AUTO_PORT: take the next free port (default: outside
	// production).
	AutoPort bool
	// PortAttempts is PORT_ATTEMPTS (default 10).
	PortAttempts int
	// Metrics is METRICS=true: serve /metrics.
	Metrics bool
	// MetricsToken is METRICS_TOKEN: the bearer token /metrics wants from
	// clients that aren't on this machine (without it, loopback only).
	MetricsToken string
}

// originOf is scheme://host[:port] of a URL, lowercased.
func originOf(value string) (string, bool) {
	scheme, rest, ok := strings.Cut(value, "://")
	if !ok || scheme == "" {
		return "", false
	}
	scheme = strings.ToLower(scheme)
	for _, c := range scheme {
		if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || strings.ContainsRune("+-.", c)) {
			return "", false
		}
	}
	authority := rest
	if at := strings.IndexAny(rest, "/?#"); at >= 0 {
		authority = rest[:at]
	}
	host := strings.ToLower(authority[strings.LastIndexByte(authority, '@')+1:])
	if host == "" {
		return "", false
	}
	// The URL standard drops the scheme's default port.
	if h, port, ok := cutLast(host, ":"); ok && (scheme == "http" && port == "80" || scheme == "https" && port == "443") {
		host = h
	}
	return scheme + "://" + host, true
}

func cutLast(s, sep string) (before, after string, found bool) {
	if at := strings.LastIndex(s, sep); at >= 0 {
		return s[:at], s[at+len(sep):], true
	}
	return s, "", false
}

// ConfigFromEnv reads the server settings.
func ConfigFromEnv(e *env.Env) ServerConfig {
	production := e.Get("NODE_ENV") == "production"
	positive := func(key string) (int64, bool) {
		n, err := strconv.ParseInt(strings.TrimSpace(e.Get(key)), 10, 64)
		return n, err == nil && n > 0
	}
	c := ServerConfig{
		Production:       production,
		Debug:            e.IsTrue("APP_DEBUG"),
		TrustProxy:       e.IsTrue("TRUST_PROXY"),
		MaxBodyBytes:     1 << 20,
		TrustedOrigins:   map[string]bool{},
		CSP:              DefaultCSP,
		CompressMinBytes: 1024,
		SlowRequestMS:    1000,
		SlowQueryMs:      200,
		Host:             e.Get("HOST"),
		Port:             3000,
		AutoPort:         !production,
		PortAttempts:     10,
		Metrics:          e.IsTrue("METRICS"),
		MetricsToken:     e.Get("METRICS_TOKEN"),
	}
	if n, ok := positive("MAX_BODY_BYTES"); ok {
		c.MaxBodyBytes = n
	}
	for _, o := range strings.Split(e.Get("TRUSTED_ORIGINS"), ",") {
		if origin, ok := originOf(strings.TrimSpace(o)); ok {
			c.TrustedOrigins[origin] = true
		}
	}
	if origin, ok := originOf(e.Get("APP_URL")); ok {
		c.TrustedOrigins[origin] = true
	}
	mode := e.Get("CSP_MODE")
	if mode == "" {
		mode = "off"
		if production {
			mode = "report-only"
		}
	}
	switch strings.ToLower(mode) {
	case "enforce":
		c.CSPMode = CSPEnforce
	case "report-only":
		c.CSPMode = CSPReportOnly
	}
	if p := e.Get("CSP_POLICY"); p != "" {
		c.CSP = p
	}
	switch strings.ToLower(e.Get("CSP_STRICT")) {
	case "enforce":
		c.CSPStrict = CSPStrictEnforce
	case "off":
		c.CSPStrict = CSPStrictOff
	}
	switch e.Get("ACCESS_LOG") {
	case "false":
		c.AccessLog = AccessLogOff
	case "api":
		c.AccessLog = AccessLogAPI
	case "true":
		c.AccessLog = AccessLogAll
	default:
		c.AccessLog = AccessLogAPI
		if production {
			c.AccessLog = AccessLogAll
		}
	}
	if n, err := strconv.ParseInt(strings.TrimSpace(e.Get("SLOW_REQUEST_MS")), 10, 64); err == nil && n >= 0 {
		c.SlowRequestMS = n
	}
	if n, err := strconv.ParseInt(strings.TrimSpace(e.Get("SLOW_QUERY_MS")), 10, 64); err == nil && n >= 0 {
		c.SlowQueryMs = n
	}
	if n, err := strconv.Atoi(strings.TrimSpace(e.Get("PORT"))); err == nil && n >= 0 && n <= 65535 {
		c.Port = n
	}
	if v, ok := e.Lookup("AUTO_PORT"); ok {
		c.AutoPort = v == "true"
	}
	if n, ok := positive("PORT_ATTEMPTS"); ok {
		c.PortAttempts = int(min(n, 1000))
	}
	return c
}
