package tylix

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/tylixjs/tylix/go/auth"
	"github.com/tylixjs/tylix/go/clock"
	"github.com/tylixjs/tylix/go/db"
	"github.com/tylixjs/tylix/go/ordered"
	"github.com/tylixjs/tylix/go/pages"
)

// Server-side sessions, as createAuth() + modelAdapter(AuthSession) in
// @tylix/auth run them for the generated AuthController, over the same
// auth_sessions table. A session made by any backend refreshes, lists and
// ends on every other.
//
// A login stores a session and sets two cookies: a short-lived access
// JWT, and "<sessionId>.<secret>" for refreshing, of which only an HMAC is
// stored. Every refresh rotates the secret; replaying an old one after the
// 30-second grace (parallel tabs) ends the session.

const sessionsTable = "auth_sessions"

type sessionSettings struct {
	accessTTL       time.Duration
	sessionTTL      int64 // ms
	shortSessionTTL int64
	idleTimeout     int64
	rotationGrace   int64
}

func defaultSessionSettings() sessionSettings {
	return sessionSettings{
		accessTTL:       15 * time.Minute,
		sessionTTL:      30 * 86_400_000,
		shortSessionTTL: 86_400_000,
		idleTimeout:     14 * 86_400_000,
		rotationGrace:   30_000,
	}
}

// session is one row, as modelAdapter reads it. Times are ms; 0 with
// the has flag false is missing.
type session struct {
	id                       string
	userID                   any
	tokenHash, prevTokenHash string
	rotatedAt                int64
	hasRotated               bool
	createdAt                int64
	lastUsedAt, expiresAt    int64
	idleExpiresAt            int64
	hasIdle                  bool
	persistent               bool
	ip, userAgent            any
}

// jsString is String(value) in JavaScript, for comparing user ids stored
// as numbers or text.
func jsString(v any) string {
	switch x := v.(type) {
	case nil:
		return "null"
	case string:
		return x
	case bool:
		return strconv.FormatBool(x)
	case int64:
		return strconv.FormatInt(x, 10)
	case int:
		return strconv.Itoa(x)
	}
	if f, ok := ordered.Number(v); ok {
		return ordered.FormatNumber(f)
	}
	return fmt.Sprint(v)
}

func rowText(row db.Row, key string) (string, bool) {
	v, _ := row.Get(key)
	switch x := v.(type) {
	case string:
		return x, true
	case nil:
		return "", false
	case int64, float64:
		return jsString(x), true
	}
	return "", false
}

func rowTime(row db.Row, key string) (int64, bool) {
	v, _ := row.Get(key)
	switch x := v.(type) {
	case string:
		if x == "" {
			return 0, false
		}
		return db.MsFromISO(x)
	case nil:
		return 0, false
	}
	return db.Int64(v)
}

func sessionFromRow(row db.Row) *session {
	id, ok := rowText(row, "sid")
	if !ok {
		return nil
	}
	s := &session{id: id}
	s.userID, _ = row.Get("user_id")
	s.tokenHash, _ = rowText(row, "token_hash")
	s.prevTokenHash, _ = rowText(row, "prev_token_hash")
	s.rotatedAt, s.hasRotated = rowTime(row, "rotated_at")
	var has bool
	if s.createdAt, has = rowTime(row, "created_at"); !has {
		s.createdAt = clock.Now().UnixMilli()
	}
	s.lastUsedAt, _ = rowTime(row, "last_used_at")
	s.expiresAt, _ = rowTime(row, "expires_at")
	s.idleExpiresAt, s.hasIdle = rowTime(row, "idle_expires_at")
	switch p, _ := row.Get("persistent"); p {
	case true, int64(1), "1", "true":
		s.persistent = true
	}
	if ip, ok := rowText(row, "ip"); ok {
		s.ip = ip
	}
	if ua, ok := rowText(row, "user_agent"); ok {
		s.userAgent = ua
	}
	return s
}

// expired: past its absolute lifetime or its idle timeout. (A missing
// expiry counts as expired, as null <= now is true in JavaScript.)
func (s *session) expired(now int64) bool {
	return s.expiresAt <= now || s.hasIdle && s.idleExpiresAt <= now
}

func (s *session) matches(k *auth.Keyring, id, secret string) auth.RefreshMatch {
	return auth.MatchRefreshToken(k, id+"."+secret, s.tokenHash, s.prevTokenHash)
}

// requestMeta is what sessions need from a request.
type requestMeta struct {
	header http.Header
	ip     string
	// secure: HTTPS (directly or through a trusted proxy), for the
	// cookies' Secure flag.
	secure bool
}

func metaOf(c *Ctx) requestMeta {
	return requestMeta{header: c.Request.Header, ip: c.Info.IP, secure: c.Info.Secure}
}

