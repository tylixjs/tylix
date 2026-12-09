package tylix

import (
	"context"
	"crypto/sha256"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/tylixjs/tylix/go/auth"
	"github.com/tylixjs/tylix/go/db"
	"github.com/tylixjs/tylix/go/internal/jsstr"
	"github.com/tylixjs/tylix/go/ordered"
)

// Social sign-in ("Continue with Google / GitHub"), as the generated
// AuthController does it with createOAuth from @tylix/auth: the
// authorization code flow with PKCE (S256), a random state kept in a
// sealed, short-lived cookie (auth.oauth, __Host- over HTTPS), a nonce for
// OpenID providers, the profile read server to server, and accounts
// matched by email only when the provider says it's verified. A flow
// started on one backend can finish on another.
//
// A provider is on once its client id and secret are set (GOOGLE_CLIENT_ID
// and GOOGLE_CLIENT_SECRET, GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET); its
// callback URL is <APP_URL>/api/auth/oauth/<provider>/callback.

const (
	oauthStateCookie = "auth.oauth"
	oauthStateTTL    = 600 * time.Second
)

// No redirects: a token endpoint that redirects is not followed.
var oauthClient = &http.Client{
	Timeout:       10 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

type oauthProvider struct {
	id, name, env                       string
	oidc                                bool
	authorizationURL, tokenURL, api     string
	scopes                              []string
	authorizationParams                 [][2]string
	clientID, clientSecret, redirectURI string
}

// oauthPresets are the providers the generated AuthController lists, in
// its order.
var oauthPresets = []oauthProvider{
	{id: "google", name: "Google", env: "GOOGLE", oidc: true,
		authorizationURL: "https://accounts.google.com/o/oauth2/v2/auth", tokenURL: "https://oauth2.googleapis.com/token",
		api: "https://openidconnect.googleapis.com", scopes: []string{"openid", "email", "profile"},
		authorizationParams: [][2]string{{"prompt", "select_account"}}},
	{id: "github", name: "GitHub", env: "GITHUB",
		authorizationURL: "https://github.com/login/oauth/authorize", tokenURL: "https://github.com/login/oauth/access_token",
		api: "https://api.github.com", scopes: []string{"read:user", "user:email"}},
}

type oauthProfile struct {
	provider, id, email, name string
	hasEmail, emailVerified   bool
}

// oauthError is an OAuthError: a code and the message for the log.
type oauthError struct{ code, message string }

func (e *oauthError) Error() string { return e.message }

func oauthStateCookieName(secure bool) string {
	if secure {
		return "__Host-" + oauthStateCookie
	}
	return oauthStateCookie
}

// safeRedirectPath: only same-site paths (/x?y#z), normalized as the URL
// parser does (new URL(value, "http://localhost")); anything else is
// fallback.
func safeRedirectPath(value, fallback string) string {
	if value == "" || jsstr.Len(value) > 2048 || !strings.HasPrefix(value, "/") ||
		strings.HasPrefix(value, "//") || strings.HasPrefix(value, "/\\") {
		return fallback
	}
	for _, r := range value {
		if r < 0x20 || r == 0x7f {
			return fallback
		}
	}
	return normalizeURLPath(value)
}

// normalizeURLPath is the WHATWG URL parser on a path-absolute input
// against an http base: trailing spaces dropped, \ read as /, dot segments
// resolved, and each part percent-encoded with its own set.
func normalizeURLPath(value string) string {
	value = strings.TrimRight(value, " ")
	fragment, hasFragment := "", false
	if i := strings.IndexByte(value, '#'); i >= 0 {
		value, fragment, hasFragment = value[:i], value[i+1:], true
	}
	query, hasQuery := "", false
	if i := strings.IndexByte(value, '?'); i >= 0 {
		value, query, hasQuery = value[:i], value[i+1:], true
	}
	segments := strings.Split(strings.ReplaceAll(value, "\\", "/"), "/")[1:]
	var out []string
	for i, seg := range segments {
		last := i == len(segments)-1
		switch strings.ToLower(seg) {
		case ".", "%2e":
			if last {
				out = append(out, "")
			}
		case "..", ".%2e", "%2e.", "%2e%2e":
			if len(out) > 0 {
				out = out[:len(out)-1]
			}
			if last {
				out = append(out, "")
			}
		default:
			out = append(out, percentEncodeSet(seg, " \"#<>?`{}"))
		}
	}
	result := "/" + strings.Join(out, "/")
	if hasQuery {
		result += "?" + percentEncodeSet(query, " \"#<>'")
	}
	if hasFragment {
		result += "#" + percentEncodeSet(fragment, " \"<>`")
	}
	return result
}

// percentEncodeSet encodes C0 controls, the bytes in set and everything
// past ASCII (as UTF-8); invalid UTF-8 becomes U+FFFD first, as a JS
// string would hold it.
func percentEncodeSet(s, set string) string {
	if !utf8.ValidString(s) {
		s = strings.ToValidUTF8(s, "\uFFFD")
	}
	const hex = "0123456789ABCDEF"
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < 0x20 || c >= 0x7f || strings.IndexByte(set, c) >= 0 {
			b.WriteByte('%')
			b.WriteByte(hex[c>>4])
			b.WriteByte(hex[c&15])
		} else {
			b.WriteByte(c)
		}
	}
	return b.String()
}

