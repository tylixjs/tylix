//! Server-side sessions, as `createAuth()` + `modelAdapter(AuthSession)`
//! in `@tylix/auth` run them for the generated AuthController, over the
//! same `auth_sessions` table. A session made by either backend refreshes,
//! lists and ends on the other.
//!
//! A login stores a session and sets two cookies: a short-lived access
//! JWT, and `"<sessionId>.<secret>"` for refreshing, of which only an HMAC
//! is stored. Every refresh rotates the secret; replaying an old one after
//! the 30-second grace (parallel tabs) ends the session.

use axum::http::HeaderMap;
use serde_json::{Map, Value, json};
use tylix_auth::refresh::{RefreshMatch, hash_refresh_token, match_refresh_token};
use tylix_auth::{Keyring, SignOptions, TokenSigner, VerifyOptions, random_token};
use tylix_core::time::{iso_from_ms, ms_from_iso, now_ms};
use tylix_db::{Db, DbError, Row, row};

use super::cookies::{self, CookieNames};

pub(crate) const TABLE: &str = "auth_sessions";

/// The settings the generated AuthController passes to `createAuth()`.
#[derive(Debug, Clone)]
pub struct SessionSettings {
    pub access_ttl_seconds: u64,
    pub session_ttl_ms: i64,
    pub short_session_ttl_ms: i64,
    pub idle_timeout_ms: i64,
    pub rotation_grace_ms: i64,
}

impl Default for SessionSettings {
    fn default() -> Self {
        Self {
            access_ttl_seconds: 15 * 60,
            session_ttl_ms: 30 * 86_400_000,
            short_session_ttl_ms: 86_400_000,
            idle_timeout_ms: 14 * 86_400_000,
            rotation_grace_ms: 30_000,
        }
    }
}

/// One session, as `modelAdapter` reads a row.
#[derive(Debug, Clone)]
pub struct Session {
    pub id: String,
    pub user_id: Value,
    pub token_hash: Option<String>,
    pub prev_token_hash: Option<String>,
    pub rotated_at: Option<i64>,
    pub created_at: i64,
    pub last_used_at: Option<i64>,
    pub expires_at: Option<i64>,
    pub idle_expires_at: Option<i64>,
    pub persistent: bool,
    pub ip: Option<String>,
    pub user_agent: Option<String>,
}

pub(crate) fn text(row: &Row, key: &str) -> Option<String> {
    match row.get(key) {
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}

pub(crate) fn time(row: &Row, key: &str) -> Option<i64> {
    match row.get(key) {
        Some(Value::String(s)) if !s.is_empty() => ms_from_iso(s),
        Some(Value::Number(n)) => n.as_i64(),
        _ => None,
    }
}

/// `String(value)` in JavaScript, for comparing user ids stored as
/// numbers or text.
pub(crate) fn js_string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        other => other.to_string(),
    }
}

impl Session {
    fn from_row(row: &Row) -> Option<Self> {
        Some(Self {
            id: text(row, "sid")?,
            user_id: row.get("user_id").cloned().unwrap_or(Value::Null),
            token_hash: text(row, "token_hash"),
            prev_token_hash: text(row, "prev_token_hash"),
            rotated_at: time(row, "rotated_at"),
            created_at: time(row, "created_at").unwrap_or_else(now_ms),
            last_used_at: time(row, "last_used_at"),
            expires_at: time(row, "expires_at"),
            idle_expires_at: time(row, "idle_expires_at"),
            persistent: matches!(row.get("persistent"), Some(v) if *v == json!(true) || *v == json!(1) || *v == json!("1") || *v == json!("true")),
            ip: text(row, "ip"),
            user_agent: text(row, "user_agent"),
        })
    }

    /// Past its absolute lifetime or its idle timeout. (A missing expiry
    /// counts as expired, as `null <= now` is true in JavaScript.)
    pub fn is_expired(&self, now: i64) -> bool {
        self.expires_at.unwrap_or(0) <= now || self.idle_expires_at.is_some_and(|t| t <= now)
    }

    fn matches(&self, keyring: &Keyring, id: &str, secret: &str) -> RefreshMatch {
        match_refresh_token(
            keyring,
            &format!("{id}.{secret}"),
            self.token_hash.as_deref(),
            self.prev_token_hash.as_deref(),
        )
    }
}

