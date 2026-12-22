//! Signing in with a link sent by email: `createMagicLinks` in
//! `@tylix/auth`. The link is a signed token bound to the account and its
//! address, works for 15 minutes and once: the store remembers the hash of
//! a used one. Mail programs open links to check them, so opening it only
//! shows a button.

use std::collections::HashMap;
use std::sync::Arc;

use axum::Extension;
use axum::extract::Query;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::IntoResponse;
use serde_json::{Map, Value, json};
use tylix_auth::{SignOptions, VerifyOptions};
use tylix_db::Row;
use tylix_http::{Error, JsonBody, RequestInfo, StatusPage, Tone};
use tylix_mail::Message;

use super::activity::{Visit, sha256_hex};
use super::controller::{Reply, auth, back_to_login, error, field, invalid, ok, redirect, reply, text, too_many};
use super::oauth::safe_redirect_path;
use super::rules::validate_email_only;
use super::users::{self, normalize_email};
use super::{AuthState, cookies};
use crate::shared::Shared;

const TTL_SECONDS: u64 = 15 * 60;
const BAD_LINK: &str = "Invalid or expired sign-in link.";

fn fingerprint(email: &str) -> String {
    sha256_hex(&format!("magic-link:{}", normalize_email(email)))[..32].to_string()
}

fn store_key(token: &str) -> String {
    format!("magic-link:{}", sha256_hex(token))
}

/// Whether a person's browser asked (a link or a form), not code.
fn from_browser(headers: &HeaderMap) -> bool {
    headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.contains("text/html"))
}

async fn send(state: &AuthState, user: &Row, return_to: &str) -> Result<(), Error> {
    let email = users::text(user, "email").to_string();
    let mut claims = Map::new();
    claims.insert("uid".into(), users::id_of(user));
    claims.insert("eh".into(), json!(fingerprint(&email)));
    claims.insert("r".into(), json!(safe_redirect_path(return_to, "/")));
    let token = state
        .sessions
        .signer()
        .sign(claims, &SignOptions::of_type("magic-link", TTL_SECONDS));
    let url = format!("{}/api/auth/magic-link?token={token}", state.app_url);
    state
        .mailer
        .send(
            Message::new()
                .to(email)
                .subject("Your sign-in link")
                .view("magic-link", json!({ "signInUrl": url })),
        )
        .await
        .map_err(|e| Error::internal(e.to_string()))?;
    Ok(())
}

// The user a link is for and where it returns to, while it works.
async fn read(state: &AuthState, token: &str) -> Result<Option<(Row, String)>, Error> {
    if token.is_empty() || token.len() > 4096 {
        return Ok(None);
    }
    let Ok(claims) = state
        .sessions
        .signer()
        .verify(token, &VerifyOptions::of_type("magic-link"))
    else {
        return Ok(None);
    };
    let used = state.store.get(&store_key(token)).await?;
    if used.and_then(|v| v.as_i64()).is_some_and(|n| n > 0) {
        return Ok(None);
    }
    let uid = claims.get("uid").cloned().unwrap_or(Value::Null);
    let user = users::find(&state.db, &uid)
        .await?
        .filter(|u| claims.get("eh").and_then(Value::as_str) == Some(fingerprint(users::text(u, "email")).as_str()));
    let return_to = safe_redirect_path(claims.get("r").and_then(Value::as_str).unwrap_or("/"), "/");
    Ok(user.map(|u| (u, return_to)))
}

pub(super) async fn magic_link(
    Extension(shared): Extension<Arc<Shared>>,
    info: RequestInfo,
    JsonBody(body): JsonBody,
) -> Reply {
    let state = auth(&shared)?;
    let ip_limit = state.magic_ip_limiter.hit(&state.store, &info.ip).await?;
    if !ip_limit.allowed {
        return too_many(ip_limit.retry_after_seconds, "Too many requests.");
    }
    if let Err(errors) = validate_email_only(&body) {
        return invalid(errors);
    }
    let email = normalize_email(&text(&body, "email"));
    let email_limit = state.magic_email_limiter.hit(&state.store, &email).await?;
    let user = users::find_by_email(&state.db, &email).await?;
    if let Some(user) = user.filter(|_| email_limit.allowed) {
        let return_to = field(&body, "returnTo").as_str().unwrap_or("/dashboard").to_string();
        let shared = shared.clone();
        // Not awaited, for the same reason as in forgot_password.
        tokio::spawn(async move {
            if let Some(state) = shared.auth.as_deref()
                && let Err(err) = send(state, &user, &return_to).await
            {
                tracing::error!("Sign-in link email failed: {err:?}");
            }
        });
    }
    ok(json!({ "ok": true, "message": "If that email is registered, a sign-in link has been sent." }))
}