func isBase64URLToken(s string, n int) bool {
	if len(s) != n {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(isASCIIAlnum(rune(c)) || c == '_' || c == '-') {
			return false
		}
	}
	return true
}

func isCookieName(name string) bool {
	if name == "" {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		if !isASCIIAlnum(rune(c)) && !strings.ContainsRune("!#$%&'*+-.^_`|~", rune(c)) {
			return false
		}
	}
	return true
}

// cookieValues is every value of cookie name in the request, in header
// order, as parseCookieHeaderAll reads them (a name can repeat: another
// path, or a cookie planted by a sibling subdomain).
func cookieValues(h http.Header, name string) []string {
	var out []string
	for _, header := range h.Values("Cookie") {
		for _, pair := range strings.Split(header, ";") {
			key, value, ok := strings.Cut(pair, "=")
			key = strings.TrimSpace(key)
			if !ok || key != name || !isCookieName(key) {
				continue
			}
			value = strings.TrimSpace(value)
			if len(value) >= 2 && value[0] == '"' && value[len(value)-1] == '"' {
				value = value[1 : len(value)-1]
			}
			if decoded, err := pages.DecodeURIComponent(value); err == nil {
				value = decoded
			}
			out = append(out, value)
		}
	}
	return out
}

// serializeCookie writes a Set-Cookie value byte for byte as
// serializeCookie / expireCookie in @tylix/auth do for the auth cookies.
// maxAge < 0 leaves Max-Age out (a session cookie).
func serializeCookie(name, value, path string, maxAge int64, secure, priority bool) string {
	var b strings.Builder
	b.WriteString(name + "=" + value)
	if maxAge >= 0 {
		b.WriteString("; Max-Age=" + strconv.FormatInt(maxAge, 10))
		if value == "" && maxAge == 0 {
			b.WriteString("; Expires=Thu, 01 Jan 1970 00:00:00 GMT")
		}
	}
	b.WriteString("; Path=" + path + "; HttpOnly")
	if secure {
		b.WriteString("; Secure")
	}
	b.WriteString("; SameSite=Lax")
	if priority {
		b.WriteString("; Priority=High")
	}
	return b.String()
}

func expireLegacyRefresh(secure bool) string {
	return serializeCookie(auth.RefreshTokenCookie, "", auth.LegacyRefreshPath, 0, secure, false)
}

func clearAuthCookies(secure bool) []string {
	return []string{
		serializeCookie(auth.AccessTokenCookie, "", auth.AccessTokenPath, 0, secure, false),
		serializeCookie(auth.RefreshTokenCookie, "", auth.RefreshTokenPath, 0, secure, false),
		expireLegacyRefresh(secure),
	}
}

// truncateUTF16 is String.prototype.slice(0, n) (never splitting a
// character).
func truncateUTF16(s string, units int) string {
	count := 0
	for i, c := range s {
		count += len(utf16.Encode([]rune{c}))
		if count > units {
			return s[:i]
		}
	}
	return s
}

type sessions struct {
	db         *db.DB
	signer     *auth.TokenSigner
	settings   sessionSettings
	production bool
	log        *slog.Logger
}

func newSessions(d *db.DB, signer *auth.TokenSigner, settings sessionSettings, production bool, log *slog.Logger) *sessions {
	return &sessions{db: d, signer: signer, settings: settings, production: production, log: log}
}

func (s *sessions) keyring() *auth.Keyring { return s.signer.Keyring() }

func (s *sessions) secure(m requestMeta) bool { return s.production || m.secure }

func (s *sessions) hash(id, value string) string {
	return auth.HashRefreshToken(s.keyring(), id+"."+value, 0)
}

func (s *sessions) get(ctx context.Context, id string) (*session, error) {
	if id == "" {
		return nil, nil
	}
	row, err := s.db.Table(sessionsTable).Where("sid", id).First(ctx)
	if err != nil || row == nil {
		return nil, err
	}
	return sessionFromRow(row), nil
}

func (s *sessions) delete(ctx context.Context, id string) error {
	_, err := s.db.Table(sessionsTable).Where("sid", id).Delete(ctx)
	return err
}

// refreshCandidates are the well-formed refresh cookies of a request.
func (s *sessions) refreshCandidates(h http.Header) [][2]string {
	var out [][2]string
	for _, v := range cookieValues(h, auth.RefreshTokenCookie) {
		id, secret, ok := strings.Cut(v, ".")
		if ok && isBase64URLToken(id, 22) && isBase64URLToken(secret, 43) {
			out = append(out, [2]string{id, secret})
		}
	}
	return out
}

func (s *sessions) accessToken(sess *session) (string, error) {
	// The controller's claims(): req.user.userId in every handler.
	claims := ordered.New("userId", sess.userID, "sid", sess.id, "uid", sess.userID)
	return s.signer.Sign(claims, auth.SignOptions{Type: "access", ExpiresIn: s.settings.accessTTL, Subject: jsString(sess.userID)})
}

