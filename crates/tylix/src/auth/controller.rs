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

use super::activity::{self, Visit};
use super::magic::{claim, first_cookie};
use super::oauth::{self, Provider};
use super::rules::{
    self, validate_change_password, validate_email_only, validate_login, validate_register, validate_reset_password,
};
use super::sessions::{RequestMeta, js_string};
use super::users::{self, normalize_email};
use super::{AuthState, AuthUser};
use super::{oidc, password_resets};
use crate::shared::Shared;
use tylix_mail::Message;

const EMAIL_VERIFY_TTL_SECONDS: u64 = 24 * 3600;

pub(super) type Reply = Result<Response, Error>;

pub(super) fn auth(shared: &Shared) -> Result<&AuthState, Error> {
    shared
        .auth
        .as_deref()
        .ok_or_else(|| Error::internal("auth routes without App::auth()"))
}

pub(super) fn reply(status: StatusCode, body: Option<Value>, cookies: Vec<String>) -> Response {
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

pub(super) fn ok(body: Value) -> Reply {
    Ok(reply(StatusCode::OK, Some(body), Vec::new()))
}

pub(super) fn invalid(errors: Map<String, Value>) -> Reply {
    Ok(reply(
        StatusCode::UNPROCESSABLE_ENTITY,
        Some(json!({ "errors": errors })),
        Vec::new(),
    ))
}

pub(super) fn error(status: StatusCode, message: &str) -> Reply {
    Ok(reply(status, Some(json!({ "error": message })), Vec::new()))
}

pub(super) fn too_many(retry_after: u64, message: &str) -> Reply {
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

pub(super) fn field<'a>(body: &'a Value, name: &str) -> &'a Value {
    body.get(name).unwrap_or(&Value::Null)
}

pub(super) fn text(body: &Value, name: &str) -> String {
    field(body, name).as_str().unwrap_or_default().to_string()
}

// sendVerificationEmail: the VerifyEmailMail of the generated app/mail
// ("Verify your email", view verify-email).
async fn send_verification(state: &AuthState, user: &serde_json::Map<String, Value>) -> Result<(), Error> {
    let email = users::text(user, "email").to_string();
    let mut claims = Map::new();
    claims.insert("uid".into(), users::id_of(user));
    claims.insert("eh".into(), json!(users::email_fingerprint(&email)));
    let token = state
        .sessions
        .signer()
        .sign(claims, &SignOptions::of_type("email-verify", EMAIL_VERIFY_TTL_SECONDS));
    let url = format!("{}/api/auth/verify-email?token={token}", state.app_url);
    state
        .mailer
        .send(
            Message::new()
                .to(email)
                .subject("Verify your email")
                .view("verify-email", json!({ "verifyUrl": url })),
        )
        .await
        .map_err(|e| Error::internal(e.to_string()))?;
    Ok(())
}

// sendPasswordResetEmail: ResetPasswordMail ("Reset your password", view
// reset-password), with the address in the link.
async fn send_password_reset(state: &AuthState, email: &str, token: &str) -> Result<(), Error> {
    let url = format!(
        "{}/reset-password?token={token}&email={}",
        state.app_url,
        tylix_mail::mime::encode_uri_component(email)
    );
    state
        .mailer
        .send(
            Message::new()
                .to(email)
                .subject("Reset your password")
                .view("reset-password", json!({ "resetUrl": url })),
        )
        .await
        .map_err(|e| Error::internal(e.to_string()))?;
    Ok(())
}

// breachCount: Have I Been Pwned's range API, 2.5 s at most, and 0 on any
// failure so an outage never blocks sign-ups.
async fn breach_count(password: &str) -> u64 {
    static HTTP: std::sync::LazyLock<reqwest::Client> = std::sync::LazyLock::new(|| {
        reqwest::Client::builder()
            .timeout(std::time::Duration::from_millis(2500))
            .build()
            .expect("HTTP client")
    });
    let (prefix, suffix) = tylix_auth::breach::split(password);
    let url = std::env::var("TYLIX_PWNED_RANGE_URL").unwrap_or_else(|_| tylix_auth::breach::RANGE_URL.into());
    let Ok(res) = HTTP
        .get(format!("{url}{prefix}"))
        .header("Add-Padding", "true")
        .header("User-Agent", "@tylix/auth")
        .send()
        .await
    else {
        return 0;
    };
    if !res.status().is_success() {
        return 0;
    }
    match res.text().await {
        Ok(body) => tylix_auth::breach::count_in(&body, &suffix),
        Err(_) => 0,
    }
}