// oauthRedirect is a 302 with the cookies; problems go back to the login
// page as a short code, never free text.
func oauthRedirect(c *Ctx, location string, cookies []string) (any, error) {
	setCookies(c, cookies)
	return Redirect(302, location), nil
}

func backToLogin(c *Ctx, code string, cookies []string) (any, error) {
	return oauthRedirect(c, "/login?error="+jsstr.EncodeURIComponent(code), cookies)
}

func (st *authState) envSet(key string) (string, bool) {
	v := st.env.Get(key)
	return v, v != ""
}

// providerFor is the provider, configured for this app, or the login error
// code.
func (st *authState) providerFor(c *Ctx, id string) (*oauthProvider, string) {
	var preset *oauthProvider
	for i := range oauthPresets {
		if oauthPresets[i].id == id {
			preset = &oauthPresets[i]
		}
	}
	if preset == nil {
		return nil, "oauth_unknown"
	}
	base := st.appURL
	if !st.appURLSet {
		host := c.Request.Host
		if host == "" {
			host = "localhost:3000"
		}
		base = "http://" + host
	}
	p := *preset
	p.redirectURI = strings.TrimRight(base, "/") + "/api/auth/oauth/" + id + "/callback"
	clientID, okID := st.envSet(p.env + "_CLIENT_ID")
	clientSecret, okSecret := st.envSet(p.env + "_CLIENT_SECRET")
	if !okID || !okSecret {
		st.log.Warn("[auth] " + p.name + " sign-in isn't configured. Set " + p.env + "_CLIENT_ID and " + p.env +
			"_CLIENT_SECRET in .env, and register " + p.redirectURI + " as the callback URL with " + p.name + ".")
		return nil, "oauth_unavailable"
	}
	p.clientID, p.clientSecret = clientID, clientSecret
	return &p, ""
}

func (st *authState) stateCookieSecure(c *Ctx) bool { return st.production || c.Info.Secure }

func authProviders(c *Ctx) (any, error) {
	st := authOf(c)
	list := make([]any, 0, len(oauthPresets))
	for _, p := range oauthPresets {
		_, okID := st.envSet(p.env + "_CLIENT_ID")
		_, okSecret := st.envSet(p.env + "_CLIENT_SECRET")
		list = append(list, ordered.New("id", p.id, "name", p.name, "enabled", okID && okSecret))
	}
	return ordered.New("providers", list), nil
}