func (s *sessions) cookies(m requestMeta, sess *session, access, refresh string) []string {
	secure := s.secure(m)
	accessAge := int64(-1)
	if sess.persistent {
		accessAge = int64(s.settings.accessTTL / time.Second)
	}
	out := []string{serializeCookie(auth.AccessTokenCookie, access, auth.AccessTokenPath, accessAge, secure, false)}
	if refresh != "" {
		refreshAge := int64(-1)
		if sess.persistent {
			refreshAge = max((sess.expiresAt-clock.Now().UnixMilli())/1000, 0)
		}
		out = append(out, serializeCookie(auth.RefreshTokenCookie, refresh, auth.RefreshTokenPath, refreshAge, secure, true), expireLegacyRefresh(secure))
	}
	return out
}

// clear are the cookies that sign the browser out.
func (s *sessions) clear(m requestMeta) []string { return clearAuthCookies(s.secure(m)) }

// signIn starts a session for userID and returns its cookies. Whatever
// session this browser had is ended first (no fixation).
func (s *sessions) signIn(ctx context.Context, m requestMeta, userID any, persistent bool) ([]string, error) {
	for _, c := range s.refreshCandidates(m.header) {
		existing, err := s.get(ctx, c[0])
		if err != nil {
			return nil, err
		}
		if existing != nil && existing.matches(s.keyring(), c[0], c[1]) != auth.RefreshNone {
			if err := s.delete(ctx, existing.id); err != nil {
				return nil, err
			}
		}
	}
	now := clock.Now().UnixMilli()
	id, value := auth.RandomToken(16), auth.RandomToken(32)
	ttl := s.settings.shortSessionTTL
	if persistent {
		ttl = s.settings.sessionTTL
	}
	sess := &session{
		id: id, userID: userID, tokenHash: s.hash(id, value), createdAt: now, lastUsedAt: now,
		expiresAt: now + ttl, idleExpiresAt: min(now+s.settings.idleTimeout, now+ttl), hasIdle: true,
		persistent: persistent, ip: m.ip,
	}
	if ua := truncateUTF16(m.header.Get("User-Agent"), 512); ua != "" {
		sess.userAgent = ua
	}
	persisted := int64(0)
	if persistent {
		persisted = 1
	}
	_, err := s.db.Table(sessionsTable).Create(ctx, ordered.New(
		"sid", id, "user_id", userID, "token_hash", sess.tokenHash, "prev_token_hash", nil, "rotated_at", nil,
		"last_used_at", db.ISOFromMs(now), "expires_at", db.ISOFromMs(sess.expiresAt),
		"idle_expires_at", db.ISOFromMs(sess.idleExpiresAt), "persistent", persisted,
		"ip", sess.ip, "user_agent", sess.userAgent, "data", nil))
	if err != nil {
		return nil, err
	}
	access, err := s.accessToken(sess)
	if err != nil {
		return nil, err
	}
	return s.cookies(m, sess, access, id+"."+value), nil
}

// refresh rotates the refresh token and issues a new access token. ok
// false comes with the cookies that clear the session.
func (s *sessions) refresh(ctx context.Context, m requestMeta) (bool, []string, error) {
	denied := func(string) (bool, []string, error) { return false, s.clear(m), nil }
	candidates := s.refreshCandidates(m.header)
	if len(candidates) == 0 {
		return denied("missing")
	}
	for _, c := range candidates {
		id, secret := c[0], c[1]
		sess, err := s.get(ctx, id)
		if err != nil {
			return false, nil, err
		}
		if sess == nil {
			continue
		}
		now := clock.Now().UnixMilli()
		if sess.expired(now) {
			if err := s.delete(ctx, sess.id); err != nil {
				return false, nil, err
			}
			return denied("expired")
		}
		found := sess.matches(s.keyring(), id, secret)
		if found == auth.RefreshNone {
			continue
		}
		if found == auth.RefreshCurrent {
			value := auth.RandomToken(32)
			tokenHash := s.hash(sess.id, value)
			idle := min(now+s.settings.idleTimeout, sess.expiresAt)
			changed, err := s.db.Table(sessionsTable).Where("sid", sess.id).Where("token_hash", sess.tokenHash).
				TouchUpdate(ctx, ordered.New("token_hash", tokenHash, "prev_token_hash", sess.tokenHash,
					"rotated_at", db.ISOFromMs(now), "last_used_at", db.ISOFromMs(now), "idle_expires_at", db.ISOFromMs(idle)))
			if err != nil {
				return false, nil, err
			}
			if changed == 1 {
				sess.prevTokenHash, sess.tokenHash = sess.tokenHash, tokenHash
				sess.rotatedAt, sess.hasRotated, sess.lastUsedAt = now, true, now
				sess.idleExpiresAt, sess.hasIdle = idle, true
				access, err := s.accessToken(sess)
				if err != nil {
					return false, nil, err
				}
				return true, s.cookies(m, sess, access, sess.id+"."+value), nil
			}
			// Another request (a second tab) rotated it first.
			if sess, err = s.get(ctx, id); err != nil {
				return false, nil, err
			} else if sess == nil {
				return denied("revoked")
			}
			found = sess.matches(s.keyring(), id, secret)
		}
		if found == auth.RefreshPrevious && sess.hasRotated && now-sess.rotatedAt <= s.settings.rotationGrace {
			// A parallel refresh: a new access token, but the refresh
			// cookie stays with the response that rotated it.
			access, err := s.accessToken(sess)
			if err != nil {
				return false, nil, err
			}
			return true, s.cookies(m, sess, access, ""), nil
		}
		// An already-rotated token, replayed after the grace period.
		if err := s.delete(ctx, sess.id); err != nil {
			return false, nil, err
		}
		s.log.Warn(fmt.Sprintf("[auth] A refresh token was used twice: session %s of user %s was ended (possible token theft).", sess.id, jsString(sess.userID)))
		return denied("reused")
	}
	return denied("invalid")
}

