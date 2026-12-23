//! What happened to people's accounts, one row per event in `auth_events`:
//! `createActivity` in `@tylix/auth`, on the same table. It also says when
//! someone signs in from a browser their account hasn't seen before: one
//! without the random `auth.device` cookie of an earlier sign-in, at
//! another address or with another browser.

use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use axum::http::HeaderMap;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tylix_auth::cookies::set_cookie;
use tylix_core::time::{iso_from_ms, now_iso, now_ms};
use tylix_db::{DbError, Direction, Row, row};
use tylix_http::{Error, RequestInfo};
use tylix_mail::Message;

use super::sessions::{RequestMeta, text, time};
use super::{AuthState, cookies, users};
use crate::Ctx;
use crate::shared::Shared;

const DEVICE_COOKIE: &str = "auth.device";
const DEVICE_COOKIE_TTL: u64 = 365 * 24 * 3600;
const LOOK_BACK: u64 = 100;
const KEEP_DAYS: i64 = 180;
const LIST_LIMIT: u64 = 50;

/// One thing that happened to an account.
#[derive(Debug, Clone)]
pub struct AuthEvent {
    /// `login.succeeded`, `login.failed`, `account.registered`,
    /// `password.changed`, `password.reset`, `passkey.added`,
    /// `passkey.removed`, `session.revoked`, `sessions.revoked`,
    /// `two-factor.enabled`, `two-factor.disabled`,
    /// `two-factor.recovery-codes` (new ones were made) or
    /// `two-factor.recovery-used`.
    pub kind: &'static str,
    /// `Null` for a failed sign-in to an account that doesn't exist.
    pub user_id: Value,
    /// How a sign-in was done: `password`, `passkey`, `magic-link` or the
    /// provider's id; `two-factor` for a wrong code.
    pub method: Option<String>,
    pub ip: String,
    pub user_agent: Option<String>,
}

type EventHook = Arc<dyn Fn(Ctx, AuthEvent) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

/// The app's `on_auth_event` hooks.
#[derive(Clone, Default)]
pub(crate) struct EventHooks(pub(crate) Vec<EventHook>);

impl std::fmt::Debug for EventHooks {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "EventHooks({})", self.0.len())
    }
}

/// One request to an auth route: what recording and signing in need.
#[derive(Clone, Copy)]
pub(super) struct Visit<'a> {
    pub shared: &'a Arc<Shared>,
    pub state: &'a AuthState,
    pub info: &'a RequestInfo,
    pub headers: &'a HeaderMap,
}

