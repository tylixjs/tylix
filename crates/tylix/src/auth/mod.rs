//! Sign-up, login and sessions: the endpoints of the AuthController that
//! `tylix make:auth` generates for the Node backend, on the same tables,
//! cookies and tokens (`rfcs/0001-rust-backend.md`, step R3). Someone who
//! logs in on a Node server refreshes on a Rust one, and the other way
//! round.
//!
//! | Route | |
//! |---|---|
//! | `POST /api/register` | creates the user, queues the welcome email, sends the verification link |
//! | `POST /api/login` | signs in (throttled per account+IP, account and IP) |
//! | `POST /api/auth/refresh` | rotates the refresh token |
//! | `POST /api/auth/logout` | ends this session |
//! | `POST /api/auth/logout-all` | ends every session of the user |
//! | `GET /api/me` | the signed-in user (with `access` when the app has roles) |
//! | `GET /api/auth/sessions`, `DELETE /api/auth/sessions/:id` | the user's devices |
//! | `GET /api/auth/verify-email` | the link in the verification email |
//! | `POST /api/auth/resend-verification` | a new verification link |
//! | `POST /api/auth/forgot-password`, `POST /api/auth/reset-password` | password reset by email |
//! | `POST /api/auth/change-password` | keeps this session, ends the others |
//! | `GET /api/auth/activity` | recent sign-ins and changes to the account |
//! | `POST /api/auth/magic-link` | mails a link that signs in, once |
//! | `GET /api/auth/magic-link`, `POST /api/auth/magic-link/confirm` | the page the link opens, and its button |
//! | `GET /api/auth/passkeys`, `DELETE /api/auth/passkeys/:id` | the user's passkeys |
//! | `POST /api/auth/passkeys/options`, `POST /api/auth/passkeys` | adds one |
//! | `POST /api/auth/passkey/options`, `POST /api/auth/passkey/login` | signs in with one |
//! | `GET /api/auth/two-factor` | whether two-factor sign-in is on |
//! | `POST /api/auth/two-factor`, `.../confirm` | turns it on |
//! | `POST /api/auth/two-factor/challenge` | the second step of a sign-in: a code |
//! | `POST /api/auth/two-factor/recovery-codes`, `.../disable` | new recovery codes, off |
//! | `GET /api/auth/providers` | which social sign-ins are configured |
//! | `GET /api/auth/oauth/:provider`, `.../callback` | "Continue with Google / GitHub", an OpenID Connect issuer, Apple |
//!
//! Passwords are checked against Have I Been Pwned when
//! `AUTH_CHECK_BREACHED_PASSWORDS=true` (or `auth.checkBreachedPasswords`),
//! and access tokens of controllers made before 1.5 (two-part tokens) are
//! still accepted, as in Node.
//!
//! Routes of your own take [`AuthUser`] to require a signed-in user:
//!
//! ```ignore
//! async fn mine(user: AuthUser, ctx: Ctx) -> Result<Json<Vec<Row>>, Error> {
//!     Ok(Json(ctx.db()?.table("posts").where_eq("user_id", user.user_id.clone()).get().await?))
//! }
//! ```

mod activity;
mod controller;
mod cookies;
mod magic;
mod oauth;
mod oidc;
mod passkeys;
mod password_resets;
pub mod rules;
pub mod sessions;
mod two_factor;
pub mod users;

use std::sync::Arc;

use crate::api::Router;
pub use crate::permissions::{Access, Permissions};
use axum::extract::FromRequestParts;
use axum::http::StatusCode;
use axum::http::request::Parts;
use axum::response::{IntoResponse, Response};
use serde_json::{Map, Value, json};
use tylix_auth::{TokenError, VerifyOptions};
use tylix_db::Db;

use crate::ratelimit::{Limiter, LoginThrottle, Tries};
use crate::shared::Shared;
use crate::store::Store;
pub use activity::AuthEvent;
pub(crate) use activity::EventHooks;
pub use sessions::{SessionSettings, Sessions};

/// The default secret of a new app. It is public, so production refuses
/// it (as `tylix start` does).
pub const DEV_AUTH_SECRET: &str = "tylix-dev-secret-change-me";