/// The request facts sessions need.
#[derive(Debug, Clone)]
pub struct RequestMeta<'a> {
    pub headers: &'a HeaderMap,
    pub ip: &'a str,
    /// HTTPS (directly or through a trusted proxy), for cookie `Secure`.
    pub secure: bool,
}

/// What a refresh came to.
#[derive(Debug)]
pub struct Refreshed {
    pub ok: bool,
    pub cookies: Vec<String>,
}

fn is_session_id(s: &str) -> bool {
    s.len() == 22 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn is_secret(s: &str) -> bool {
    s.len() == 43 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Sessions over the app's database.
#[derive(Debug, Clone)]
pub struct Sessions {
    db: Db,
    signer: TokenSigner,
    settings: SessionSettings,
    production: bool,
}

impl Sessions {
    pub fn new(db: Db, signer: TokenSigner, settings: SessionSettings, production: bool) -> Self {
        Self {
            db,
            signer,
            settings,
            production,
        }
    }

    pub fn signer(&self) -> &TokenSigner {
        &self.signer
    }

    fn keyring(&self) -> &Keyring {
        self.signer.keyring()
    }

    fn names(&self, meta: &RequestMeta) -> CookieNames {
        CookieNames {
            secure: self.production || meta.secure,
        }
    }

    fn hash(&self, id: &str, value: &str) -> String {
        hash_refresh_token(self.keyring(), &format!("{id}.{value}"), 0)
    }

    // ---- the table (modelAdapter) ----

    pub async fn get(&self, id: &str) -> Result<Option<Session>, DbError> {
        if id.is_empty() {
            return Ok(None);
        }
        let row = self.db.table(TABLE).where_eq("sid", id).first().await?;
        Ok(row.as_ref().and_then(Session::from_row))
    }

    async fn delete(&self, id: &str) -> Result<(), DbError> {
        self.db.table(TABLE).where_eq("sid", id).delete().await.map(|_| ())
    }

    // ---- refresh cookies ----

    fn refresh_candidates(&self, headers: &HeaderMap) -> Vec<(String, String)> {
        cookies::all_values(headers, cookies::REFRESH)
            .into_iter()
            .filter_map(|value| {
                let (id, secret) = value.split_once('.')?;
                (is_session_id(id) && is_secret(secret)).then(|| (id.to_string(), secret.to_string()))
            })
            .collect()
    }

    fn access_token(&self, session: &Session) -> String {
        let mut claims = Map::new();
        // The controller's claims(): req.user.userId in every handler.
        claims.insert("userId".into(), session.user_id.clone());
        claims.insert("sid".into(), json!(session.id));
        claims.insert("uid".into(), session.user_id.clone());
        let mut options = SignOptions::access(self.settings.access_ttl_seconds);
        options.subject = Some(js_string(&session.user_id));
        self.signer.sign(claims, &options)
    }

    fn session_cookies(
        &self,
        meta: &RequestMeta,
        session: &Session,
        access: &str,
        refresh: Option<&str>,
    ) -> Vec<String> {
        let names = self.names(meta);
        let mut out = vec![names.access(
            access,
            session.persistent.then_some(self.settings.access_ttl_seconds as i64),
        )];
        if let Some(refresh) = refresh {
            let max_age = session
                .persistent
                .then(|| ((session.expires_at.unwrap_or(0) - now_ms()) / 1000).max(0));
            out.push(names.refresh(refresh, max_age));
            out.push(names.expire_legacy_refresh());
        }
        out
    }

    /// Cookies that sign the browser out.
    pub fn clear_cookies(&self, meta: &RequestMeta) -> Vec<String> {
        self.names(meta).clear()
    }

    /// Starts a session for `user_id` and returns its cookies. Whatever
    /// session this browser had is ended first (no fixation).
    pub async fn sign_in(
        &self,
        meta: &RequestMeta<'_>,
        user_id: Value,
        persistent: bool,
    ) -> Result<Vec<String>, DbError> {
        for (id, secret) in self.refresh_candidates(meta.headers) {
            if let Some(existing) = self.get(&id).await?
                && existing.matches(self.keyring(), &id, &secret) != RefreshMatch::None
            {
                self.delete(&existing.id).await?;
            }
        }
        let now = now_ms();
        let id = random_token(16);
        let value = random_token(32);
        let expires_at = now
            + if persistent {
                self.settings.session_ttl_ms
            } else {
                self.settings.short_session_ttl_ms
            };
        let user_agent = meta
            .headers
            .get("user-agent")
            .and_then(|v| v.to_str().ok())
            .map(|ua| truncate_utf16(ua, 512))
            .filter(|ua| !ua.is_empty());
        let session = Session {
            id: id.clone(),
            user_id: user_id.clone(),
            token_hash: Some(self.hash(&id, &value)),
            prev_token_hash: None,
            rotated_at: None,
            created_at: now,
            last_used_at: Some(now),
            expires_at: Some(expires_at),
            idle_expires_at: Some((now + self.settings.idle_timeout_ms).min(expires_at)),
            persistent,
            ip: Some(meta.ip.to_string()),
            user_agent,
        };
        let iso = |t: Option<i64>| t.map_or(Value::Null, |t| Value::from(iso_from_ms(t)));
        self.db
            .table(TABLE)
            .create(row! {
                "sid" => session.id.clone(),
                "user_id" => user_id,
                "token_hash" => session.token_hash.clone(),
                "prev_token_hash" => Value::Null,
                "rotated_at" => Value::Null,
                "last_used_at" => iso(session.last_used_at),
                "expires_at" => iso(session.expires_at),
                "idle_expires_at" => iso(session.idle_expires_at),
                "persistent" => i64::from(persistent),
                "ip" => session.ip.clone(),
                "user_agent" => session.user_agent.clone(),
                "data" => Value::Null,
            })
            .await?;
        let access = self.access_token(&session);
        Ok(self.session_cookies(meta, &session, &access, Some(&format!("{id}.{value}"))))
    }

    /// Rotates the refresh token and issues a new access token.
    pub async fn refresh(&self, meta: &RequestMeta<'_>) -> Result<Refreshed, DbError> {
        let denied = |reason: &str| {
            tracing::debug!("refresh denied: {reason}");
            Ok(Refreshed {
                ok: false,
                cookies: self.clear_cookies(meta),
            })
        };
        let candidates = self.refresh_candidates(meta.headers);
        if candidates.is_empty() {
            return denied("missing");
        }
        for (id, secret) in candidates {
            let Some(mut session) = self.get(&id).await? else {
                continue;
            };
            let now = now_ms();
            if session.is_expired(now) {
                self.delete(&session.id).await?;
                return denied("expired");
            }
            let mut found = session.matches(self.keyring(), &id, &secret);
            if found == RefreshMatch::None {
                continue;
            }
            if found == RefreshMatch::Current {
                let value = random_token(32);
                let token_hash = self.hash(&session.id, &value);
                let idle = (now + self.settings.idle_timeout_ms).min(session.expires_at.unwrap_or(0));
                let swapped = self
                    .db
                    .table(TABLE)
                    .where_eq("sid", session.id.clone())
                    .where_eq("token_hash", session.token_hash.clone())
                    .touch_update(row! {
                        "token_hash" => token_hash.clone(),
                        "prev_token_hash" => session.token_hash.clone(),
                        "rotated_at" => iso_from_ms(now),
                        "last_used_at" => iso_from_ms(now),
                        "idle_expires_at" => iso_from_ms(idle),
                    })
                    .await?
                    == 1;
                if swapped {
                    session.prev_token_hash = session.token_hash.take();
                    session.token_hash = Some(token_hash);
                    session.rotated_at = Some(now);
                    session.last_used_at = Some(now);
                    session.idle_expires_at = Some(idle);
                    let access = self.access_token(&session);
                    let refresh = format!("{}.{value}", session.id);
                    return Ok(Refreshed {
                        ok: true,
                        cookies: self.session_cookies(meta, &session, &access, Some(&refresh)),
                    });
                }
                // Another request (a second tab) rotated it first.
                match self.get(&id).await? {
                    Some(again) => session = again,
                    None => return denied("revoked"),
                }
                found = session.matches(self.keyring(), &id, &secret);
            }
            if found == RefreshMatch::Previous
                && session
                    .rotated_at
                    .is_some_and(|t| now - t <= self.settings.rotation_grace_ms)
            {
                // A parallel refresh: a new access token, but the refresh
                // cookie stays with the response that rotated it.
                let access = self.access_token(&session);
                return Ok(Refreshed {
                    ok: true,
                    cookies: self.session_cookies(meta, &session, &access, None),
                });
            }
            // An already-rotated token, replayed after the grace period.
            self.delete(&session.id).await?;
            tracing::warn!(
                "[auth] A refresh token was used twice: session {} of user {} was ended (possible token theft).",
                session.id,
                js_string(&session.user_id)
            );
            return denied("reused");
        }
        denied("invalid")
    }

    /// Ends this browser's session (found by its refresh cookie, else its
    /// access token) and returns the cookies that clear it.
    pub async fn sign_out(&self, meta: &RequestMeta<'_>) -> Result<Vec<String>, DbError> {
        let mut ended = false;
        for (id, secret) in self.refresh_candidates(meta.headers) {
            if let Some(session) = self.get(&id).await?
                && session.matches(self.keyring(), &id, &secret) != RefreshMatch::None
            {
                self.delete(&session.id).await?;
                ended = true;
            }
        }
        if !ended && let Some(claims) = self.read_access_claims(meta.headers) {
            let sid = claims.get("sid").and_then(Value::as_str).unwrap_or_default();
            if let Some(session) = self.get(sid).await? {
                let uid = claims.get("uid").or_else(|| claims.get("sub")).unwrap_or(&Value::Null);
                if js_string(&session.user_id) == js_string(uid) {
                    self.delete(&session.id).await?;
                }
            }
        }
        Ok(self.clear_cookies(meta))
    }

    // createAuth's readAccessToken + verify: a bearer token, else the
    // first access cookie.
    fn read_access_claims(&self, headers: &HeaderMap) -> Option<Map<String, Value>> {
        let bearer = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|h| {
                let (scheme, rest) = h.split_once(char::is_whitespace)?;
                let token = rest.trim();
                (scheme.eq_ignore_ascii_case("bearer") && !token.is_empty() && !token.contains(char::is_whitespace))
                    .then(|| token.to_string())
            });
        let token = bearer.or_else(|| cookies::all_values(headers, cookies::ACCESS).into_iter().next())?;
        self.signer.verify(&token, &VerifyOptions::access()).ok()
    }

    /// True while the session exists, belongs to `user_id` and hasn't
    /// expired (the session guard behind every signed-in route).
    pub async fn is_active(&self, session_id: &str, user_id: &Value) -> Result<bool, DbError> {
        if !is_session_id(session_id) {
            return Ok(false);
        }
        Ok(match self.get(session_id).await? {
            Some(s) => !s.is_expired(now_ms()) && js_string(&s.user_id) == js_string(user_id),
            None => false,
        })
    }

    /// The user's live sessions, most recently used first.
    pub async fn list(&self, user_id: &Value) -> Result<Vec<Session>, DbError> {
        let now = now_ms();
        let rows = self.db.table(TABLE).where_eq("user_id", user_id.clone()).get().await?;
        let mut sessions: Vec<Session> = rows
            .iter()
            .filter_map(Session::from_row)
            .filter(|s| !s.is_expired(now))
            .collect();
        sessions.sort_by_key(|s| std::cmp::Reverse(s.last_used_at.unwrap_or(0)));
        Ok(sessions)
    }

    pub async fn revoke(&self, session_id: &str) -> Result<(), DbError> {
        self.delete(session_id).await
    }

    /// "Sign out everywhere", optionally keeping one session.
    pub async fn revoke_all(&self, user_id: &Value, except: Option<&str>) -> Result<u64, DbError> {
        let query = self.db.table(TABLE).where_eq("user_id", user_id.clone());
        match except {
            Some(sid) => query.where_ne("sid", sid).delete().await,
            None => query.delete().await,
        }
    }
}

// String.prototype.slice(0, n): the first n UTF-16 units (never splitting
// a character in Rust).
fn truncate_utf16(s: &str, units: usize) -> String {
    let mut count = 0;
    let mut out = String::new();
    for c in s.chars() {
        count += c.len_utf16();
        if count > units {
            break;
        }
        out.push(c);
    }
    out
}