pub(super) fn sha256_hex(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

pub(super) fn host_cookie(name: &str, secure: bool) -> String {
    if secure {
        format!("__Host-{name}")
    } else {
        name.to_string()
    }
}

// Recording never breaks a sign-in. An app without the auth_events table
// yet logs one warning.
fn failed(err: &DbError) {
    static WARNED: AtomicBool = AtomicBool::new(false);
    if !WARNED.swap(true, Ordering::Relaxed) {
        tracing::warn!(
            "[auth] Couldn't use the auth_events table ({}). Run \"tylix make:auth\" and \"tylix migrate\" to add it.",
            err.message()
        );
    }
}

fn detail(row: &Row, key: &str) -> Option<String> {
    let details: Value = serde_json::from_str(row.get("details")?.as_str()?).ok()?;
    Some(details.get(key)?.as_str()?.to_string())
}

impl Visit<'_> {
    pub fn secure(&self) -> bool {
        self.state.production || self.info.secure
    }

    pub fn meta(&self) -> RequestMeta<'_> {
        RequestMeta {
            headers: self.headers,
            ip: &self.info.ip,
            secure: self.info.secure,
        }
    }

    fn user_agent(&self) -> Option<String> {
        let ua = self.headers.get("user-agent")?.to_str().ok()?;
        let ua: String = ua.chars().take(512).collect();
        (!ua.is_empty()).then_some(ua)
    }

    /// Writes one event, and tells the app's hooks.
    pub async fn record(&self, kind: &'static str, user_id: Value, method: Option<&str>) -> AuthEvent {
        self.record_with(kind, user_id, method, None).await
    }

    async fn record_with(
        &self,
        kind: &'static str,
        user_id: Value,
        method: Option<&str>,
        device: Option<&str>,
    ) -> AuthEvent {
        let event = AuthEvent {
            kind,
            user_id,
            method: method.map(str::to_string),
            ip: self.info.ip.clone(),
            user_agent: self.user_agent(),
        };
        let mut details = Map::new();
        if let Some(method) = method {
            details.insert("method".into(), method.into());
        }
        if let Some(device) = device {
            details.insert("device".into(), device.into());
        }
        let table = || self.state.db.table("auth_events");
        let written = table()
            .insert(row! {
                "user_id" => event.user_id.clone(),
                "type" => kind,
                "ip" => event.ip.clone(),
                "user_agent" => event.user_agent.clone().map_or(Value::Null, Value::from),
                "details" => Value::Object(details).to_string(),
                "created_at" => now_iso(),
                "updated_at" => now_iso(),
            })
            .await;
        match written {
            Err(err) => failed(&err),
            // Now and then, old rows go.
            Ok(id) if id % 200 == 0 => {
                let before = iso_from_ms(now_ms() - KEEP_DAYS * 86_400_000);
                if let Err(err) = table().where_op("created_at", "<", before).delete().await {
                    failed(&err);
                }
            }
            Ok(_) => {}
        }
        for hook in &self.state.event_hooks.0 {
            hook(Ctx::of_request(self.shared.clone(), self.info.clone()), event.clone()).await;
        }
        event
    }

    /// `AuthController.startSession`: a session for someone who proved who
    /// they are, whichever way, and a mail when the browser is new to their
    /// account (never on its first sign-in).
    pub async fn start_session(&self, user: &Row, method: &str, persistent: bool) -> Result<Vec<String>, Error> {
        let id = users::id_of(user);
        let mut cookies = self
            .state
            .sessions
            .sign_in(&self.meta(), id.clone(), persistent)
            .await?;
        let name = host_cookie(DEVICE_COOKIE, self.secure());
        let value = cookies::all_values(self.headers, &name)
            .into_iter()
            .next()
            .filter(|v| v.len() == 32 && v.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'))
            .unwrap_or_else(|| tylix_auth::random_token(24));
        let device = sha256_hex(&value)[..32].to_string();
        let earlier = self
            .state
            .db
            .table("auth_events")
            .where_eq("user_id", id.clone())
            .where_eq("type", "login.succeeded")
            .order_by("id", Direction::Desc)
            .limit(LOOK_BACK)
            .get()
            .await
            .unwrap_or_else(|err| {
                failed(&err);
                Vec::new()
            });
        let ua = self.user_agent();
        let known = earlier.iter().any(|e| {
            detail(e, "device").as_deref() == Some(device.as_str())
                || (text(e, "ip").as_deref() == Some(self.info.ip.as_str()) && text(e, "user_agent") == ua)
        });
        let event = self
            .record_with("login.succeeded", id, Some(method), Some(&device))
            .await;
        if !earlier.is_empty() && !known {
            self.notify(
                user,
                "New sign-in to your account",
                "Someone signed in to your account from a browser we haven't seen before.",
                &event,
            );
        }
        cookies.push(set_cookie(&name, &value, "/", Some(DEVICE_COOKIE_TTL), self.secure()));
        Ok(cookies)
    }

    /// `sendSecurityNotice`: SecurityNoticeMail (view security-notice), sent
    /// after the answer.
    pub fn notify(&self, user: &Row, title: &str, message: &str, event: &AuthEvent) {
        let known = |v: &str| {
            if v.is_empty() {
                "unknown".to_string()
            } else {
                v.to_string()
            }
        };
        let now = now_iso();
        let mail = Message::new()
            .to(users::text(user, "email").to_string())
            .subject(title)
            .view(
                "security-notice",
                json!({
                    "title": title,
                    "message": message,
                    "time": format!("{} {} UTC", &now[..10], &now[11..16]),
                    "ip": known(&event.ip),
                    "device": known(event.user_agent.as_deref().unwrap_or_default()),
                    "secureUrl": format!("{}/forgot-password", self.state.app_url),
                }),
            );
        let mailer = self.state.mailer.clone();
        tokio::spawn(async move {
            if let Err(err) = mailer.send(mail).await {
                tracing::error!("Security email failed: {err}");
            }
        });
    }
}

/// `GET /api/auth/activity`: the user's latest events.
pub(super) async fn list(state: &AuthState, user_id: &Value) -> Value {
    let rows = state
        .db
        .table("auth_events")
        .where_eq("user_id", user_id.clone())
        .order_by("id", Direction::Desc)
        .limit(LIST_LIMIT)
        .get()
        .await
        .unwrap_or_else(|err| {
            failed(&err);
            Vec::new()
        });
    let events: Vec<Value> = rows
        .iter()
        .map(|e| {
            json!({
                "type": text(e, "type"),
                "method": detail(e, "method"),
                "ip": text(e, "ip"),
                "userAgent": text(e, "user_agent"),
                "at": iso_from_ms(time(e, "created_at").unwrap_or(0)),
            })
        })
        .collect();
    json!({ "events": events })
}
