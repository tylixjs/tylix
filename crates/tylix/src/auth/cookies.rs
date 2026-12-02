//! The auth cookies, read and written byte for byte as `@tylix/auth`
//! (`parseCookieHeaderAll`, `serializeCookie`, `expireCookie`) does for the
//! generated AuthController: fixed names, no `__Host-` prefix, the refresh
//! cookie on `/api/auth` (and the old `/api/auth/refresh` path expired).

use axum::http::HeaderMap;
use tylix_auth::cookies::{ACCESS_TOKEN_COOKIE, LEGACY_REFRESH_PATH, REFRESH_TOKEN_COOKIE, REFRESH_TOKEN_PATH};
use tylix_pages::decode_uri_component;

pub(crate) const ACCESS: &str = ACCESS_TOKEN_COOKIE;
pub(crate) const REFRESH: &str = REFRESH_TOKEN_COOKIE;

const EPOCH: &str = "Thu, 01 Jan 1970 00:00:00 GMT";

fn is_token(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

/// Every value of cookie `name` in the request, in header order (a name
/// can repeat: another path, or a cookie planted by a sibling subdomain).
pub(crate) fn all_values(headers: &HeaderMap, name: &str) -> Vec<String> {
    let mut out = Vec::new();
    for header in headers.get_all("cookie") {
        let Ok(header) = header.to_str() else { continue };
        for pair in header.split(';') {
            let Some((key, value)) = pair.split_once('=') else {
                continue;
            };
            let key = key.trim();
            if key != name || !is_token(key) {
                continue;
            }
            let mut value = value.trim();
            if value.len() >= 2 && value.starts_with('"') && value.ends_with('"') {
                value = &value[1..value.len() - 1];
            }
            out.push(decode_uri_component(value).unwrap_or_else(|_| value.to_string()));
        }
    }
    out
}

/// `req.cookies[name]` in a Tylix route: the last value wins.
pub(crate) fn last_value(headers: &HeaderMap, name: &str) -> Option<String> {
    all_values(headers, name).pop()
}

fn serialize(name: &str, value: &str, path: &str, max_age: Option<i64>, secure: bool, priority: bool) -> String {
    let mut out = format!("{name}={value}");
    if let Some(age) = max_age {
        out.push_str(&format!("; Max-Age={}", age.max(0)));
        if value.is_empty() && age == 0 {
            out.push_str(&format!("; Expires={EPOCH}"));
        }
    }
    out.push_str(&format!("; Path={path}; HttpOnly"));
    if secure {
        out.push_str("; Secure");
    }
    out.push_str("; SameSite=Lax");
    if priority {
        out.push_str("; Priority=High");
    }
    out
}

/// Which `Secure` flag the cookies get: always in production, else when
/// the request came over HTTPS.
#[derive(Debug, Clone, Copy)]
pub(crate) struct CookieNames {
    pub secure: bool,
}

impl CookieNames {
    /// The access token; `max_age: None` ends it with the browser session.
    pub fn access(&self, token: &str, max_age: Option<i64>) -> String {
        serialize(ACCESS, token, "/", max_age, self.secure, false)
    }

    pub fn refresh(&self, token: &str, max_age: Option<i64>) -> String {
        serialize(REFRESH, token, REFRESH_TOKEN_PATH, max_age, self.secure, true)
    }

    pub fn expire_legacy_refresh(&self) -> String {
        serialize(REFRESH, "", LEGACY_REFRESH_PATH, Some(0), self.secure, false)
    }

    pub fn clear(&self) -> Vec<String> {
        vec![
            serialize(ACCESS, "", "/", Some(0), self.secure, false),
            serialize(REFRESH, "", REFRESH_TOKEN_PATH, Some(0), self.secure, false),
            self.expire_legacy_refresh(),
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_what_node_writes() {
        let names = CookieNames { secure: true };
        assert_eq!(
            names.refresh("a.b", Some(2_592_000)),
            "tylix_refresh_token=a.b; Max-Age=2592000; Path=/api/auth; HttpOnly; Secure; SameSite=Lax; Priority=High"
        );
        assert_eq!(
            names.access("t", None),
            "tylix_access_token=t; Path=/; HttpOnly; Secure; SameSite=Lax"
        );
        assert_eq!(
            CookieNames { secure: false }.clear()[2],
            "tylix_refresh_token=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/api/auth/refresh; HttpOnly; SameSite=Lax"
        );
    }

    #[test]
    fn reads_every_value() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "cookie",
            "a=1; tylix_refresh_token=\"x.y\"; tylix_refresh_token=p%2Eq"
                .parse()
                .unwrap(),
        );
        assert_eq!(all_values(&headers, REFRESH), ["x.y", "p.q"]);
        assert_eq!(last_value(&headers, REFRESH).as_deref(), Some("p.q"));
    }
}
