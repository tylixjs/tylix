//! Cookie names and paths, shared with the Node backend so either one can
//! read what the other set.

/// The access token (a JWT). HttpOnly, SameSite=Lax, Secure in production.
pub const ACCESS_TOKEN_COOKIE: &str = "tylix_access_token";
pub const ACCESS_TOKEN_PATH: &str = "/";

/// The refresh token (`<sessionId>.<secret>`). Scoped to /api/auth so it
/// reaches refresh and logout but no other request.
pub const REFRESH_TOKEN_COOKIE: &str = "tylix_refresh_token";
pub const REFRESH_TOKEN_PATH: &str = "/api/auth";

/// Where the refresh cookie lived before; it is expired whenever a new one
/// is set.
pub const LEGACY_REFRESH_PATH: &str = "/api/auth/refresh";

/// A `Set-Cookie` value, byte for byte what the Node backend writes
/// (`serializeCookie`): `name=value; Max-Age; Expires; Path; HttpOnly;
/// Secure; SameSite=Lax`.
pub fn set_cookie(name: &str, value: &str, path: &str, max_age: Option<u64>, secure: bool) -> String {
    let mut out = format!("{name}={value}");
    if let Some(age) = max_age {
        out.push_str(&format!("; Max-Age={age}"));
    }
    out.push_str(&format!("; Path={path}; HttpOnly"));
    if secure {
        out.push_str("; Secure");
    }
    out.push_str("; SameSite=Lax");
    out
}

/// A `Set-Cookie` value that deletes the cookie (`expireCookie`).
pub fn expire_cookie(name: &str, path: &str, secure: bool) -> String {
    let mut out = format!("{name}=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path={path}; HttpOnly");
    if secure {
        out.push_str("; Secure");
    }
    out.push_str("; SameSite=Lax");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_node_serializer() {
        assert_eq!(
            set_cookie(ACCESS_TOKEN_COOKIE, "abc", "/", Some(900), true),
            "tylix_access_token=abc; Max-Age=900; Path=/; HttpOnly; Secure; SameSite=Lax"
        );
        assert_eq!(
            expire_cookie(REFRESH_TOKEN_COOKIE, REFRESH_TOKEN_PATH, false),
            "tylix_refresh_token=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/api/auth; HttpOnly; SameSite=Lax"
        );
    }
}
