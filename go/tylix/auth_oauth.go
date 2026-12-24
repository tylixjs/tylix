package tylix

import (
	"context"
	"crypto/sha256"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"go.tylix.dev/auth"
	"go.tylix.dev/db"
	"go.tylix.dev/internal/jsstr"
	"go.tylix.dev/ordered"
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

// OAuthProvider is a social sign-in provider: oauthProvider({ ... }) in
// @tylix/auth. Google and GitHub are always listed; add others with
// App.OAuth (Discord, GitLab and Microsoft are ready made):
//
//	app.Auth().OAuth(tylix.Discord(), tylix.GitLab(""), tylix.Microsoft("common"))
//
// Each is on once <Env>_CLIENT_ID and <Env>_CLIENT_SECRET are set; its
// callback URL is <APP_URL>/api/auth/oauth/<ID>/callback.
type OAuthProvider struct {
	// ID is the provider in the URL: /api/auth/oauth/<ID>.
	ID string
	// Name is what the sign-in button says ("Continue with <Name>").
	Name string
	// Env is the prefix of its settings (default: ID in capitals).
	Env                        string
	AuthorizationURL, TokenURL string
	Scopes                     []string
	// AuthorizationParams are added to the consent URL.
	AuthorizationParams [][2]string
	// OIDC sends a nonce (OpenID Connect providers).
	OIDC bool
	// Profile reads the account with the access token: get fetches a URL
	// with it and decodes the JSON. EmailVerified must be true only when
	// the provider vouches for the address (accounts are matched by it).
	Profile func(get OAuthGet) (OAuthProfile, error)

	profile func(get OAuthGet) (*oauthProfile, error) // the presets

	// oidc and apple (auth_oidc.go): the profile is a checked ID token's.
	discover        bool
	issuer, jwksURL string
	claims          func(p *oauthProvider, claims *ordered.Object, get OAuthGet) (*oauthProfile, error)
	secret          string // the setting's name, when not CLIENT_SECRET
	clientSecret    func(clientID, key string) (string, error)
}

// OAuthGet fetches a provider URL with the user's access token and
// decodes its JSON (*ordered.Object or []any).
type OAuthGet func(url string) (any, error)

// OAuthProfile is the account a provider signed in.
type OAuthProfile struct {
	ID            string
	Email         string
	EmailVerified bool
	Name          string
}

type oauthProvider struct {
	OAuthProvider
	clientID, clientSecret, redirectURI string
	userinfoURL                         string
	basicAuth                           bool
}

func (p OAuthProvider) secretEnv() string { return p.Env + "_" + cmpOr(p.secret, "CLIENT_SECRET") }

// OAuth adds sign-in providers after Google and GitHub (one with the same
// ID replaces it). A provider without an ID, URLs or Profile panics.
func (a *App) OAuth(providers ...OAuthProvider) *App {
	for _, p := range providers {
		if p.ID == "" || p.AuthorizationURL == "" || p.TokenURL == "" || (p.Profile == nil && p.profile == nil) {
			panic("tylix: an OAuthProvider needs ID, AuthorizationURL, TokenURL and Profile")
		}
		if p.Name == "" {
			p.Name = p.ID
		}
		if p.Env == "" {
			p.Env = strings.ToUpper(strings.ReplaceAll(p.ID, "-", "_"))
		}
		a.oauthProviders = slices.DeleteFunc(a.oauthProviders, func(q OAuthProvider) bool { return q.ID == p.ID })
		a.oauthProviders = append(a.oauthProviders, p)
	}
	return a
}

// text is a profile field: a string, or a number's text.
func text(v any, key string) string {
	o, _ := v.(*ordered.Object)
	s, _ := jsonText(o, key)
	return s
}

func textOr(v any, keys ...string) string {
	o, _ := v.(*ordered.Object)
	for _, k := range keys {
		if s, ok := jsonText(o, k); ok {
			return s
		}
	}
	return ""
}

// emailOf is the email field; ok is whether there is one (even "").
func emailOf(v any, key string) (string, bool) {
	o, _ := v.(*ordered.Object)
	return jsonText(o, key)
}

// oidcProfile reads an OpenID userinfo endpoint.
func oidcProfile(url string, trustEmail bool, nameKeys ...string) func(OAuthGet) (*oauthProfile, error) {
	return func(get OAuthGet) (*oauthProfile, error) {
		u, err := get(url)
		if err != nil {
			return nil, err
		}
		p := &oauthProfile{id: text(u, "sub"), name: textOr(u, nameKeys...)}
		p.email, p.hasEmail = emailOf(u, "email")
		o, _ := u.(*ordered.Object)
		p.emailVerified = trustEmail && jsonTrue(o, "email_verified")
		return p, nil
	}
}

// oauthPresets are the providers the generated AuthController lists, in
// its order.
var oauthPresets = []OAuthProvider{
	{ID: "google", Name: "Google", Env: "GOOGLE", OIDC: true,
		AuthorizationURL: "https://accounts.google.com/o/oauth2/v2/auth", TokenURL: "https://oauth2.googleapis.com/token",
		Scopes: []string{"openid", "email", "profile"}, AuthorizationParams: [][2]string{{"prompt", "select_account"}},
		profile: oidcProfile("https://openidconnect.googleapis.com/v1/userinfo", true, "name")},
	{ID: "github", Name: "GitHub", Env: "GITHUB",
		AuthorizationURL: "https://github.com/login/oauth/authorize", TokenURL: "https://github.com/login/oauth/access_token",
		Scopes: []string{"read:user", "user:email"}, profile: githubProfile},
}

func githubProfile(get OAuthGet) (*oauthProfile, error) {
	u, err := get("https://api.github.com/user")
	if err != nil {
		return nil, err
	}
	p := &oauthProfile{id: text(u, "id"), name: textOr(u, "name", "login")}
	// The public profile email may be unverified; the emails API says.
	if v, err := get("https://api.github.com/user/emails"); err == nil {
		list, _ := v.([]any)
		for _, item := range list {
			e, _ := item.(*ordered.Object)
			if jsonTrue(e, "primary") {
				p.email, p.hasEmail = jsonText(e, "email")
				p.emailVerified = jsonTrue(e, "verified")
				break
			}
		}
	}
	return p, nil
}

// Discord is discord() from @tylix/auth: DISCORD_CLIENT_ID and
// DISCORD_CLIENT_SECRET.
func Discord() OAuthProvider {
	return OAuthProvider{ID: "discord", Name: "Discord", Env: "DISCORD",
		AuthorizationURL: "https://discord.com/oauth2/authorize", TokenURL: "https://discord.com/api/oauth2/token",
		Scopes: []string{"identify", "email"},
		profile: func(get OAuthGet) (*oauthProfile, error) {
			u, err := get("https://discord.com/api/users/@me")
			if err != nil {
				return nil, err
			}
			o, _ := u.(*ordered.Object)
			p := &oauthProfile{id: text(u, "id"), name: textOr(u, "global_name", "username"), emailVerified: jsonTrue(o, "verified")}
			p.email, p.hasEmail = emailOf(u, "email")
			return p, nil
		}}
}

// GitLab is gitlab({ baseUrl }) from @tylix/auth: GitLab.com, or your own
// instance's URL. GITLAB_CLIENT_ID and GITLAB_CLIENT_SECRET.
func GitLab(baseURL string) OAuthProvider {
	base := strings.TrimRight(cmpOr(baseURL, "https://gitlab.com"), "/")
	return OAuthProvider{ID: "gitlab", Name: "GitLab", Env: "GITLAB", OIDC: true,
		AuthorizationURL: base + "/oauth/authorize", TokenURL: base + "/oauth/token",
		Scopes:  []string{"openid", "email", "profile"},
		profile: oidcProfile(base+"/oauth/userinfo", true, "name", "nickname")}
}

// Microsoft is microsoft({ tenant }) from @tylix/auth ("common" when
// empty): MICROSOFT_CLIENT_ID and MICROSOFT_CLIENT_SECRET. Its email is
// never taken as verified: Entra ID lets tenant admins set any address
// without checking it ("nOAuth"), so accounts aren't matched by it.
func Microsoft(tenant string) OAuthProvider {
	tenant = cmpOr(tenant, "common")
	return OAuthProvider{ID: "microsoft", Name: "Microsoft", Env: "MICROSOFT", OIDC: true,
		AuthorizationURL: "https://login.microsoftonline.com/" + tenant + "/oauth2/v2.0/authorize",
		TokenURL:         "https://login.microsoftonline.com/" + tenant + "/oauth2/v2.0/token",
		Scopes:           []string{"openid", "email", "profile", "User.Read"},
		profile:          oidcProfile("https://graph.microsoft.com/oidc/userinfo", false, "name")}
}

// providers are Google, GitHub, OIDC and Apple once configured, and the
// app's own.
func (st *authState) providers() []OAuthProvider {
	return slices.Concat(oauthPresets, envProviders(st.env), st.extraProviders)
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
	path := normalizeURLPath(value)
	// "/..//evil.example" is only "//evil.example" once its dots are
	// resolved, and a browser reads that as another site.
	if strings.HasPrefix(path, "//") {
		return fallback
	}
	return path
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
	var preset *OAuthProvider
	for _, p := range st.providers() {
		if p.ID == id {
			preset = &p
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
	p := oauthProvider{OAuthProvider: *preset}
	p.redirectURI = strings.TrimRight(base, "/") + "/api/auth/oauth/" + id + "/callback"
	clientID, okID := st.envSet(p.Env + "_CLIENT_ID")
	clientSecret, okSecret := st.envSet(p.secretEnv())
	if !okID || !okSecret {
		st.log.Warn("[auth] " + p.Name + " sign-in isn't configured. Set " + p.Env + "_CLIENT_ID and " + p.secretEnv() +
			" in .env, and register " + p.redirectURI + " as the callback URL with " + p.Name + ".")
		return nil, "oauth_unavailable"
	}
	p.clientID, p.clientSecret = clientID, clientSecret
	return &p, ""
}

func (st *authState) stateCookieSecure(c *Ctx) bool { return st.production || c.Info.Secure }

func authProviders(c *Ctx) (any, error) {
	st := authOf(c)
	providers := st.providers()
	list := make([]any, 0, len(providers))
	for _, p := range providers {
		_, okID := st.envSet(p.Env + "_CLIENT_ID")
		_, okSecret := st.envSet(p.secretEnv())
		list = append(list, ordered.New("id", p.ID, "name", p.Name, "enabled", okID && okSecret))
	}
	return ordered.New("providers", list), nil
}

func authOAuthStart(c *Ctx) (any, error) {
	st := authOf(c)
	p, code := st.providerFor(c, c.Param("provider"))
	if p == nil {
		return backToLogin(c, code, nil)
	}
	if oerr := p.ready(c.Context()); oerr != nil {
		st.log.Warn("[auth] " + p.Name + " sign-in failed (" + oerr.code + "): " + oerr.message)
		return backToLogin(c, "oauth_failed", nil)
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
		{"scope", strings.Join(p.Scopes, " ")}, {"state", state},
		{"code_challenge", auth.Base64URLEncode(challenge[:])}, {"code_challenge_method", "S256"},
	}
	if p.OIDC {
		n := auth.RandomToken(24)
		nonce = n
		pairs = append(pairs, [2]string{"nonce", n})
	}
	pairs = append(pairs, p.AuthorizationParams...)
	sealed, err := st.sealer.Seal(ordered.New("p", p.ID, "s", state, "v", verifier, "n", nonce,
		"r", safeRedirectPath(returnTo, "/")), "oauth-state", oauthStateTTL)
	if err != nil {
		return nil, err
	}
	cookie := auth.SetCookie(oauthStateCookieName(secure), sealed, "/", int64(oauthStateTTL/time.Second), secure)
	separator := "?"
	if strings.Contains(p.AuthorizationURL, "?") {
		separator = "&"
	}
	return oauthRedirect(c, p.AuthorizationURL+separator+formQuery(pairs), []string{cookie})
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
		st.log.Warn("[auth] " + p.Name + " sign-in failed (" + oerr.code + "): " + oerr.message)
		return backToLogin(c, "oauth_failed", clear)
	}
	user, failure, err := st.userForProfile(ctx, profile)
	if err != nil {
		return nil, err
	}
	if user == nil {
		return backToLogin(c, failure, clear)
	}
	cookies, waiting, err := st.signIn(c, user, p.ID, true)
	if refused := (*signInRefused)(nil); errors.As(err, &refused) {
		st.log.Warn("[auth] " + p.Name + " sign-in refused by OnLogin: " + refused.Error())
		return backToLogin(c, "signin_refused", clear)
	}
	if err != nil {
		return nil, err
	}
	if waiting {
		returnTo = askForCode(returnTo)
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
	if sp, _ := stored.String("p"); sp != p.ID {
		return nil, "", stateMismatch()
	}
	if ss, ok := stored.String("s"); !ok || !auth.TimingSafeEqual(ss, state) {
		return nil, "", stateMismatch()
	}
	if oerr := p.ready(ctx); oerr != nil {
		return nil, "", oerr
	}
	clientSecret := p.clientSecret
	if p.OAuthProvider.clientSecret != nil {
		var err error
		if clientSecret, err = p.OAuthProvider.clientSecret(p.clientID, p.clientSecret); err != nil {
			return nil, "", &oauthError{"bad_private_key", "The private key could not be read."}
		}
	}
	verifier, _ := stored.String("v")
	form := [][2]string{{"grant_type", "authorization_code"}, {"code", code}, {"redirect_uri", p.redirectURI},
		{"code_verifier", verifier}, {"client_id", p.clientID}}
	if clientSecret != "" && !p.basicAuth {
		form = append(form, [2]string{"client_secret", clientSecret})
	}
	unreachable := &oauthError{"token_exchange_failed", "Could not reach the sign-in provider."}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, p.TokenURL, strings.NewReader(formQuery(form)))
	if err != nil {
		return nil, "", unreachable
	}
	if p.basicAuth {
		req.SetBasicAuth(jsstr.EncodeURIComponent(p.clientID), jsstr.EncodeURIComponent(clientSecret))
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
	errGet := errors.New("profile request failed")
	get := func(url string) (any, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("Authorization", "Bearer "+accessToken)
		req.Header.Set("Accept", "application/json")
		req.Header.Set("User-Agent", "@tylix/auth")
		res, err := oauthClient.Do(req)
		if err != nil {
			return nil, err
		}
		if res.StatusCode < 200 || res.StatusCode > 299 {
			res.Body.Close()
			return nil, errGet
		}
		return readJSON(res)
	}
	var claims *ordered.Object
	if p.jwksURL != "" {
		nonce, _ := stored.String("n")
		idToken, _ := obj.String("id_token")
		var oerr *oauthError
		if claims, oerr = p.idTokenClaims(ctx, idToken, nonce); oerr != nil {
			return nil, "", oerr
		}
	}
	var profile *oauthProfile
	if p.claims != nil {
		profile, err = p.claims(p, claims, get)
	} else if p.profile != nil {
		profile, err = p.profile(get)
	} else {
		var custom OAuthProfile
		custom, err = p.Profile(get)
		profile = &oauthProfile{id: custom.ID, email: custom.Email, hasEmail: custom.Email != "",
			emailVerified: custom.EmailVerified, name: custom.Name}
	}
	if err != nil {
		return nil, "", profileFailed
	}
	profile.provider = p.ID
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
	if user != nil {
		if err := st.claim(ctx, user); err != nil {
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
