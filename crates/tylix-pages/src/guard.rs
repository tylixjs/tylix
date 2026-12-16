//! The server's check of a page's `permissions` block on client navigation
//! (contract/pages/guards.md). A navigation fetch (`X-Tylix-Navigation`)
//! for a page with a `permissions` block, in an app with roles and
//! permissions, is checked against the visitor's `GET /api/me` before the
//! page is sent:
//!
//! - not signed in (`/api/me` answers 401): 401
//!   `{ error, guard: "login", redirect: "/login?next=…" }`;
//! - signed in without every permission: 403
//!   `{ error, guard: "forbidden", required: [...] }`;
//! - the check itself failed: 500 `{ error }`.
//!
//! The `access` snapshot `/api/me` carries is checked by the rules the
//! browser uses (`can()`), so both always agree.

use serde_json::{Value, json};

/// Where a visitor who isn't signed in is sent.
pub const LOGIN_PATH: &str = "/login";

/// What `/api/me` answered, as the guard reads it.
#[derive(Debug, Clone, PartialEq)]
pub enum Session {
    /// 200 with the user (and its `access`).
    User(Value),
    /// 401: not signed in, or the access token expired.
    SignedOut,
    /// Anything else: the check can't be made.
    Unknown,
}

/// The guard's verdict: `None` sends the page.
pub fn check(session: &Session, required: &[String], url: &str) -> Option<(u16, Value)> {
    if required.is_empty() {
        return None;
    }
    match session {
        Session::SignedOut => Some((
            401,
            json!({
                "error": "Not authenticated.",
                "guard": "login",
                "redirect": format!("{LOGIN_PATH}?next={}", tylix_router::encode_uri_component(url)),
            }),
        )),
        Session::Unknown => Some((500, json!({ "error": "Couldn't check your access." }))),
        Session::User(user) => {
            let access = user.get("access");
            if required.iter().all(|p| allows(access, p)) {
                None
            } else {
                Some((
                    403,
                    json!({ "error": "You don't have access to this page.", "guard": "forbidden", "required": required }),
                ))
            }
        }
    }
}

/// An `access` snapshot allows `permission`: a super admin always, a
/// denied grant never, else any permission grant that covers it.
pub fn allows(access: Option<&Value>, permission: &str) -> bool {
    let Some(access) = access.filter(|a| a.is_object()) else {
        return false;
    };
    if access.get("superAdmin") == Some(&Value::Bool(true)) {
        return true;
    }
    let grants = |key: &str| -> Vec<&str> {
        access
            .get(key)
            .and_then(Value::as_array)
            .map(|list| list.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default()
    };
    if grants("denied").iter().any(|d| matches(d, permission)) {
        return false;
    }
    grants("permissions").iter().any(|p| matches(p, permission))
}

/// `grant` covers `requested`: `*` is everything; a trailing `*` covers one
/// or more segments, a `*` elsewhere exactly one; `a,b` is either. The
/// rules of `@tylix/permissions` (and `tylix::permissions::matches`).
pub fn matches(grant: &str, requested: &str) -> bool {
    if grant == requested || grant == "*" {
        return true;
    }
    let g: Vec<&str> = grant.split('.').collect();
    let r: Vec<&str> = requested.split('.').collect();
    for (i, seg) in g.iter().enumerate() {
        let last = i == g.len() - 1;
        if *seg == "*" {
            if i >= r.len() {
                return false;
            }
            if last {
                return true;
            }
            if r[i].is_empty() {
                return false;
            }
            continue;
        }
        if i >= r.len() {
            return false;
        }
        if seg.contains(',') {
            if !seg.split(',').map(str::trim).any(|s| s == r[i]) {
                return false;
            }
        } else if *seg != r[i] {
            return false;
        }
    }
    g.len() == r.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn verdicts() {
        assert_eq!(check(&Session::SignedOut, &[], "/a"), None);
        let (status, body) = check(&Session::SignedOut, &req(&["posts.edit"]), "/admin?tab=2").unwrap();
        assert_eq!(status, 401);
        assert_eq!(body["redirect"], "/login?next=%2Fadmin%3Ftab%3D2");
        assert_eq!(check(&Session::Unknown, &req(&["a"]), "/").unwrap().0, 500);
        let ann =
            Session::User(json!({ "id": 1, "access": { "permissions": ["posts.*"], "denied": ["posts.delete"] } }));
        assert_eq!(check(&ann, &req(&["posts.create"]), "/"), None);
        let (status, body) = check(&ann, &req(&["posts.create", "posts.delete"]), "/").unwrap();
        assert_eq!(status, 403);
        assert_eq!(body["required"], json!(["posts.create", "posts.delete"]));
        let admin = Session::User(json!({ "id": 2, "access": { "superAdmin": true } }));
        assert_eq!(check(&admin, &req(&["anything"]), "/"), None);
        let bare = Session::User(json!({ "id": 3 }));
        assert_eq!(check(&bare, &req(&["posts.create"]), "/").unwrap().0, 403);
    }

    #[test]
    fn wildcards() {
        assert!(matches("*", "a.b"));
        assert!(matches("posts.*", "posts.edit.own"));
        assert!(!matches("posts.*", "posts"));
        assert!(matches("*.view", "users.view"));
        assert!(matches("posts.edit,delete", "posts.delete"));
        assert!(!matches("posts.edit", "posts.edit.own"));
    }
}