// checkPasswordStrength, with the breach check when the app turned it on.
async fn password_problems(state: &AuthState, password: &str, inputs: &[&str]) -> Vec<String> {
    let mut problems = rules::password_problems(password, inputs);
    if problems.is_empty() && state.check_breached && breach_count(password).await > 0 {
        problems.push("This password has appeared in a data breach. Choose a different one.".into());
    }
    problems
}

pub(super) async fn register(
    Extension(shared): Extension<Arc<Shared>>,
    info: RequestInfo,
    headers: HeaderMap,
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
    let problems = password_problems(state, &password, &[&email, name.as_str().unwrap_or_default()]).await;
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
    send_verification(state, &user).await?;
    let visit = Visit {
        shared: &shared,
        state,
        info: &info,
        headers: &headers,
    };
    visit.record("account.registered", users::id_of(&user), None).await;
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
    let visit = Visit {
        shared: &shared,
        state,
        info: &info,
        headers: &headers,
    };
    let account = user.as_ref().map_or(Value::Null, users::id_of);
    let Some(mut user) = user.filter(|_| matches) else {
        state.throttle.fail(&state.store, &email, &info.ip).await?;
        visit.record("login.failed", account, Some("password")).await;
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
        user = users::find(&state.db, &id).await?.unwrap_or(user);
    }
    // "Remember me" unticked: the cookies end with the browser session.
    let persistent = field(&body, "remember") != &Value::Bool(false);
    let sign_in = visit.sign_in(&user, "password", persistent).await?;
    Ok(sign_in.answer(&user))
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
    let visit = Visit {
        shared: &shared,
        state,
        info: &info,
        headers: &headers,
    };
    visit.record("sessions.revoked", user.user_id.clone(), None).await;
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

pub(super) async fn recent_activity(Extension(shared): Extension<Arc<Shared>>, user: AuthUser) -> Reply {
    ok(activity::list(auth(&shared)?, &user.user_id).await)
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
    let visit = Visit {
        shared: &shared,
        state,
        info: &info,
        headers: &headers,
    };
    visit.record("session.revoked", user.user_id.clone(), None).await;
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
        Some(row) => {
            let mut body = users::safe(&row);
            // withAccess: with roles and permissions, the user carries its
            // access snapshot for can() and hasRole() in the browser.
            if let Some(permissions) = &state.permissions
                && body.get("id").is_some_and(|id| !id.is_null())
            {
                match permissions.access(&body, None).await {
                    Ok(access) => {
                        if let Some(object) = body.as_object_mut() {
                            object.insert("access".into(), json!(access));
                        }
                    }
                    Err(err) => tracing::error!("[permissions] could not load access for /api/me: {err}"),
                }
            }
            ok(body)
        }
        None => error(StatusCode::NOT_FOUND, "User not found."),
    }
}

pub(super) async fn resend_verification(
    Extension(shared): Extension<Arc<Shared>>,
    info: RequestInfo,
    JsonBody(body): JsonBody,
) -> Reply {
    let state = auth(&shared)?;
    let ip_limit = state.resend_ip_limiter.hit(&state.store, &info.ip).await?;
    if !ip_limit.allowed {
        return too_many(ip_limit.retry_after_seconds, "Too many requests.");
    }
    if let Err(errors) = validate_email_only(&body) {
        return invalid(errors);
    }
    let email = normalize_email(&text(&body, "email"));
    let email_limit = state.resend_email_limiter.hit(&state.store, &email).await?;
    let user = users::find_by_email(&state.db, &email).await?;
    if let Some(user) = user.filter(|u| email_limit.allowed && !users::is_verified(u)) {
        // Not awaited: waiting for the mail server only when the address
        // exists would let the response time say who is registered.
        let shared = shared.clone();
        tokio::spawn(async move {
            if let Some(state) = shared.auth.as_deref()
                && let Err(err) = send_verification(state, &user).await
            {
                tracing::error!("Verification email failed: {err:?}");
            }
        });
    }
    ok(json!({ "ok": true, "message": "If that email needs verifying, a new link has been sent." }))
}

