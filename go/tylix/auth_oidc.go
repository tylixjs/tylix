package tylix

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"go.tylix.dev/auth"
	"go.tylix.dev/clock"
	"go.tylix.dev/env"
	"go.tylix.dev/internal/jsstr"
	"go.tylix.dev/ordered"
)

// Any OpenID Connect provider from its issuer URL (Okta, Auth0, Keycloak,
// Entra ID, ...), and Sign in with Apple: oidc() and apple() of
// @tylix/auth, with the settings the generated AuthController reads:
//
//	OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET
//	OIDC_NAME          what the button says ("Single sign-on")
//	OIDC_TRUST_EMAIL   true for a provider that doesn't say whether an
//	                   address is verified and where people can't pick
//	                   their own
//	APPLE_CLIENT_ID (the Services ID), APPLE_TEAM_ID, APPLE_KEY_ID,
//	APPLE_PRIVATE_KEY (the .p8 file's text, \n for line ends)

const (
	oidcKeep    = time.Hour
	oidcRefetch = time.Minute
	appleIssuer = "https://appleid.apple.com"
)

// envProviders are the providers an app has only when they are configured.
func envProviders(e *env.Env) []OAuthProvider {
	var list []OAuthProvider
	if issuer := e.Get("OIDC_ISSUER"); issuer != "" {
		trust := e.Get("OIDC_TRUST_EMAIL") == "true"
		list = append(list, OAuthProvider{ID: "oidc", Name: cmpOr(e.Get("OIDC_NAME"), "Single sign-on"), Env: "OIDC", OIDC: true,
			Scopes: []string{"openid", "email", "profile"}, issuer: issuer, discover: true,
			claims: func(p *oauthProvider, claims *ordered.Object, get OAuthGet) (*oauthProfile, error) {
				return oidcClaims(p, claims, get, trust)
			}})
	}
	if e.Get("APPLE_CLIENT_ID") != "" {
		list = append(list, OAuthProvider{ID: "apple", Name: "Apple", Env: "APPLE", secret: "PRIVATE_KEY", OIDC: true,
			AuthorizationURL: appleIssuer + "/auth/authorize", TokenURL: appleIssuer + "/auth/token",
			Scopes: []string{"name", "email"}, AuthorizationParams: [][2]string{{"response_mode", "form_post"}},
			issuer: appleIssuer, jwksURL: appleIssuer + "/auth/keys",
			clientSecret: func(clientID, privateKey string) (string, error) {
				now := clock.Now().Unix()
				return auth.SignES256JWT(ordered.New("iss", e.Get("APPLE_TEAM_ID"), "iat", now, "exp", now+300, "aud", appleIssuer, "sub", clientID),
					privateKey, e.Get("APPLE_KEY_ID"))
			},
			claims: func(_ *oauthProvider, claims *ordered.Object, _ OAuthGet) (*oauthProfile, error) {
				p := &oauthProfile{id: text(claims, "sub")}
				p.email, p.hasEmail = jsonText(claims, "email")
				// Apple writes it as a boolean or a string.
				verified, _ := claims.Get("email_verified")
				p.emailVerified = verified == true || verified == "true"
				return p, nil
			}})
	}
	return list
}

func oidcClaims(p *oauthProvider, claims *ordered.Object, get OAuthGet, trustEmail bool) (*oauthProfile, error) {
	from := claims
	// Some providers leave the address out of the ID token.
	if email, _ := claims.String("email"); email == "" && p.userinfoURL != "" {
		v, err := get(p.userinfoURL)
		if err != nil {
			return nil, err
		}
		if info, _ := v.(*ordered.Object); info != nil && text(info, "sub") == text(claims, "sub") {
			from = info.Clone()
			for _, k := range claims.Keys() {
				value, _ := claims.Get(k)
				from.Set(k, value)
			}
		}
	}
	profile := &oauthProfile{id: text(claims, "sub"), name: textOr(from, "name", "preferred_username")}
	profile.email, profile.hasEmail = jsonText(from, "email")
	verified, _ := from.Get("email_verified")
	profile.emailVerified = verified == true || (trustEmail && profile.email != "" && verified != false)
	return profile, nil
}

type keptOIDC struct {
	at    time.Time
	value *ordered.Object
}

var oidcCache = struct {
	sync.Mutex
	documents, keys map[string]keptOIDC
}{documents: map[string]keptOIDC{}, keys: map[string]keptOIDC{}}

func oidcURL(value string) error {
	u, err := url.Parse(value)
	if err != nil || u.Host == "" {
		return errors.New("not a URL: " + value)
	}
	local := slices.Contains([]string{"localhost", "127.0.0.1", "::1"}, u.Hostname())
	if u.Scheme != "https" && !(u.Scheme == "http" && local) {
		return errors.New("must use https: " + value)
	}
	return nil
}

