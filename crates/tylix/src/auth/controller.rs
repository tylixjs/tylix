//! The handlers, one per AuthController method, with its statuses,
//! messages and checks in the same order.

use std::collections::HashMap;
use std::sync::Arc;

use axum::Extension;
use axum::extract::{Path, Query};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::{Map, Value, json};
use tylix_auth::{SignOptions, VerifyOptions};
use tylix_core::time::iso_from_ms;
use tylix_http::{Error, JsonBody, RequestInfo, StatusPage, Tone};

use super::rules::{password_problems, validate_change_password, validate_login, validate_register};
use super::sessions::{RequestMeta, js_string};
use super::users::{self, normalize_email};
use super::{AuthState, AuthUser};
use crate::shared::Shared;

const EMAIL_VERIFY_TTL_SECONDS: u64 = 24 * 3600;

type Reply = Result<Response, Error>;

fn auth(shared: &Shared) -> Result<&AuthState, Error> {
    shared
        .auth
        .as_deref()
        .ok_or_else(|| Error::internal("auth routes without App::auth()"))
}

fn reply(status: StatusCode, body: Option<Value>, cookies: Vec<String>) -> Response {
    let mut res = match body {
        Some(body) => (status, axum::Json(body)).into_response(),
        None => status.into_response(),
    };
    for cookie in cookies {
        if let Ok(value) = HeaderValue::from_str(&cookie) {
            res.headers_mut().append(header::SET_COOKIE, value);
        }
    }
    res
}

fn ok(body: Value) -> Reply {
    Ok(reply(StatusCode::OK, Some(body), Vec::new()))
}

fn invalid(errors: Map<String, Value>) -> Reply {
    Ok(reply(
        StatusCode::UNPROCESSABLE_ENTITY,
        Some(json!({ "errors": errors })),
        Vec::new(),
    ))
}

fn error(status: StatusCode, message: &str) -> Reply {
    Ok(reply(status, Some(json!({ "error": message })), Vec::new()))
}

fn too_many(retry_after: u64, message: &str) -> Reply {
    let mut res = reply(
        StatusCode::TOO_MANY_REQUESTS,
        Some(json!({ "error": format!("{message} Try again in {retry_after} seconds.") })),
        Vec::new(),
    );
    res.headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from(retry_after));
    Ok(res)
}

fn meta<'a>(info: &'a RequestInfo, headers: &'a HeaderMap) -> RequestMeta<'a> {
    RequestMeta {
        headers,
        ip: &info.ip,
        secure: info.secure,
    }
}

fn field<'a>(body: &'a Value, name: &str) -> &'a Value {
    body.get(name).unwrap_or(&Value::Null)
}

fn text(body: &Value, name: &str) -> String {
    field(body, name).as_str().unwrap_or_default().to_string()
}

// The verification link. Mail drivers come with step R5: until then the
// log driver (the default) prints the link, as Node's log driver prints
// the message.
fn send_verification(state: &AuthState, user: &serde_json::Map<String, Value>) {
    let email = users::text(user, "email");
    let mut claims = Map::new();
    claims.insert("uid".into(), users::id_of(user));
    claims.insert("eh".into(), json!(users::email_fingerprint(email)));
    let token = state
        .sessions
        .signer()
        .sign(claims, &SignOptions::of_type("email-verify", EMAIL_VERIFY_TTL_SECONDS));
    let url = format!("{}/api/auth/verify-email?token={token}", state.app_url);
    if state.mail_driver == "log" {
        println!("\n📧 [mail:log] To: {email}\n   Subject: Verify your email\n{url}\n");
    } else {
        tracing::warn!(
            "MAIL_DRIVER={} isn't supported by the Rust backend yet: the verification email to {email} was not sent.",
            state.mail_driver
        );
    }
}

pub(super) async fn register(
    Extension(shared): Extension<Arc<Shared>>,
    info: RequestInfo,
    JsonBody(body): JsonBody,
) -> Reply {
    let state = auth(&shared)?;
    let limit = state.register_limiter.hit(&state.store, &info.ip).await?;
    if !limit.allowed {
        return too_many(limit.retry_after_seconds, "Too many sign-ups from this address.");
    }
    if let Err(errors) = validate_register(&body) {
        return invalid(errors);
    }
    let email = normalize_email(&text(&body, "email"));
    let name = field(&body, "name");
    let password = text(&body, "password");
    let problems = password_problems(&password, &[&email, name.as_str().unwrap_or_default()]);
    if !problems.is_empty() {
        return invalid(Map::from_iter([("password".into(), json!(problems))]));
    }
    if users::find_by_email(&state.db, &email).await?.is_some() {
        return invalid(Map::from_iter([(
            "email".into(),
            json!(["This email is already registered."]),
        )]));
    }
    let user = users::create(&state.db, name, &email, password).await?;
    send_verification(state, &user);
    Ok(reply(
        StatusCode::CREATED,
        Some(json!({
            "user": users::safe(&user),
            "message": "Registration successful. Check your email to verify your account before logging in.",
        })),
        Vec::new(),
    ))
}