/// Everything the auth routes share.
#[derive(Debug)]
pub struct AuthState {
    pub sessions: Sessions,
    pub(crate) db: Db,
    pub(crate) store: Store,
    pub(crate) mailer: tylix_mail::Mailer,
    pub(crate) sealer: tylix_auth::Sealer,
    pub(crate) env: tylix_core::Env,
    pub(crate) permissions: Option<crate::permissions::Permissions>,
    pub(crate) throttle: LoginThrottle,
    pub(crate) register_limiter: Limiter,
    pub(crate) change_password_limiter: Limiter,
    pub(crate) forgot_ip_limiter: Limiter,
    pub(crate) forgot_email_limiter: Limiter,
    pub(crate) resend_ip_limiter: Limiter,
    pub(crate) resend_email_limiter: Limiter,
    pub(crate) oauth_limiter: Limiter,
    pub(crate) magic_ip_limiter: Limiter,
    pub(crate) magic_email_limiter: Limiter,
    pub(crate) magic_use_limiter: Limiter,
    pub(crate) passkey_limiter: Limiter,
    pub(crate) two_factor_tries: Tries,
    pub(crate) event_hooks: EventHooks,
    /// APP_URL (or app.url), for the links in emails.
    pub(crate) app_url: String,
    /// Whether APP_URL was set (the OAuth callback otherwise uses the
    /// request's host, as Node does).
    pub(crate) app_url_set: bool,
    /// `auth.checkBreachedPasswords` / AUTH_CHECK_BREACHED_PASSWORDS.
    pub(crate) check_breached: bool,
    pub(crate) production: bool,
}

/// What [`AuthState::new`] needs besides the sessions.
pub(crate) struct AuthParts {
    pub db: Db,
    pub store: Store,
    pub mailer: tylix_mail::Mailer,
    pub env: tylix_core::Env,
    pub permissions: Option<crate::permissions::Permissions>,
    pub production: bool,
    pub event_hooks: EventHooks,
}

impl AuthState {
    pub(crate) fn new(sessions: Sessions, parts: AuthParts) -> Self {
        let env = parts.env;
        let app_url_raw = env.get_non_empty("APP_URL");
        let app_url = app_url_raw
            .clone()
            .unwrap_or_else(|| "http://localhost:3000".into())
            .trim_end_matches('/')
            .to_string();
        let check_breached = match env.get_non_empty("AUTH_CHECK_BREACHED_PASSWORDS") {
            Some(v) => v == "true",
            None => env.config("auth.checkBreachedPasswords") == Some(&Value::Bool(true)),
        };
        let sealer = tylix_auth::Sealer::new(sessions.signer().keyring().clone());
        Self {
            sessions,
            db: parts.db,
            store: parts.store,
            mailer: parts.mailer,
            sealer,
            permissions: parts.permissions,
            throttle: LoginThrottle::default(),
            register_limiter: Limiter::new("register", 20, 3_600_000),
            change_password_limiter: Limiter::new("change-password", 10, 15 * 60_000),
            forgot_ip_limiter: Limiter::new("forgot-password-ip", 10, 15 * 60_000),
            forgot_email_limiter: Limiter::new("forgot-password-email", 5, 3_600_000),
            resend_ip_limiter: Limiter::new("resend-verification-ip", 10, 15 * 60_000),
            resend_email_limiter: Limiter::new("resend-verification-email", 3, 3_600_000),
            oauth_limiter: Limiter::new("oauth-callback", 30, 15 * 60_000),
            magic_ip_limiter: Limiter::new("magic-link-ip", 10, 15 * 60_000),
            magic_email_limiter: Limiter::new("magic-link-email", 5, 3_600_000),
            magic_use_limiter: Limiter::new("magic-link-use", 30, 15 * 60_000),
            passkey_limiter: Limiter::new("passkey-login", 30, 15 * 60_000),
            two_factor_tries: Tries::new("two-factor", 5, 15 * 60_000),
            event_hooks: parts.event_hooks,
            app_url,
            app_url_set: app_url_raw.is_some(),
            check_breached,
            production: parts.production,
            env,
        }
    }
}

