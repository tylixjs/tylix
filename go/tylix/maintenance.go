package tylix

import (
	"crypto/subtle"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"go.tylix.dev/auth"
	"go.tylix.dev/ordered"
)

// Maintenance mode, as @tylix/core's http/maintenance.js does it: while
// storage/framework/maintenance.json exists ("tylix off"), every request
// gets a 503 (a page for browsers, JSON otherwise), except /health,
// /ready and /metrics, client IPs on the allow list and visitors with the
// bypass cookie, which the page's password form sets. "tylix on" removes
// the file. The file is looked at once a second at most, and a file that
// can't be read as JSON still means "offline".

// MaintenanceFile is where the state lives, relative to the app folder.
const MaintenanceFile = "storage/framework/maintenance.json"

const (
	maintenancePath          = "/_maintenance"
	maintenanceCookie        = "tylix_maintenance"
	maintenanceCookieSeconds = 12 * 60 * 60
	maintenanceCheckEvery    = time.Second
	maintenanceMaxAttempts   = 10
	maintenanceAttemptWindow = 5 * time.Minute
	maintenanceMaxFormBytes  = 8 * 1024
	maintenanceDefault       = "We're making some improvements and will be back shortly."
)

var maintenanceExempt = map[string]bool{"/health": true, "/ready": true, "/metrics": true}

// MaintenanceState is the site's maintenance settings while it is
// offline.
type MaintenanceState struct {
	Message    string
	RetryAfter int64 // 0: none
	// Password is the password's hash (package auth's format).
	Password string
	// Token is the bypass cookie's value.
	Token string
	Allow []string
}

// ParseMaintenance reads the file's text the way parseState does.
func ParseMaintenance(text []byte) *MaintenanceState {
	s := &MaintenanceState{}
	data, err := ordered.DecodeObject(text)
	if err != nil {
		return s
	}
	str := func(key string) string { v, _ := data.String(key); return v }
	if m := str("message"); strings.TrimSpace(m) != "" {
		s.Message = m
	}
	retry, _ := data.Get("retryAfter")
	var n float64
	var ok bool
	switch v := retry.(type) {
	case json.Number:
		n, ok = ordered.Number(v)
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
		n, ok = f, err == nil
	}
	if ok && n == math.Trunc(n) && n > 0 && n < 9e15 {
		s.RetryAfter = int64(n)
	}
	s.Password = str("password")
	if t := str("token"); len(t) >= 32 && len(t) <= 128 && strings.Trim(t, "0123456789abcdef") == "" {
		s.Token = t
	}
	if list, ok := data.Get("allow"); ok {
		if items, ok := list.([]any); ok {
			for _, item := range items {
				if ip, ok := item.(string); ok && ip != "" {
					s.Allow = append(s.Allow, ip)
				}
			}
		}
	}
	return s
}

func (s *MaintenanceState) hasPassword() bool { return s.Password != "" && s.Token != "" }

type maintenance struct {
	file string

	mu      sync.Mutex
	checked time.Time
	seen    *fileKey
	state   *MaintenanceState

	attemptsMu sync.Mutex
	attempts   map[string]*attempt
}

type fileKey struct {
	mod  time.Time
	size int64
}

type attempt struct {
	count int
	reset time.Time
}

func newMaintenance(file string) *maintenance {
	return &maintenance{file: file, attempts: map[string]*attempt{}}
}

// current is the state, or nil while the site is online.
func (m *maintenance) current() *MaintenanceState {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.checked.IsZero() && time.Since(m.checked) < maintenanceCheckEvery {
		return m.state
	}
	m.checked = time.Now()
	info, err := os.Stat(m.file)
	if err != nil {
		m.seen, m.state = nil, nil
		return nil
	}
	key := fileKey{info.ModTime(), info.Size()}
	if m.seen == nil || *m.seen != key {
		m.seen = &key
		text, _ := os.ReadFile(m.file)
		m.state = ParseMaintenance(text)
	}
	return m.state
}

