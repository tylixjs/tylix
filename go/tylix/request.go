package tylix

import (
	"crypto/rand"
	"fmt"
	"net"
	"net/http"
	"strings"

	"go.tylix.dev/trace"
)

// RequestInfo is what the server knows about a request before any handler
// runs.
type RequestInfo struct {
	// ID is X-Request-Id: the client's when it looks like an id, else a
	// new UUID. It is on the response and on every log line.
	ID     string
	Method string
	// Path is the raw path (still percent-encoded), without the query.
	Path string
	// URL is the path and query as sent.
	URL string
	// IP is the client's address (the last X-Forwarded-For hop with
	// TRUST_PROXY).
	IP string
	// Secure is HTTPS, directly or (with TRUST_PROXY) per
	// X-Forwarded-Proto.
	Secure bool
	// WantsHTML is a browser navigation that should get a page, not JSON.
	WantsHTML bool
	// route is the pattern of the app route that answers, for metrics.
	route string
	// span is the request in its trace; nil when tracing is off.
	span *trace.Span
}

func newUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

func isRequestID(v string) bool {
	if v == "" || len(v) > 128 {
		return false
	}
	for i := 0; i < len(v); i++ {
		c := v[i]
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '.' || c == '_' || c == ':' || c == '-') {
			return false
		}
	}
	return true
}

// lastHop is the last comma-separated value of a forwarding header.
func lastHop(v string) string {
	parts := strings.Split(v, ",")
	for i := len(parts) - 1; i >= 0; i-- {
		if p := strings.TrimSpace(parts[i]); p != "" {
			return p
		}
	}
	return ""
}

// wantsHTML: a browser opening a page. Sec-Fetch-Mode: navigate (also a
// page load a service worker passes on, which Chrome sends with
// Sec-Fetch-Dest: empty), Sec-Fetch-Dest: document, or without those an
// Accept with text/html outside /api/. GET only. Same rule as Server.js in
// @tylix/core.
func wantsHTML(method, path string, h http.Header) bool {
	if method != http.MethodGet {
		return false
	}
	if h.Get("Sec-Fetch-Mode") == "navigate" {
		return true
	}
	if dest := h.Get("Sec-Fetch-Dest"); dest != "" {
		return dest == "document"
	}
	return !strings.HasPrefix(path, "/api/") && strings.Contains(h.Get("Accept"), "text/html")
}

func requestInfo(r *http.Request, target string, trustProxy bool) RequestInfo {
	id := r.Header.Get("X-Request-Id")
	if !isRequestID(id) {
		id = newUUID()
	}
	ip := ""
	if trustProxy {
		ip = lastHop(r.Header.Get("X-Forwarded-For"))
	}
	if ip == "" {
		if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
			ip = host
		} else if r.RemoteAddr != "" {
			ip = r.RemoteAddr
		} else {
			ip = "unknown"
		}
	}
	secure := r.TLS != nil || trustProxy && strings.EqualFold(lastHop(r.Header.Get("X-Forwarded-Proto")), "https")
	path, _, _ := strings.Cut(target, "?")
	return RequestInfo{
		ID: id, Method: r.Method, Path: path, URL: target, IP: ip, Secure: secure,
		WantsHTML: wantsHTML(r.Method, path, r.Header),
	}
}

// requestHost is the host the request was sent to (X-Forwarded-Host with
// TRUST_PROXY), lowercased.
func requestHost(r *http.Request, trustProxy bool) string {
	raw := ""
	if trustProxy {
		if f := r.Header.Get("X-Forwarded-Host"); f != "" {
			raw = f[strings.LastIndexByte(f, ',')+1:]
		}
	}
	if raw == "" {
		raw = r.Host
	}
	return strings.ToLower(strings.TrimSpace(raw))
}