/// Registers the auth routes. They are listed for the typed client
/// without types: the client generator knows their bodies and responses.
pub(crate) fn routes(r: &mut Router) {
    use controller::*;
    use magic::{confirm_magic_link, magic_link, show_magic_link};
    use passkeys::*;
    use two_factor::{challenge, confirm, disable, new_recovery_codes, setup, status};
    let http = r.untyped();
    http.post("/api/register", register)
        .post("/api/login", login)
        .post("/api/auth/refresh", refresh)
        .post("/api/auth/logout", logout)
        .get("/api/auth/verify-email", verify_email)
        .post("/api/auth/forgot-password", forgot_password)
        .post("/api/auth/reset-password", reset_password)
        .get("/api/me", me)
        .post("/api/auth/resend-verification", resend_verification)
        .get("/api/auth/sessions", sessions)
        .delete("/api/auth/sessions/:id", revoke_session)
        .post("/api/auth/logout-all", logout_all)
        .post("/api/auth/change-password", change_password)
        .get("/api/auth/providers", oauth_providers)
        .get("/api/auth/oauth/:provider", oauth_start)
        .get("/api/auth/oauth/:provider/callback", oauth_callback)
        .post("/api/auth/oauth/:provider/callback", oidc::oauth_form_callback)
        .get("/api/auth/activity", recent_activity)
        .post("/api/auth/magic-link", magic_link)
        .get("/api/auth/magic-link", show_magic_link)
        .post("/api/auth/magic-link/confirm", confirm_magic_link)
        .get("/api/auth/passkeys", passkeys)
        .post("/api/auth/passkeys/options", passkey_options)
        .post("/api/auth/passkeys", add_passkey)
        .delete("/api/auth/passkeys/:id", remove_passkey)
        .post("/api/auth/passkey/options", passkey_login_options)
        .post("/api/auth/passkey/login", passkey_login)
        .get("/api/auth/two-factor", status)
        .post("/api/auth/two-factor", setup)
        .post("/api/auth/two-factor/confirm", confirm)
        .post("/api/auth/two-factor/recovery-codes", new_recovery_codes)
        .post("/api/auth/two-factor/disable", disable)
        .post("/api/auth/two-factor/challenge", challenge);
    for (method, pattern, auth) in [
        ("POST", "/api/register", false),
        ("POST", "/api/login", false),
        ("POST", "/api/auth/refresh", false),
        ("POST", "/api/auth/logout", false),
        ("GET", "/api/auth/verify-email", false),
        ("POST", "/api/auth/forgot-password", false),
        ("POST", "/api/auth/reset-password", false),
        ("GET", "/api/me", true),
        ("POST", "/api/auth/resend-verification", false),
        ("GET", "/api/auth/sessions", true),
        ("DELETE", "/api/auth/sessions/:id", true),
        ("POST", "/api/auth/logout-all", true),
        ("POST", "/api/auth/change-password", true),
        ("GET", "/api/auth/providers", false),
        ("GET", "/api/auth/oauth/:provider", false),
        ("GET", "/api/auth/oauth/:provider/callback", false),
        ("POST", "/api/auth/oauth/:provider/callback", false),
        ("GET", "/api/auth/activity", true),
        ("POST", "/api/auth/magic-link", false),
        ("GET", "/api/auth/magic-link", false),
        ("POST", "/api/auth/magic-link/confirm", false),
        ("GET", "/api/auth/passkeys", true),
        ("POST", "/api/auth/passkeys/options", true),
        ("POST", "/api/auth/passkeys", true),
        ("DELETE", "/api/auth/passkeys/:id", true),
        ("POST", "/api/auth/passkey/options", false),
        ("POST", "/api/auth/passkey/login", false),
        ("GET", "/api/auth/two-factor", true),
        ("POST", "/api/auth/two-factor", true),
        ("POST", "/api/auth/two-factor/confirm", true),
        ("POST", "/api/auth/two-factor/recovery-codes", true),
        ("POST", "/api/auth/two-factor/disable", true),
        ("POST", "/api/auth/two-factor/challenge", false),
    ] {
        r.document(method, pattern, auth);
    }
}

/// The signed-in user of a request, as `requireAuth` puts it in
/// `req.user`: the access token's claims (`userId`, `sid`, ...). Taking it
/// in a handler makes the route answer `401` without a valid session.
#[derive(Debug, Clone)]
pub struct AuthUser {
    /// `req.user.userId`.
    pub user_id: Value,
    /// The session id (`req.user.sid`).
    pub session_id: Option<String>,
    /// Every claim of the access token.
    pub claims: Map<String, Value>,
}

impl AuthUser {
    /// The user as a permissions subject (`{ "id": user_id }`).
    pub fn subject(&self) -> Value {
        json!({ "id": self.user_id })
    }
}

fn unauthorized(message: &str) -> Response {
    (StatusCode::UNAUTHORIZED, axum::Json(json!({ "error": message }))).into_response()
}

