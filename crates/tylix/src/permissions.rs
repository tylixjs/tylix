//! Roles and permissions (`tylix make:permissions`) for the Rust backend:
//! the same tables, wildcards, denies, inheritance, teams and expiring
//! assignments as `@tylix/permissions`, so a role given in Node's admin
//! page applies to Rust routes at once.
//!
//! - `GET /api/me` carries the user's `access` (`{ roles, permissions,
//!   denied, superAdmin }`) for `can()` / `hasRole()` in the browser, as
//!   Node's `withAccess` does.
//! - A route can require a permission:
//!   `r.post("/api/posts", store).permission("posts.create")`.
//! - A handler can check: `ctx.can(&user, "posts.publish").await?`,
//!   `ctx.authorize(&user, "posts.delete").await?` (403 when not allowed).
//!
//! `superAdmin` and `defaultRoles` come from `app/permissions` (resolved
//! by `tylix build` into `.tylix/config.json`). Resource rules written in
//! JavaScript don't run in Rust: register Rust ones with
//! [`Permissions::rule`].

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Arc;

use serde::Serialize;
use serde_json::Value;
use tylix_core::time::{ms_from_iso, now_ms};
use tylix_db::{Db, DbError, Direction, Row};

/// What a subject may do, as the browser receives it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Access {
    pub roles: Vec<String>,
    pub permissions: Vec<String>,
    pub denied: Vec<String>,
    #[serde(rename = "superAdmin")]
    pub super_admin: bool,
}

impl Access {
    /// `allows()`: a super admin may do anything; a matching deny beats
    /// any allow.
    pub fn allows(&self, permission: &str) -> bool {
        if self.super_admin {
            return true;
        }
        if self.denied.iter().any(|d| matches(d, permission)) {
            return false;
        }
        self.permissions.iter().any(|p| matches(p, permission))
    }

    pub fn has_role(&self, role: &str) -> bool {
        self.roles.iter().any(|r| r == role)
    }
}

/// `matches(grant, requested)`: `*` is everything; a trailing `*` covers
/// one or more segments, a `*` elsewhere exactly one; `a,b` is either.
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

/// A resource rule: given the subject's access, whether its stored
/// permissions grant it, the user (`{ id }` / `{ userId }`) and the
/// resource, may it go ahead?
pub type Rule = Arc<dyn Fn(&RuleInput<'_>) -> bool + Send + Sync>;

pub struct RuleInput<'a> {
    pub user: &'a Value,
    pub resource: &'a Value,
    pub granted: bool,
    pub access: &'a Access,
}

/// The app's roles and permissions.
#[derive(Clone)]
pub struct Permissions {
    db: Db,
    super_admin: Vec<String>,
    default_roles: Vec<String>,
    subject_type: String,
    rules: HashMap<String, Rule>,
}

impl std::fmt::Debug for Permissions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Permissions")
            .field("super_admin", &self.super_admin)
            .field("default_roles", &self.default_roles)
            .finish_non_exhaustive()
    }
}

fn strings(value: Option<&Value>) -> Vec<String> {
    match value {
        Some(Value::String(s)) => vec![s.clone()],
        Some(Value::Array(items)) => items.iter().filter_map(|v| v.as_str().map(str::to_string)).collect(),
        _ => Vec::new(),
    }
}