pub(super) async fn forgot_password(
    Extension(shared): Extension<Arc<Shared>>,
    info: RequestInfo,
    JsonBody(body): JsonBody,
) -> Reply {
    let state = auth(&shared)?;
    let ip_limit = state.forgot_ip_limiter.hit(&state.store, &info.ip).await?;
    if !ip_limit.allowed {
        return too_many(ip_limit.retry_after_seconds, "Too many requests.");
    }
    if let Err(errors) = validate_email_only(&body) {
        return invalid(errors);
    }
    let email = normalize_email(&text(&body, "email"));
    // Counted for every address, registered or not, so hitting the limit
    // reveals nothing; when it is hit, the answer is the same but nothing
    // is sent.
    let email_limit = state.forgot_email_limiter.hit(&state.store, &email).await?;
    let user = users::find_by_email(&state.db, &email).await?;
    if let Some(user) = user.filter(|_| email_limit.allowed) {
        let shared = shared.clone();
        tokio::spawn(async move {
            let Some(state) = shared.auth.as_deref() else { return };
            let email = users::text(&user, "email").to_string();
            let sent = match password_resets::issue(&state.db, &email).await {
                Ok(token) => send_password_reset(state, &email, &token).await,
                Err(err) => Err(Error::from(err)),
            };
            if let Err(err) = sent {
                tracing::error!("Password reset email failed: {err:?}");
            }
        });
    }
    // The same answer whether or not the email exists.
    ok(json!({ "ok": true, "message": "If that email is registered, a reset link has been sent." }))
}

pub(super) async fn reset_password(
    Extension(shared): Extension<Arc<Shared>>,
    info: RequestInfo,
    headers: HeaderMap,
    JsonBody(body): JsonBody,
) -> Reply {
    let state = auth(&shared)?;
    if let Err(errors) = validate_reset_password(&body) {
        return invalid(errors);
    }
    // An unknown email gets the same answer as a bad token.
    let user = users::find_by_email(&state.db, &normalize_email(&text(&body, "email"))).await?;
    let record = match &user {
        Some(u) => password_resets::find_valid(&state.db, &text(&body, "token"), users::text(u, "email")).await?,
        None => None,
    };
    let (Some(user), Some(record)) = (user, record) else {
        return error(StatusCode::BAD_REQUEST, "Invalid or expired reset link.");
    };
    // Checked before the link is used up, so a rejected password can be retried.
    let password = text(&body, "password");
    let problems = password_problems(
        state,
        &password,
        &[users::text(&user, "email"), users::text(&user, "name")],
    )
    .await;
    if !problems.is_empty() {
        return invalid(Map::from_iter([("password".into(), json!(problems))]));
    }
    if !password_resets::consume(&state.db, &record).await? {
        return error(StatusCode::BAD_REQUEST, "Invalid or expired reset link.");
    }
    let id = users::id_of(&user);
    users::update_password(&state.db, &id, password).await?;
    password_resets::invalidate_for(&state.db, users::text(&user, "email")).await?;
    // The link reached the inbox, which proves the address.
    if !users::is_verified(&user) {
        users::mark_verified(&state.db, &id).await?;
    }
    // Every session ends, in case the reset is because of a compromise.
    state.sessions.revoke_all(&id, None).await?;
    // For the same reason, passkeys go too: someone else may have added
    // one. People add theirs again after signing in.
    if let Err(err) = state
        .db
        .table("passkeys")
        .where_eq("user_id", id.clone())
        .delete()
        .await
    {
        tracing::warn!("[auth] Couldn't remove the passkeys: {}", err.message());
    }
    let visit = Visit {
        shared: &shared,
        state,
        info: &info,
        headers: &headers,
    };
    let event = visit.record("password.reset", id, None).await;
    visit.notify(
        &user,
        "Your password was changed",
        "The password of your account was reset with a link sent to this address. Every device was signed out.",
        &event,
    );
    Ok(reply(
        StatusCode::OK,
        Some(json!({ "ok": true, "message": "Password updated. Please log in again." })),
        state.sessions.clear_cookies(&meta(&info, &headers)),
    ))
}

// ---- Social sign-in --------------------------------------------------------