// signOut ends this browser's session (found by its refresh cookie, else
// its access token) and returns the cookies that clear it.
func (s *sessions) signOut(ctx context.Context, m requestMeta) ([]string, error) {
	ended := false
	for _, c := range s.refreshCandidates(m.header) {
		sess, err := s.get(ctx, c[0])
		if err != nil {
			return nil, err
		}
		if sess != nil && sess.matches(s.keyring(), c[0], c[1]) != auth.RefreshNone {
			if err := s.delete(ctx, sess.id); err != nil {
				return nil, err
			}
			ended = true
		}
	}
	if claims := s.accessClaims(m.header); !ended && claims != nil {
		sid, _ := claims.String("sid")
		sess, err := s.get(ctx, sid)
		if err != nil {
			return nil, err
		}
		if sess != nil {
			uid, ok := claims.Get("uid")
			if !ok {
				uid, _ = claims.Get("sub")
			}
			if jsString(sess.userID) == jsString(uid) {
				if err := s.delete(ctx, sess.id); err != nil {
					return nil, err
				}
			}
		}
	}
	return s.clear(m), nil
}

// accessClaims is createAuth's readAccessToken + verify: a bearer token,
// else the first access cookie.
func (s *sessions) accessClaims(h http.Header) *ordered.Object {
	token := ""
	if scheme, rest, ok := strings.Cut(h.Get("Authorization"), " "); ok && strings.EqualFold(scheme, "bearer") {
		rest = strings.TrimSpace(rest)
		if rest != "" && !strings.ContainsAny(rest, " \t\r\n") {
			token = rest
		}
	}
	if token == "" {
		if values := cookieValues(h, auth.AccessTokenCookie); len(values) > 0 {
			token = values[0]
		}
	}
	if token == "" {
		return nil
	}
	claims, err := s.signer.Verify(token, auth.VerifyOptions{Type: "access"})
	if err != nil {
		return nil
	}
	return claims
}

// isActive is true while the session exists, belongs to userID and hasn't
// expired (the session guard behind every signed-in route).
func (s *sessions) isActive(ctx context.Context, sid string, userID any) (bool, error) {
	if !isBase64URLToken(sid, 22) {
		return false, nil
	}
	sess, err := s.get(ctx, sid)
	if err != nil || sess == nil {
		return false, err
	}
	return !sess.expired(clock.Now().UnixMilli()) && jsString(sess.userID) == jsString(userID), nil
}

// list is the user's live sessions, most recently used first.
func (s *sessions) list(ctx context.Context, userID any) ([]*session, error) {
	rows, err := s.db.Table(sessionsTable).Where("user_id", userID).Get(ctx)
	if err != nil {
		return nil, err
	}
	now := clock.Now().UnixMilli()
	var out []*session
	for _, r := range rows {
		if sess := sessionFromRow(r); sess != nil && !sess.expired(now) {
			out = append(out, sess)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].lastUsedAt > out[j].lastUsedAt })
	return out, nil
}

func (s *sessions) revoke(ctx context.Context, sid string) error { return s.delete(ctx, sid) }

// revokeAll is "sign out everywhere", keeping the session except when it
// isn't "".
func (s *sessions) revokeAll(ctx context.Context, userID any, except string) error {
	q := s.db.Table(sessionsTable).Where("user_id", userID)
	if except != "" {
		q = q.WhereNot("sid", except)
	}
	_, err := q.Delete(ctx)
	return err
}