pub(super) async fn show_magic_link(
    Extension(shared): Extension<Arc<Shared>>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Reply {
    let state = auth(&shared)?;
    let token = query.get("token").map_or("", String::as_str);
    let found = read(state, token).await?;
    let mut res = if !from_browser(&headers) {
        match found {
            Some(_) => ok(json!({ "ok": true }))?,
            None => error(StatusCode::BAD_REQUEST, BAD_LINK)?,
        }
    } else {
        let (status, page) = match found {
            Some((user, _)) => {
                let mut page = StatusPage::new("Sign in", format!("Continue as {}.", users::text(&user, "email")));
                page.tone = Tone::Success;
                page.actions = Vec::new();
                page.form = Some((
                    "Sign in".into(),
                    format!(
                        "/api/auth/magic-link/confirm?token={}",
                        tylix_mail::mime::encode_uri_component(token)
                    ),
                ));
                (StatusCode::OK, page)
            }
            None => {
                let mut page = StatusPage::new(
                    "This link no longer works",
                    "Sign-in links work once, for 15 minutes. Ask for a new one.",
                );
                page.actions = vec![("Log in".into(), "/login".into())];
                (StatusCode::BAD_REQUEST, page)
            }
        };
        let mut res = (status, page.render()).into_response();
        res.headers_mut()
            .insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html"));
        res
    };
    res.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(res)
}

pub(super) async fn confirm_magic_link(
    Extension(shared): Extension<Arc<Shared>>,
    info: RequestInfo,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    JsonBody(body): JsonBody,
) -> Reply {
    let state = auth(&shared)?;
    let limit = state.magic_use_limiter.hit(&state.store, &info.ip).await?;
    if !limit.allowed {
        return too_many(limit.retry_after_seconds, "Too many requests.");
    }
    let token = query
        .get("token")
        .filter(|t| !t.is_empty())
        .cloned()
        .unwrap_or_else(|| text(&body, "token"));
    let mut found = read(state, &token).await?;
    if found.is_some() {
        let ttl = (TTL_SECONDS as i64 + 60) * 1000;
        if state.store.increment(&store_key(&token), 1, Some(ttl)).await? != 1 {
            found = None;
        }
    }
    let Some((user, return_to)) = found else {
        if from_browser(&headers) {
            return back_to_login("link_invalid", Vec::new());
        }
        return error(StatusCode::BAD_REQUEST, BAD_LINK);
    };
    // The link reached the inbox, which proves the address.
    claim(state, &user).await?;
    let user = users::find(&state.db, &users::id_of(&user)).await?.unwrap_or(user);
    let visit = Visit {
        shared: &shared,
        state,
        info: &info,
        headers: &headers,
    };
    let cookies = visit.start_session(&user, "magic-link", true).await?;
    if from_browser(&headers) {
        return redirect(&return_to, cookies);
    }
    Ok(reply(
        StatusCode::OK,
        Some(json!({ "user": users::safe(&user) })),
        cookies,
    ))
}

/// `AuthController.claim`: an unverified account may have been opened by
/// someone else. The owner, now proven, takes it over: that password and
/// every session of the account stop working.
pub(super) async fn claim(state: &AuthState, user: &Row) -> Result<(), Error> {
    if users::is_verified(user) {
        return Ok(());
    }
    let id = users::id_of(user);
    users::update_password(&state.db, &id, tylix_auth::random_token(32)).await?;
    state.sessions.revoke_all(&id, None).await?;
    users::mark_verified(&state.db, &id).await?;
    Ok(())
}

/// The first value of a cookie.
pub(super) fn first_cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    cookies::all_values(headers, name).into_iter().next()
}