func authOAuthStart(c *Ctx) (any, error) {
	st := authOf(c)
	p, code := st.providerFor(c, c.Param("provider"))
	if p == nil {
		return backToLogin(c, code, nil)
	}
	returnTo := "/dashboard"
	if v, ok := c.QueryValues().Get("returnTo"); ok {
		returnTo, _ = v.(string)
	}
	secure := st.stateCookieSecure(c)

	state := auth.RandomToken(32)
	verifier := auth.RandomToken(48)
	var nonce any
	challenge := sha256.Sum256([]byte(verifier))
	pairs := [][2]string{
		{"response_type", "code"}, {"client_id", p.clientID}, {"redirect_uri", p.redirectURI},
		{"scope", strings.Join(p.scopes, " ")}, {"state", state},
		{"code_challenge", auth.Base64URLEncode(challenge[:])}, {"code_challenge_method", "S256"},
	}
	if p.oidc {
		n := auth.RandomToken(24)
		nonce = n
		pairs = append(pairs, [2]string{"nonce", n})
	}
	pairs = append(pairs, p.authorizationParams...)
	sealed, err := st.sealer.Seal(ordered.New("p", p.id, "s", state, "v", verifier, "n", nonce,
		"r", safeRedirectPath(returnTo, "/")), "oauth-state", oauthStateTTL)
	if err != nil {
		return nil, err
	}
	cookie := auth.SetCookie(oauthStateCookieName(secure), sealed, "/", int64(oauthStateTTL/time.Second), secure)
	return oauthRedirect(c, p.authorizationURL+"?"+formQuery(pairs), []string{cookie})
}

func formQuery(pairs [][2]string) string {
	parts := make([]string, len(pairs))
	for i, kv := range pairs {
		parts[i] = jsstr.FormEncode(kv[0]) + "=" + jsstr.FormEncode(kv[1])
	}
	return strings.Join(parts, "&")
}

func authOAuthCallback(c *Ctx) (any, error) {
	st, ctx := authOf(c), c.Context()
	limit, err := st.oauthLimiter.Hit(ctx, st.store, c.Info.IP)
	if err != nil {
		return nil, err
	}
	if !limit.Allowed {
		return backToLogin(c, "oauth_rate_limited", nil)
	}
	p, code := st.providerFor(c, c.Param("provider"))
	if p == nil {
		return backToLogin(c, code, nil)
	}
	secure := st.stateCookieSecure(c)
	clear := []string{auth.ExpireCookie(oauthStateCookieName(secure), "/", secure)}
	stored := ""
	if values := cookieValues(c.Request.Header, oauthStateCookieName(secure)); len(values) > 0 {
		stored = values[0]
	}
	profile, returnTo, oerr := st.oauthCallback(ctx, p, c, stored)
	if oerr != nil {
		if oerr.code == "provider_error" {
			return backToLogin(c, "oauth_cancelled", clear)
		}
		st.log.Warn("[auth] " + p.name + " sign-in failed (" + oerr.code + "): " + oerr.message)
		return backToLogin(c, "oauth_failed", clear)
	}
	user, failure, err := st.userForProfile(ctx, profile)
	if err != nil {
		return nil, err
	}
	if user == nil {
		return backToLogin(c, failure, clear)
	}
	cookies, err := st.sessions.signIn(ctx, metaOf(c), userID(user), true)
	if err != nil {
		return nil, err
	}
	return oauthRedirect(c, returnTo, append(clear, cookies...))
}