/// `.auth()` on a route: the request goes on only with a valid session,
/// and the handler finds the user already checked.
pub(crate) async fn require_auth(req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let (mut parts, body) = req.into_parts();
    match AuthUser::from_request_parts(&mut parts, &()).await {
        Ok(user) => {
            parts.extensions.insert(user);
            next.run(axum::extract::Request::from_parts(parts, body)).await
        }
        Err(res) => res,
    }
}

/// `.permission(name)` on a route (after `.auth()`).
pub(crate) async fn require_permission(
    req: axum::extract::Request,
    next: axum::middleware::Next,
    permission: Arc<str>,
) -> Response {
    let (mut parts, body) = req.into_parts();
    let user = match AuthUser::from_request_parts(&mut parts, &()).await {
        Ok(user) => user,
        Err(res) => return res,
    };
    let Some(permissions) = parts
        .extensions
        .get::<Arc<Shared>>()
        .and_then(|s| s.permissions.clone())
    else {
        return tylix_http::Error::internal(
            "route .permission() needs roles and permissions: run `tylix make:permissions`",
        )
        .into_response();
    };
    match permissions.can(&user.subject(), &permission, None).await {
        Ok(true) => next.run(axum::extract::Request::from_parts(parts, body)).await,
        Ok(false) => (
            StatusCode::FORBIDDEN,
            axum::Json(json!({ "error": "You do not have permission to do that.", "required": &*permission })),
        )
            .into_response(),
        Err(err) => {
            tracing::error!("[permissions] check failed: {err}");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                axum::Json(json!({ "error": "Couldn't check your permissions." })),
            )
                .into_response()
        }
    }
}

impl<S: Send + Sync> FromRequestParts<S> for AuthUser {
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        // Already checked by the route's .auth() guard.
        if let Some(user) = parts.extensions.get::<AuthUser>() {
            return Ok(user.clone());
        }
        let Some(auth) = parts
            .extensions
            .get::<Arc<Shared>>()
            .and_then(|shared| shared.auth.clone())
        else {
            return Err(tylix_http::Error::internal("AuthUser needs App::auth()").into_response());
        };
        // The access cookie first, then "Authorization: Bearer <token>".
        let cookie = cookies::last_value(&parts.headers, cookies::ACCESS).filter(|t| !t.is_empty());
        let bearer = parts
            .headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|h| {
                let mut split = h.split(' ');
                let scheme = split.next()?;
                let token = split.next()?;
                (scheme.eq_ignore_ascii_case("bearer") && !token.is_empty()).then(|| token.to_string())
            });
        let Some(token) = cookie.or(bearer) else {
            return Err(unauthorized("Not authenticated."));
        };
        match token.split('.').count() {
            3 => {}
            // Two-part tokens of controllers older than 1.5, signed with
            // the secret itself (verifyAccessToken's legacy branch): no
            // session to check.
            2 => {
                let secret = auth.sessions.signer().keyring().primary_secret().to_string();
                return match tylix_auth::legacy::verify_legacy_access_token(&token, &secret) {
                    Ok(claims) => Ok(AuthUser {
                        user_id: claims.get("userId").cloned().unwrap_or(Value::Null),
                        session_id: None,
                        claims,
                    }),
                    Err(message) => Err(unauthorized(message)),
                };
            }
            _ => return Err(unauthorized("Malformed token")),
        }
        let claims = match auth.sessions.signer().verify(&token, &VerifyOptions::access()) {
            Ok(claims) => claims,
            Err(err) => return Err(unauthorized(TokenError::message(&err))),
        };
        let session_id = claims.get("sid").and_then(Value::as_str).map(str::to_string);
        if let Some(sid) = &session_id {
            let uid = claims.get("uid").cloned().unwrap_or(Value::Null);
            match auth.sessions.is_active(sid, &uid).await {
                Ok(true) => {}
                Ok(false) => return Err(unauthorized("Session ended")),
                Err(err) => {
                    tracing::error!("[auth] token check failed: {err}");
                    return Err((
                        StatusCode::INTERNAL_SERVER_ERROR,
                        axum::Json(json!({ "error": "Couldn't check your session." })),
                    )
                        .into_response());
                }
            }
        }
        Ok(AuthUser {
            user_id: claims.get("userId").cloned().unwrap_or(Value::Null),
            session_id,
            claims,
        })
    }
}