pub(super) fn redirect(location: &str, cookies: Vec<String>) -> Reply {
    let mut res = reply(StatusCode::FOUND, None, cookies);
    if let Ok(value) = HeaderValue::from_str(location) {
        res.headers_mut().insert(header::LOCATION, value);
    }
    res.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(res)
}

// Problems go back to the login page as a short code (never free text).
pub(super) fn back_to_login(code: &str, cookies: Vec<String>) -> Reply {
    redirect(
        &format!("/login?error={}", tylix_mail::mime::encode_uri_component(code)),
        cookies,
    )
}

fn provider_for(state: &AuthState, headers: &HeaderMap, id: &str) -> Result<Provider, &'static str> {
    let Some(oauth::Listed { name, env, secret, .. }) = oauth::listed(&state.env).into_iter().find(|p| p.id == id)
    else {
        return Err("oauth_unknown");
    };
    let client_id = state.env.get_non_empty(&format!("{env}_CLIENT_ID"));
    let client_secret = state.env.get_non_empty(&format!("{env}_{secret}"));
    let base = if state.app_url_set {
        state.app_url.clone()
    } else {
        let host = headers
            .get("host")
            .and_then(|h| h.to_str().ok())
            .unwrap_or("localhost:3000");
        format!("http://{host}")
    };
    let redirect_uri = format!("{}/api/auth/oauth/{id}/callback", base.trim_end_matches('/'));
    let (Some(client_id), Some(client_secret)) = (client_id, client_secret) else {
        tracing::warn!(
            "[auth] {name} sign-in isn't configured. Set {env}_CLIENT_ID and {env}_{secret} in .env, and register {redirect_uri} as the callback URL with {name}."
        );
        return Err("oauth_unavailable");
    };
    Provider::preset(id, &state.env, client_id, client_secret, redirect_uri).ok_or("oauth_unknown")
}

fn log_failure(provider: &Provider, err: &oauth::OAuthError) {
    tracing::warn!(
        "[auth] {} sign-in failed ({}): {}",
        provider.name,
        err.code,
        err.message
    );
}

fn state_cookie_secure(state: &AuthState, info: &RequestInfo) -> bool {
    state.production || info.secure
}

pub(super) async fn oauth_providers(Extension(shared): Extension<Arc<Shared>>) -> Reply {
    let state = auth(&shared)?;
    let providers: Vec<Value> = oauth::listed(&state.env)
        .iter()
        .map(|p| {
            let set = |k: &str| state.env.get_non_empty(&format!("{}_{k}", p.env)).is_some();
            json!({ "id": p.id, "name": p.name, "enabled": set("CLIENT_ID") && set(p.secret) })
        })
        .collect();
    ok(json!({ "providers": providers }))
}