func oidcGet(ctx context.Context, address string) (*ordered.Object, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "@tylix/auth")
	res, err := oauthClient.Do(req)
	if err != nil {
		return nil, err
	}
	if res.StatusCode < 200 || res.StatusCode > 299 {
		res.Body.Close()
		return nil, errors.New(address + " answered " + res.Status)
	}
	v, err := readJSON(res)
	if err != nil {
		return nil, err
	}
	if o, ok := v.(*ordered.Object); ok {
		return o, nil
	}
	return nil, errors.New(address + " did not answer a JSON object")
}

// ready learns an oidc provider's endpoints from its discovery document,
// kept for an hour.
func (p *oauthProvider) ready(ctx context.Context) *oauthError {
	if !p.discover {
		return nil
	}
	fail := func(err error) *oauthError {
		return &oauthError{"discovery_failed", "Could not read the sign-in provider's settings (" + err.Error() + ")."}
	}
	if err := oidcURL(p.issuer); err != nil {
		return fail(err)
	}
	oidcCache.Lock()
	kept, found := oidcCache.documents[p.issuer]
	oidcCache.Unlock()
	d := kept.value
	if !found || time.Since(kept.at) > oidcKeep {
		var err error
		if d, err = oidcGet(ctx, strings.TrimSuffix(p.issuer, "/")+"/.well-known/openid-configuration"); err != nil {
			return fail(err)
		}
		if issuer, _ := d.String("issuer"); issuer != p.issuer {
			return fail(errors.New("the discovery document is for " + issuer + ", not " + p.issuer))
		}
		for _, key := range []string{"authorization_endpoint", "token_endpoint", "jwks_uri"} {
			value, _ := d.String(key)
			if err := oidcURL(value); err != nil {
				return fail(err)
			}
		}
		oidcCache.Lock()
		oidcCache.documents[p.issuer] = keptOIDC{time.Now(), d}
		oidcCache.Unlock()
	}
	p.AuthorizationURL, _ = d.String("authorization_endpoint")
	p.TokenURL, _ = d.String("token_endpoint")
	p.jwksURL, _ = d.String("jwks_uri")
	if userinfo, _ := d.String("userinfo_endpoint"); oidcURL(userinfo) == nil {
		p.userinfoURL = userinfo
	}
	// client_secret_post unless the provider only lists basic.
	if v, _ := d.Get("token_endpoint_auth_methods_supported"); v != nil {
		methods, _ := v.([]any)
		p.basicAuth = !slices.Contains(methods, any("client_secret_post")) && slices.Contains(methods, any("client_secret_basic"))
	}
	return nil
}

// idTokenClaims checks the ID token with the provider's keys, fetched again
// (at most once a minute) when it names one we don't have.
func (p *oauthProvider) idTokenClaims(ctx context.Context, token, nonce string) (*ordered.Object, *oauthError) {
	oidcCache.Lock()
	kept, found := oidcCache.keys[p.jwksURL]
	oidcCache.Unlock()
	list := func(o *ordered.Object) []any {
		v, _ := o.Get("keys")
		keys, _ := v.([]any)
		return keys
	}
	age := time.Since(kept.at)
	if !found || age > oidcKeep || (age > oidcRefetch && auth.JWKForToken(list(kept.value), token) == nil) {
		value, err := oidcGet(ctx, p.jwksURL)
		if err != nil {
			return nil, &oauthError{"keys_failed", "Could not load the sign-in provider's keys."}
		}
		kept = keptOIDC{time.Now(), value}
		oidcCache.Lock()
		oidcCache.keys[p.jwksURL] = kept
		oidcCache.Unlock()
	}
	claims, err := auth.VerifyIDToken(token, list(kept.value), auth.IDTokenExpected{Issuer: p.issuer, ClientID: p.clientID, Nonce: nonce, Now: clock.Now().Unix()})
	if err != nil {
		return nil, &oauthError{"invalid_id_token", "The provider's ID token was refused (" + err.Error() + ")."}
	}
	return claims, nil
}

// authOAuthFormCallback: Apple answers with a form. The browser is sent on
// to the callback with a GET, which brings the state cookie (SameSite=Lax
// cookies aren't sent with another site's POST).
func authOAuthFormCallback(c *Ctx) (any, error) {
	raw := c.RawBody()
	form := parseForm(string(raw[:min(len(raw), 16384)]))
	var pairs [][2]string
	for _, key := range []string{"code", "state", "error"} {
		if form[key] != "" {
			pairs = append(pairs, [2]string{key, form[key]})
		}
	}
	return Redirect(303, "/api/auth/oauth/"+jsstr.EncodeURIComponent(c.Param("provider"))+"/callback?"+formQuery(pairs)), nil
}