// holds is the state when this request is held back by it; nil lets it
// through (online, an exempt path, an allowed IP or the cookie).
func (m *maintenance) holds(info *RequestInfo, r *http.Request) *MaintenanceState {
	down := m.current()
	if down == nil || maintenanceExempt[info.Path] {
		return nil
	}
	for _, ip := range down.Allow {
		if plainIP(ip) == plainIP(info.IP) {
			return nil
		}
	}
	if down.Token != "" {
		if given, ok := cookie(r, maintenanceCookie); ok && subtle.ConstantTimeCompare([]byte(given), []byte(down.Token)) == 1 {
			return nil
		}
	}
	return down
}

func (m *maintenance) limited(ip string) bool {
	m.attemptsMu.Lock()
	defer m.attemptsMu.Unlock()
	now := time.Now()
	if len(m.attempts) > 10_000 {
		for k, a := range m.attempts {
			if !a.reset.After(now) {
				delete(m.attempts, k)
			}
		}
	}
	a, ok := m.attempts[ip]
	if !ok || !a.reset.After(now) {
		a = &attempt{reset: now.Add(maintenanceAttemptWindow)}
		m.attempts[ip] = a
	}
	a.count++
	return a.count > maintenanceMaxAttempts
}

// respond is the answer to a request holds held back.
func (m *maintenance) respond(down *MaintenanceState, info *RequestInfo, r *http.Request) *response {
	if info.Path == maintenancePath && r.Method == http.MethodPost && down.hasPassword() {
		return m.login(down, info, r)
	}
	if info.WantsHTML {
		page := RenderMaintenancePage(down.Message, down.hasPassword(), nextPath(info.URL), "")
		return maintenancePage(503, page, down.RetryAfter)
	}
	return maintenanceJSON(503, ordered.New("error", orDefault(down.Message), "maintenance", true), down.RetryAfter)
}

func orDefault(message string) string {
	if message == "" {
		return maintenanceDefault
	}
	return message
}

// login answers the page's password form (with the page or a redirect)
// or a JSON post (with JSON).
func (m *maintenance) login(down *MaintenanceState, info *RequestInfo, r *http.Request) *response {
	contentType, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";")
	jsonBody := strings.ToLower(strings.TrimSpace(contentType)) == "application/json"
	data, _ := io.ReadAll(io.LimitReader(r.Body, maintenanceMaxFormBytes+1))
	if len(data) > maintenanceMaxFormBytes {
		data = nil
	}
	raw := string(toWellFormed(data))
	var password, next string
	hasNext := false
	if jsonBody {
		if obj, err := ordered.DecodeObject([]byte(raw)); err == nil {
			password, _ = obj.String("password")
			next, hasNext = obj.String("next")
		}
	} else {
		form := parseForm(raw)
		password = form["password"]
		next, hasNext = form["next"]
	}
	if !hasNext {
		next = "/"
	}
	next = nextPath(next)
	answer := func(status int, message string) *response {
		if jsonBody {
			return maintenanceJSON(status, ordered.New("error", message, "maintenance", true), down.RetryAfter)
		}
		return maintenancePage(status, RenderMaintenancePage(down.Message, true, next, message), down.RetryAfter)
	}
	if m.limited(info.IP) {
		return answer(429, "Too many attempts. Try again in a few minutes.")
	}
	if !auth.VerifyPassword(password, down.Password) {
		return answer(401, "That password isn't right.")
	}
	cookie := maintenanceCookie + "=" + down.Token + "; Path=/; Max-Age=" + strconv.Itoa(maintenanceCookieSeconds) + "; HttpOnly; SameSite=Lax"
	if info.Secure {
		cookie += "; Secure"
	}
	var res *response
	if jsonBody {
		res = maintenanceJSON(200, ordered.New("ok", true), 0)
	} else {
		res = &response{status: 303, header: http.Header{}}
		res.header.Set("Location", next)
	}
	res.header.Set("Set-Cookie", cookie)
	res.header.Set("Cache-Control", "no-store")
	return res
}

func maintenancePage(status int, page string, retryAfter int64) *response {
	res := htmlResponse(status, "text/html; charset=utf-8", []byte(page))
	res.header.Set("Cache-Control", "no-store")
	if retryAfter > 0 {
		res.header.Set("Retry-After", strconv.FormatInt(retryAfter, 10))
	}
	return res
}