pub(super) async fn login(
    Extension(shared): Extension<Arc<Shared>>,
    info: RequestInfo,
    headers: HeaderMap,
    JsonBody(body): JsonBody,
) -> Reply {
    let state = auth(&shared)?;
    if let Err(errors) = validate_login(&body) {
        return invalid(errors);
    }
    let email = normalize_email(&text(&body, "email"));
    let throttle = state.throttle.check(&state.store, &email, &info.ip).await?;
    if !throttle.allowed {
        return too_many(throttle.retry_after_seconds, "Too many failed attempts.");
    }
    let user = users::find_by_email(&state.db, &email).await?;
    // Without a user the same scrypt work is still done (against a dummy
    // hash), so response times don't reveal which emails are registered.
    let stored = user
        .as_ref()
        .and_then(|u| u.get("password"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let password = text(&body, "password");
    let matches = users::verify_password(password.clone(), stored.clone()).await?;
    let Some(user) = user.filter(|_| matches) else {
        state.throttle.fail(&state.store, &email, &info.ip).await?;
        return error(StatusCode::UNAUTHORIZED, "Invalid email or password.");
    };
    if !users::is_verified(&user) {
        return Ok(reply(
            StatusCode::FORBIDDEN,
            Some(json!({
                "error": "Please verify your email before logging in.",
                "code": "EMAIL_NOT_VERIFIED",
            })),
            Vec::new(),
        ));
    }
    state.throttle.succeed(&state.store, &email, &info.ip).await?;
    let id = users::id_of(&user);
    // Old-format or weaker hashes are upgraded while we have the password.
    if stored.as_deref().is_some_and(tylix_auth::password::needs_rehash) {
        users::update_password(&state.db, &id, password).await?;
    }
    // "Remember me" unticked: the cookies end with the browser session.
    let persistent = field(&body, "remember") != &Value::Bool(false);
    let cookies = state.sessions.sign_in(&meta(&info, &headers), id, persistent).await?;
    Ok(reply(
        StatusCode::OK,
        Some(json!({ "user": users::safe(&user) })),
        cookies,
    ))
}

pub(super) async fn refresh(Extension(shared): Extension<Arc<Shared>>, info: RequestInfo, headers: HeaderMap) -> Reply {
    let state = auth(&shared)?;
    let result = state.sessions.refresh(&meta(&info, &headers)).await?;
    if !result.ok {
        return Ok(reply(
            StatusCode::UNAUTHORIZED,
            Some(json!({ "error": "Refresh token invalid or expired." })),
            result.cookies,
        ));
    }
    Ok(reply(StatusCode::OK, Some(json!({ "ok": true })), result.cookies))
}

pub(super) async fn logout(Extension(shared): Extension<Arc<Shared>>, info: RequestInfo, headers: HeaderMap) -> Reply {
    let state = auth(&shared)?;
    let cookies = state.sessions.sign_out(&meta(&info, &headers)).await?;
    Ok(reply(StatusCode::NO_CONTENT, None, cookies))
}

pub(super) async fn logout_all(
    Extension(shared): Extension<Arc<Shared>>,
    user: AuthUser,
    info: RequestInfo,
    headers: HeaderMap,
) -> Reply {
    let state = auth(&shared)?;
    state.sessions.revoke_all(&user.user_id, None).await?;
    Ok(reply(
        StatusCode::NO_CONTENT,
        None,
        state.sessions.clear_cookies(&meta(&info, &headers)),
    ))
}

pub(super) async fn sessions(Extension(shared): Extension<Arc<Shared>>, user: AuthUser) -> Reply {
    let state = auth(&shared)?;
    let list: Vec<Value> = state
        .sessions
        .list(&user.user_id)
        .await?
        .into_iter()
        .map(|s| {
            json!({
                "id": s.id,
                "current": Some(&s.id) == user.session_id.as_ref(),
                "createdAt": iso_from_ms(s.created_at),
                "lastUsedAt": iso_from_ms(s.last_used_at.unwrap_or(0)),
                "expiresAt": iso_from_ms(s.expires_at.unwrap_or(0)),
                "ip": s.ip,
                "userAgent": s.user_agent,
            })
        })
        .collect();
    ok(json!({ "sessions": list }))
}

pub(super) async fn revoke_session(
    Extension(shared): Extension<Arc<Shared>>,
    user: AuthUser,
    info: RequestInfo,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply {
    let state = auth(&shared)?;
    // Only the user's own sessions; someone else's id looks unknown.
    let own = state.sessions.list(&user.user_id).await?;
    if !own.iter().any(|s| s.id == id) {
        return error(StatusCode::NOT_FOUND, "Session not found.");
    }
    state.sessions.revoke(&id).await?;
    let cookies = if user.session_id.as_deref() == Some(id.as_str()) {
        state.sessions.clear_cookies(&meta(&info, &headers))
    } else {
        Vec::new()
    };
    Ok(reply(StatusCode::NO_CONTENT, None, cookies))
}

pub(super) async fn me(Extension(shared): Extension<Arc<Shared>>, user: AuthUser) -> Reply {
    let state = auth(&shared)?;
    match users::find(&state.db, &user.user_id).await? {
        Some(row) => ok(users::safe(&row)),
        None => error(StatusCode::NOT_FOUND, "User not found."),
    }
}

// Browsers (the link in the email) get a themed page; API clients JSON.
fn verify_reply(info: &RequestInfo, status: StatusCode, body: Value) -> Reply {
    if !info.wants_html {
        return Ok(reply(status, Some(body), Vec::new()));
    }
    let success = body.get("ok") == Some(&Value::Bool(true));
    let message = body
        .get("message")
        .or_else(|| body.get("error"))
        .and_then(Value::as_str)
        .unwrap_or("This link is invalid or has expired.");
    let mut page = StatusPage::new(
        if success {
            "Email verified"
        } else {
            "Verification failed"
        },
        message,
    );
    page.tone = if success { Tone::Success } else { Tone::Error };
    page.actions = if success {
        vec![("Log in".into(), "/login".into()), ("Go home".into(), "/".into())]
    } else {
        vec![("Go home".into(), "/".into())]
    };
    let mut res = (status, page.render()).into_response();
    res.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html"));
    Ok(res)
}

pub(super) async fn verify_email(
    Extension(shared): Extension<Arc<Shared>>,
    info: RequestInfo,
    Query(query): Query<HashMap<String, String>>,
) -> Reply {
    let state = auth(&shared)?;
    let invalid_link = json!({ "error": "Invalid or expired verification link." });
    let Some(token) = query.get("token").filter(|t| !t.is_empty()) else {
        return verify_reply(
            &info,
            StatusCode::BAD_REQUEST,
            json!({ "error": "Missing verification token." }),
        );
    };
    let Ok(claims) = state
        .sessions
        .signer()
        .verify(token, &VerifyOptions::of_type("email-verify"))
    else {
        return verify_reply(&info, StatusCode::BAD_REQUEST, invalid_link);
    };
    let uid = claims.get("uid").cloned().unwrap_or(Value::Null);
    let user = users::find(&state.db, &uid).await?;
    let Some(user) = user.filter(|u| {
        claims.get("eh").and_then(Value::as_str) == Some(users::email_fingerprint(users::text(u, "email")).as_str())
    }) else {
        return verify_reply(&info, StatusCode::BAD_REQUEST, invalid_link);
    };
    if !users::is_verified(&user) {
        users::mark_verified(&state.db, &users::id_of(&user)).await?;
    }
    verify_reply(
        &info,
        StatusCode::OK,
        json!({ "ok": true, "message": "Email verified. You can now log in." }),
    )
}

pub(super) async fn change_password(
    Extension(shared): Extension<Arc<Shared>>,
    user: AuthUser,
    JsonBody(body): JsonBody,
) -> Reply {
    let state = auth(&shared)?;
    let limit = state
        .change_password_limiter
        .hit(&state.store, &js_string(&user.user_id))
        .await?;
    if !limit.allowed {
        return too_many(limit.retry_after_seconds, "Too many requests.");
    }
    if let Err(errors) = validate_change_password(&body) {
        return invalid(errors);
    }
    let row = users::find(&state.db, &user.user_id).await?;
    let stored = row
        .as_ref()
        .and_then(|u| u.get("password"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let current_ok = match &row {
        Some(_) => users::verify_password(text(&body, "currentPassword"), stored).await?,
        None => false,
    };
    let Some(row) = row.filter(|_| current_ok) else {
        return invalid(Map::from_iter([(
            "currentPassword".into(),
            json!(["Your current password is incorrect."]),
        )]));
    };
    let password = text(&body, "password");
    let problems = password_problems(&password, &[users::text(&row, "email"), users::text(&row, "name")]);
    if !problems.is_empty() {
        return invalid(Map::from_iter([("password".into(), json!(problems))]));
    }
    let id = users::id_of(&row);
    users::update_password(&state.db, &id, password).await?;
    state.sessions.revoke_all(&id, user.session_id.as_deref()).await?;
    ok(json!({ "ok": true, "message": "Password changed. You have been signed out on other devices." }))
}