fn text(row: &Row, key: &str) -> Option<String> {
    match row.get(key) {
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}

// An assignment counts when it hasn't expired, and is either global or
// for the team asked about.
fn active(row: &Row, team: Option<&str>, now: i64) -> bool {
    let expired = match row.get("expires_at") {
        Some(Value::String(s)) if !s.is_empty() => ms_from_iso(s).is_some_and(|t| t <= now),
        Some(Value::Number(n)) => n.as_i64().is_some_and(|t| t <= now),
        _ => false,
    };
    let scope = text(row, "team");
    !expired && (scope.is_none() || (team.is_some() && scope.as_deref() == team))
}

/// The id of a subject: a user row, `req.user` (`{ userId }`), or an id.
pub fn subject_id(subject: &Value) -> Option<String> {
    match subject {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Object(o) => ["id", "userId", "sub", "_id"]
            .iter()
            .find_map(|k| o.get(*k).filter(|v| !v.is_null()))
            .and_then(|v| match v {
                Value::String(s) => Some(s.clone()),
                Value::Number(n) => Some(n.to_string()),
                _ => None,
            }),
        _ => None,
    }
}

impl Permissions {
    /// Roles and permissions over the app's tables. `config` is
    /// `{ superAdmin, defaultRoles }` (from `.tylix/config.json`).
    pub fn new(db: Db, config: Option<&Value>) -> Self {
        Self {
            db,
            super_admin: strings(config.and_then(|c| c.get("superAdmin"))),
            default_roles: strings(config.and_then(|c| c.get("defaultRoles"))),
            subject_type: "user".into(),
            rules: HashMap::new(),
        }
    }

    /// A rule for checks with a resource:
    /// `.rule("posts.update", |c| c.granted || c.resource["user_id"] == c.user["id"])`.
    pub fn rule(mut self, permission: &str, rule: impl Fn(&RuleInput<'_>) -> bool + Send + Sync + 'static) -> Self {
        self.rules.insert(permission.to_string(), Arc::new(rule));
        self
    }

    /// Whether the app has the permission tables (`tylix make:permissions`
    /// and `tylix migrate`).
    pub async fn installed(&self) -> Result<bool, DbError> {
        self.db.has_table("model_has_roles").await
    }

    /// The access snapshot of a subject (for `team`, or global).
    pub async fn access(&self, subject: &Value, team: Option<&str>) -> Result<Access, DbError> {
        let Some(id) = subject_id(subject) else {
            return Ok(Access::default());
        };
        let db = &self.db;
        let roles = db.table("roles").order_by("name", Direction::Asc).get().await?;
        let grants = db.table("role_has_permissions").get().await?;
        let inherits = db.table("role_inherits").get().await?;
        let assigned = db
            .table("model_has_roles")
            .where_eq("subject_type", self.subject_type.clone())
            .where_eq("subject_id", id.clone())
            .get()
            .await?;
        let direct = db
            .table("model_has_permissions")
            .where_eq("subject_type", self.subject_type.clone())
            .where_eq("subject_id", id)
            .get()
            .await?;

        let known: HashSet<String> = roles.iter().filter_map(|r| text(r, "name")).collect();
        let mut parents: HashMap<String, Vec<String>> = HashMap::new();
        for row in &inherits {
            if let (Some(role), Some(parent)) = (text(row, "role"), text(row, "parent")) {
                parents.entry(role).or_default().push(parent);
            }
        }
        let now = now_ms();
        let mut stack: Vec<String> = self.default_roles.clone();
        stack.extend(
            assigned
                .iter()
                .filter(|r| active(r, team, now))
                .filter_map(|r| text(r, "role")),
        );
        let mut seen: BTreeSet<String> = BTreeSet::new();
        while let Some(name) = stack.pop() {
            if seen.contains(&name) || !known.contains(&name) {
                continue;
            }
            stack.extend(parents.get(&name).cloned().unwrap_or_default());
            seen.insert(name);
        }
        let mut allowed = BTreeSet::new();
        let mut denied = BTreeSet::new();
        for row in &grants {
            let (Some(role), Some(permission)) = (text(row, "role"), text(row, "permission")) else {
                continue;
            };
            if !seen.contains(&role) {
                continue;
            }
            match permission.strip_prefix('!') {
                Some(deny) => denied.insert(deny.to_string()),
                None => allowed.insert(permission),
            };
        }
        for row in direct.iter().filter(|r| active(r, team, now)) {
            let Some(name) = text(row, "permission") else { continue };
            if text(row, "effect").as_deref() == Some("deny") {
                denied.insert(name);
            } else {
                allowed.insert(name);
            }
        }
        let roles: Vec<String> = seen.into_iter().collect();
        let super_admin = self.super_admin.iter().any(|s| roles.contains(s));
        Ok(Access {
            roles,
            permissions: allowed.into_iter().collect(),
            denied: denied.into_iter().collect(),
            super_admin,
        })
    }

    /// `permissions.can(user, permission, resource?)`.
    pub async fn can(&self, user: &Value, permission: &str, resource: Option<&Value>) -> Result<bool, DbError> {
        let access = self.access(user, None).await?;
        if access.super_admin {
            return Ok(true);
        }
        let granted = access.allows(permission);
        match (self.rules.get(permission), resource) {
            (Some(rule), Some(resource)) => Ok(rule(&RuleInput {
                user,
                resource,
                granted,
                access: &access,
            })),
            _ => Ok(granted),
        }
    }

    pub async fn has_role(&self, user: &Value, role: &str) -> Result<bool, DbError> {
        let access = self.access(user, None).await?;
        Ok(access.has_role(role) || access.super_admin)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tylix_db::row;

    #[test]
    fn wildcards_like_match_js() {
        assert!(matches("posts.*", "posts.edit"));
        assert!(matches("posts.*", "posts.edit.own"));
        assert!(!matches("posts.*", "posts"));
        assert!(matches("posts.*.own", "posts.edit.own"));
        assert!(!matches("posts.*.own", "posts.edit.all"));
        assert!(matches("posts.edit,delete", "posts.delete"));
        assert!(!matches("posts.edit,delete", "posts.view"));
        assert!(matches("*", "anything.at.all"));
        assert!(!matches("posts.edit", "posts.edit.own"));
    }

    #[tokio::test]
    async fn snapshots_from_the_tables() {
        let db = Db::sqlite(std::path::Path::new(":memory:")).unwrap();
        for sql in [
            "CREATE TABLE roles (id INTEGER PRIMARY KEY, name TEXT, description TEXT, created_at TEXT, updated_at TEXT)",
            "CREATE TABLE permissions (id INTEGER PRIMARY KEY, name TEXT, description TEXT, created_at TEXT, updated_at TEXT)",
            "CREATE TABLE role_has_permissions (id INTEGER PRIMARY KEY, role TEXT, permission TEXT)",
            "CREATE TABLE role_inherits (id INTEGER PRIMARY KEY, role TEXT, parent TEXT)",
            "CREATE TABLE model_has_roles (id INTEGER PRIMARY KEY, subject_type TEXT, subject_id TEXT, role TEXT, team TEXT, expires_at TEXT)",
            "CREATE TABLE model_has_permissions (id INTEGER PRIMARY KEY, subject_type TEXT, subject_id TEXT, permission TEXT, effect TEXT, team TEXT, expires_at TEXT)",
        ] {
            db.run(sql, &[]).await.unwrap();
        }
        for name in ["member", "editor", "admin", "super-admin"] {
            db.table("roles").insert(row! { "name" => name }).await.unwrap();
        }
        for (role, perm) in [
            ("member", "posts.view"),
            ("editor", "posts.*"),
            ("editor", "!posts.delete"),
            ("admin", "users.*"),
        ] {
            db.table("role_has_permissions")
                .insert(row! { "role" => role, "permission" => perm })
                .await
                .unwrap();
        }
        db.table("role_inherits")
            .insert(row! { "role" => "editor", "parent" => "member" })
            .await
            .unwrap();
        let assign = |role: &str, team: Value, expires: Value| {
            row! { "subject_type" => "user", "subject_id" => "7", "role" => role, "team" => team, "expires_at" => expires }
        };
        db.table("model_has_roles")
            .insert(assign("editor", Value::Null, Value::Null))
            .await
            .unwrap();
        db.table("model_has_roles")
            .insert(assign("admin", json!("t1"), Value::Null))
            .await
            .unwrap();
        db.table("model_has_roles")
            .insert(assign("super-admin", Value::Null, json!("2000-01-01T00:00:00.000Z")))
            .await
            .unwrap();
        let p = Permissions::new(
            db,
            Some(&json!({ "superAdmin": "super-admin", "defaultRoles": ["member"] })),
        );
        let access = p.access(&json!({ "id": 7 }), None).await.unwrap();
        assert_eq!(
            access,
            Access {
                roles: vec!["editor".into(), "member".into()],
                permissions: vec!["posts.*".into(), "posts.view".into()],
                denied: vec!["posts.delete".into()],
                super_admin: false,
            }
        );
        assert!(access.allows("posts.edit"));
        assert!(!access.allows("posts.delete"), "a deny beats an allow");
        assert!(!access.allows("users.view"), "admin is only for team t1");
        let team = p.access(&json!(7), Some("t1")).await.unwrap();
        assert!(team.allows("users.view"));
        assert_eq!(serde_json::to_value(&access).unwrap()["superAdmin"], json!(false));
        let guest = p.access(&json!({ "id": 99 }), None).await.unwrap();
        assert_eq!(guest.roles, ["member"], "default roles");
    }
}