func maintenanceJSON(status int, body any, retryAfter int64) *response {
	res := jsonResponse(status, body)
	res.header.Set("Cache-Control", "no-store")
	if retryAfter > 0 {
		res.header.Set("Retry-After", strconv.FormatInt(retryAfter, 10))
	}
	return res
}

// nextPath is maintenanceNext: a plain same-site path, else "/".
func nextPath(v string) string {
	// Browsers leave tabs and line ends out of a URL: "/\t/x" is "//x" to them.
	v = strings.NewReplacer("\t", "", "\r", "", "\n", "").Replace(v)
	if strings.HasPrefix(v, "/") && !strings.HasPrefix(v, "//") && !strings.HasPrefix(v, `/\`) && !strings.HasPrefix(v, maintenancePath) {
		return v
	}
	return "/"
}

// plainIP is plainIp: "::ffff:203.0.113.7" is 203.0.113.7.
func plainIP(ip string) string {
	if len(ip) > 7 && strings.EqualFold(ip[:7], "::ffff:") && strings.Contains(ip, ".") {
		return ip[7:]
	}
	return ip
}

func cookie(r *http.Request, name string) (string, bool) {
	for _, line := range r.Header.Values("Cookie") {
		for _, part := range strings.Split(line, ";") {
			key, value, ok := strings.Cut(part, "=")
			if ok && strings.TrimSpace(key) == name {
				return strings.TrimSpace(value), true
			}
		}
	}
	return "", false
}

// parseForm reads application/x-www-form-urlencoded as URLSearchParams
// does; the first value of each name wins.
func parseForm(raw string) map[string]string {
	out := map[string]string{}
	for _, pair := range strings.Split(raw, "&") {
		if pair == "" {
			continue
		}
		key, value, _ := strings.Cut(pair, "=")
		key = formDecode(key)
		if _, ok := out[key]; !ok {
			out[key] = formDecode(value)
		}
	}
	return out
}

func formDecode(text string) string {
	out := make([]byte, 0, len(text))
	for i := 0; i < len(text); i++ {
		switch c := text[i]; {
		case c == '+':
			out = append(out, ' ')
		case c == '%' && i+2 < len(text):
			hi, ok1 := unhexByte(text[i+1])
			lo, ok2 := unhexByte(text[i+2])
			if ok1 && ok2 {
				out = append(out, hi<<4|lo)
				i += 2
			} else {
				out = append(out, '%')
			}
		default:
			out = append(out, c)
		}
	}
	return string(toWellFormed(out))
}

func unhexByte(c byte) (byte, bool) {
	switch {
	case c >= '0' && c <= '9':
		return c - '0', true
	case c >= 'a' && c <= 'f':
		return c - 'a' + 10, true
	case c >= 'A' && c <= 'F':
		return c - 'A' + 10, true
	}
	return 0, false
}

// RenderMaintenancePage is renderMaintenancePage: the same bytes. An empty
// message is the default one; an empty error shows none.
func RenderMaintenancePage(message string, passwordForm bool, next, errorText string) string {
	form := ""
	if passwordForm {
		invalid, errorLine := "", ""
		if errorText != "" {
			invalid = ` autofocus aria-invalid="true" aria-describedby="error"`
			errorLine = `      <p class="error" id="error" role="alert">` + esc(errorText) + "</p>\n"
		}
		form = `<form method="post" action="` + maintenancePath + "\">\n" +
			`      <input type="hidden" name="next" value="` + esc(next) + "\">\n" +
			"      <label for=\"password\">Have the password?</label>\n" +
			"      <div class=\"row\">\n" +
			`        <input id="password" name="password" type="password" autocomplete="current-password" required` + invalid + ">\n" +
			"        <button type=\"submit\">Enter</button>\n" +
			"      </div>\n" +
			errorLine + "    </form>\n"
	}
	return maintenancePageStart + esc(orDefault(message)) + "</p>\n" +
		"    <p class=\"live\" id=\"live\" hidden>This page reloads by itself when the site is back.</p>\n" +
		"    " + form + "</main>\n" +
		`  <script data-next="` + esc(next) + `">` + maintenanceLiveScript + "</script>\n</body>\n</html>\n"
}