// oauthCallback is oauth.callback(): checks the state, exchanges the code
// (with the PKCE verifier) and reads the profile.
func (st *authState) oauthCallback(ctx context.Context, p *oauthProvider, c *Ctx, cookie string) (*oauthProfile, string, *oauthError) {
	if e := c.Query("error"); e != "" {
		return nil, "", &oauthError{"provider_error", "The provider refused the sign-in (" + e + ")."}
	}
	code, state := c.Query("code"), c.Query("state")
	if code == "" || state == "" {
		return nil, "", &oauthError{"missing_params", "The sign-in response is incomplete."}
	}
	var stored *ordered.Object
	if cookie != "" {
		if v, ok := st.sealer.Unseal(cookie, "oauth-state"); ok {
			stored, _ = v.(*ordered.Object)
		}
	}
	if stored == nil {
		return nil, "", stateMismatch()
	}
	if sp, _ := stored.String("p"); sp != p.id {
		return nil, "", stateMismatch()
	}
	if ss, ok := stored.String("s"); !ok || !auth.TimingSafeEqual(ss, state) {
		return nil, "", stateMismatch()
	}
	verifier, _ := stored.String("v")
	form := [][2]string{{"grant_type", "authorization_code"}, {"code", code}, {"redirect_uri", p.redirectURI},
		{"code_verifier", verifier}, {"client_id", p.clientID}}
	if p.clientSecret != "" {
		form = append(form, [2]string{"client_secret", p.clientSecret})
	}
	unreachable := &oauthError{"token_exchange_failed", "Could not reach the sign-in provider."}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, p.tokenURL, strings.NewReader(formQuery(form)))
	if err != nil {
		return nil, "", unreachable
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	res, err := oauthClient.Do(req)
	if err != nil {
		return nil, "", unreachable
	}
	tokens, err := readJSON(res)
	if err != nil {
		return nil, "", unreachable
	}
	ok := res.StatusCode >= 200 && res.StatusCode <= 299
	obj, _ := tokens.(*ordered.Object)
	var accessToken string
	var hasToken bool
	var tokenErr any
	if obj != nil {
		accessToken, hasToken = obj.String("access_token")
		tokenErr, _ = obj.Get("error")
	}
	if !ok || tokenErr != nil || !hasToken {
		detail := ""
		if tokenErr != nil {
			if s, isString := tokenErr.(string); isString {
				detail = " (" + s + ")"
			} else if raw, err := ordered.Marshal(tokenErr); err == nil {
				detail = " (" + string(raw) + ")"
			}
		}
		return nil, "", &oauthError{"token_exchange_failed", "The provider did not issue a token" + detail + "."}
	}
	if kind, isString := obj.String("token_type"); isString && !strings.EqualFold(kind, "bearer") {
		return nil, "", &oauthError{"token_exchange_failed", "Unexpected token type."}
	}
	profileFailed := &oauthError{"profile_failed", "Could not load your profile from the provider."}
	get := func(path string) (any, bool) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, p.api+path, nil)
		if err != nil {
			return nil, false
		}
		req.Header.Set("Authorization", "Bearer "+accessToken)
		req.Header.Set("Accept", "application/json")
		req.Header.Set("User-Agent", "@tylix/auth")
		res, err := oauthClient.Do(req)
		if err != nil {
			return nil, false
		}
		if res.StatusCode < 200 || res.StatusCode > 299 {
			res.Body.Close()
			return nil, false
		}
		v, err := readJSON(res)
		return v, err == nil
	}
	profile := &oauthProfile{provider: p.id}
	if p.id == "google" {
		v, ok := get("/v1/userinfo")
		if !ok {
			return nil, "", profileFailed
		}
		u, _ := v.(*ordered.Object)
		profile.id, _ = jsonText(u, "sub")
		profile.email, profile.hasEmail = jsonText(u, "email")
		profile.emailVerified = jsonTrue(u, "email_verified")
		profile.name, _ = jsonText(u, "name")
	} else {
		v, ok := get("/user")
		if !ok {
			return nil, "", profileFailed
		}
		u, _ := v.(*ordered.Object)
		profile.id, _ = jsonText(u, "id")
		var hasName bool
		if profile.name, hasName = jsonText(u, "name"); !hasName {
			profile.name, _ = jsonText(u, "login")
		}
		// The public profile email may be unverified; the emails API says.
		if v, ok := get("/user/emails"); ok {
			list, _ := v.([]any)
			for _, item := range list {
				e, _ := item.(*ordered.Object)
				if jsonTrue(e, "primary") {
					profile.email, profile.hasEmail = jsonText(e, "email")
					profile.emailVerified = jsonTrue(e, "verified")
					break
				}
			}
		}
	}
	if profile.id == "" {
		return nil, "", &oauthError{"profile_failed", "The provider returned no account id."}
	}
	r, ok := stored.String("r")
	if !ok {
		r = "/"
	}
	return profile, safeRedirectPath(r, "/"), nil
}

