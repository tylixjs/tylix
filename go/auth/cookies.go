package auth

import "strconv"

// Cookie names and paths, shared with the Node backend so either one can
// read what the other set.
const (
	// AccessTokenCookie holds the access token (a JWT). HttpOnly,
	// SameSite=Lax, Secure in production.
	AccessTokenCookie = "tylix_access_token"
	AccessTokenPath   = "/"

	// RefreshTokenCookie holds "<sessionId>.<secret>". Scoped to /api/auth
	// so it reaches refresh and logout but no other request.
	RefreshTokenCookie = "tylix_refresh_token"
	RefreshTokenPath   = "/api/auth"

	// LegacyRefreshPath is where the refresh cookie lived before; it is
	// expired whenever a new one is set.
	LegacyRefreshPath = "/api/auth/refresh"
)

// SetCookie is a Set-Cookie value, byte for byte what the Node backend
// writes (serializeCookie): name=value; Max-Age; Path; HttpOnly; Secure;
// SameSite=Lax. maxAge is in seconds; 0 leaves Max-Age out (a session
// cookie). Use ExpireCookie to delete a cookie.
func SetCookie(name, value, path string, maxAge int64, secure bool) string {
	out := name + "=" + value
	if maxAge > 0 {
		out += "; Max-Age=" + strconv.FormatInt(maxAge, 10)
	}
	out += "; Path=" + path + "; HttpOnly"
	if secure {
		out += "; Secure"
	}
	return out + "; SameSite=Lax"
}

// ExpireCookie is a Set-Cookie value that deletes the cookie
// (expireCookie).
func ExpireCookie(name, path string, secure bool) string {
	out := name + "=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=" + path + "; HttpOnly"
	if secure {
		out += "; Secure"
	}
	return out + "; SameSite=Lax"
}