pub(super) async fn oauth_start(
    Extension(shared): Extension<Arc<Shared>>,
    info: RequestInfo,
    headers: HeaderMap,
    Path(provider): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Reply {
    let state = auth(&shared)?;
    let mut provider = match provider_for(state, &headers, &provider) {
        Ok(p) => p,
        Err(code) => return back_to_login(code, Vec::new()),
    };
    if let Err(err) = oidc::ready(&mut provider).await {
        log_failure(&provider, &err);
        return back_to_login("oauth_failed", Vec::new());
    }
    let return_to = query.get("returnTo").map_or("/dashboard", String::as_str);
    let (url, cookie) = oauth::start(&state.sealer, &provider, state_cookie_secure(state, &info), return_to);
    redirect(&url, vec![cookie])
}

pub(super) async fn oauth_callback(
    Extension(shared): Extension<Arc<Shared>>,
    info: RequestInfo,
    headers: HeaderMap,
    Path(provider): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Reply {
    let state = auth(&shared)?;
    let limit = state.oauth_limiter.hit(&state.store, &info.ip).await?;
    if !limit.allowed {
        return back_to_login("oauth_rate_limited", Vec::new());
    }
    let mut provider = match provider_for(state, &headers, &provider) {
        Ok(p) => p,
        Err(code) => return back_to_login(code, Vec::new()),
    };
    let secure = state_cookie_secure(state, &info);
    let clear = vec![oauth::clear_state(secure)];
    let cookie = first_cookie(&headers, &oauth::state_cookie(secure));
    let ready = oidc::ready(&mut provider).await;
    if let Err(err) = ready.as_ref()
        && query.get("error").is_none_or(String::is_empty)
    {
        log_failure(&provider, err);
        return back_to_login("oauth_failed", clear);
    }
    let result = match oauth::callback(&state.sealer, &provider, &query, cookie.as_deref()).await {
        Ok(result) => result,
        Err(err) if err.code == "provider_error" => return back_to_login("oauth_cancelled", clear),
        Err(err) => {
            log_failure(&provider, &err);
            return back_to_login("oauth_failed", clear);
        }
    };
    let user = match user_for_profile(state, &result.profile).await? {
        Ok(user) => user,
        Err(code) => return back_to_login(code, clear),
    };
    let visit = Visit {
        shared: &shared,
        state,
        info: &info,
        headers: &headers,
    };
    let sign_in = visit.sign_in(&user, provider.id, true).await?;
    let location = sign_in.location(result.return_to);
    let mut cookies = clear;
    cookies.extend(sign_in.cookies);
    redirect(&location, cookies)
}

// userForOAuthProfile: the linked account, else the account with the same
// (provider-verified) email, else a new one.
async fn user_for_profile(
    state: &AuthState,
    profile: &oauth::Profile,
) -> Result<Result<Map<String, Value>, &'static str>, Error> {
    let key = format!("{}:{}", profile.provider, profile.id);
    if let Some(linked) = state
        .db
        .table("oauth_accounts")
        .where_eq("provider_key", key.clone())
        .first()
        .await?
    {
        let user_id = linked.get("user_id").cloned().unwrap_or(Value::Null);
        if let Some(user) = users::find(&state.db, &user_id).await? {
            return Ok(Ok(user));
        }
        // Its user was deleted.
        state
            .db
            .table("oauth_accounts")
            .where_eq("id", linked.get("id").cloned().unwrap_or(Value::Null))
            .delete()
            .await?;
    }
    // Only an address the provider verified may be matched or used:
    // otherwise anyone could take over an account by putting its email on
    // their own profile.
    let email = normalize_email(profile.email.as_deref().unwrap_or_default());
    if email.is_empty() {
        return Ok(Err("oauth_no_email"));
    }
    if !profile.email_verified {
        return Ok(Err("oauth_email_unverified"));
    }
    let mut user = users::find_by_email(&state.db, &email).await?;
    if let Some(existing) = &user {
        claim(state, existing).await?;
    }
    if user.is_none() {
        let name = profile
            .name
            .clone()
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| email.split('@').next().unwrap_or_default().to_string());
        let created = users::create(&state.db, &json!(name), &email, tylix_auth::random_token(32)).await?;
        users::mark_verified(&state.db, &users::id_of(&created)).await?;
        user = Some(created);
    }
    let Some(user) = user else {
        return Ok(Err("oauth_failed"));
    };
    let linked = state
        .db
        .table("oauth_accounts")
        .create(tylix_db::row! {
            "provider_key" => key.clone(),
            "provider" => profile.provider.clone(),
            "provider_user_id" => profile.id.clone(),
            "user_id" => users::id_of(&user),
            "email" => profile.email.clone().map_or(Value::Null, Value::from),
        })
        .await;
    if let Err(err) = linked {
        // Two callbacks raced and the other one linked it first.
        if state
            .db
            .table("oauth_accounts")
            .where_eq("provider_key", key)
            .first()
            .await?
            .is_none()
        {
            return Err(err.into());
        }
    }
    Ok(Ok(user))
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
    info: RequestInfo,
    headers: HeaderMap,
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
    let problems = password_problems(
        state,
        &password,
        &[users::text(&row, "email"), users::text(&row, "name")],
    )
    .await;
    if !problems.is_empty() {
        return invalid(Map::from_iter([("password".into(), json!(problems))]));
    }
    let id = users::id_of(&row);
    users::update_password(&state.db, &id, password).await?;
    state.sessions.revoke_all(&id, user.session_id.as_deref()).await?;
    let visit = Visit {
        shared: &shared,
        state,
        info: &info,
        headers: &headers,
    };
    let event = visit.record("password.changed", id, None).await;
    visit.notify(
        &row,
        "Your password was changed",
        "The password of your account was changed. Other devices were signed out.",
        &event,
    );
    ok(json!({ "ok": true, "message": "Password changed. You have been signed out on other devices." }))
}