func stateMismatch() *oauthError {
	return &oauthError{"state_mismatch", "This sign-in link is invalid or has expired. Please try again."}
}

func readJSON(res *http.Response) (any, error) {
	defer res.Body.Close()
	var b strings.Builder
	buf := make([]byte, 32<<10)
	for b.Len() <= 1<<20 {
		n, err := res.Body.Read(buf)
		b.Write(buf[:n])
		if err != nil {
			break
		}
	}
	return ordered.Decode([]byte(b.String()))
}

// jsonText is a string field, or a number's text.
func jsonText(o *ordered.Object, key string) (string, bool) {
	if o == nil {
		return "", false
	}
	v, _ := o.Get(key)
	switch x := v.(type) {
	case string:
		return x, true
	case nil, bool, *ordered.Object, []any:
		return "", false
	}
	if raw, err := ordered.Marshal(v); err == nil {
		return string(raw), true
	}
	return "", false
}

func jsonTrue(o *ordered.Object, key string) bool {
	if o == nil {
		return false
	}
	v, _ := o.Get(key)
	return v == true
}

// userForProfile is userForOAuthProfile: the linked account, else the
// account with the same (provider-verified) email, else a new one. With
// no user, the login error code.
func (st *authState) userForProfile(ctx context.Context, profile *oauthProfile) (db.Row, string, error) {
	d := st.db
	key := profile.provider + ":" + profile.id
	linked, err := d.Table("oauth_accounts").Where("provider_key", key).First(ctx)
	if err != nil {
		return nil, "", err
	}
	if linked != nil {
		uid, _ := linked.Get("user_id")
		user, err := findUser(ctx, d, uid)
		if err != nil || user != nil {
			return user, "", err
		}
		// Its user was deleted.
		id, _ := linked.Get("id")
		if _, err := d.Table("oauth_accounts").Where("id", id).Delete(ctx); err != nil {
			return nil, "", err
		}
	}
	// Only an address the provider verified may be matched or used:
	// otherwise anyone could take over an account by putting its email on
	// their own profile.
	email := normalizeEmail(profile.email)
	if email == "" {
		return nil, "oauth_no_email", nil
	}
	if !profile.emailVerified {
		return nil, "oauth_email_unverified", nil
	}
	user, err := findUserByEmail(ctx, d, email)
	if err != nil {
		return nil, "", err
	}
	if user != nil && !isVerified(user) {
		// An unverified account with this address may have been opened by
		// someone else: the proven owner takes it over, and that password
		// and every session of the account stop working.
		id := userID(user)
		if err := updatePassword(ctx, d, id, auth.RandomToken(32)); err != nil {
			return nil, "", err
		}
		if err := st.sessions.revokeAll(ctx, id, ""); err != nil {
			return nil, "", err
		}
		if err := markVerified(ctx, d, id); err != nil {
			return nil, "", err
		}
	}
	if user == nil {
		name := profile.name
		if name == "" {
			name, _, _ = strings.Cut(email, "@")
		}
		if user, err = createUser(ctx, d, name, email, auth.RandomToken(32)); err != nil {
			return nil, "", err
		}
		if err := markVerified(ctx, d, userID(user)); err != nil {
			return nil, "", err
		}
	}
	var linkedEmail any
	if profile.hasEmail {
		linkedEmail = profile.email
	}
	_, err = d.Table("oauth_accounts").Create(ctx, ordered.New("provider_key", key, "provider", profile.provider,
		"provider_user_id", profile.id, "user_id", userID(user), "email", linkedEmail))
	if err != nil {
		// Two callbacks raced and the other one linked it first.
		other, lookupErr := d.Table("oauth_accounts").Where("provider_key", key).First(ctx)
		if lookupErr != nil || other == nil {
			return nil, "", err
		}
	}
	return user, "", nil
}
