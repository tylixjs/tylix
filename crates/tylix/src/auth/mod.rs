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
//! | `GET /api/me` | the signed-in user |
//! | `GET /api/auth/sessions`, `DELETE /api/auth/sessions/:id` | the user's devices |
//! | `GET /api/auth/verify-email` | the link in the verification email |
//! | `POST /api/auth/change-password` | keeps this session, ends the others |
//!
//! Not in Rust yet: forgot/reset password and resending the verification
//! email (they need mail, step R5), social sign-in, and roles and
//! permissions on `/api/me`.
//!
//! Routes of your own take [`AuthUser`] to require a signed-in user:
//!
//! ```ignore
//! async fn mine(user: AuthUser, ctx: Ctx) -> Result<Json<Vec<Row>>, Error> {
//!     Ok(Json(ctx.db()?.table("posts").where_eq("user_id", user.user_id.clone()).get().await?))
//! }
//! ```

mod controller;
mod cookies;
pub mod rules;
pub mod sessions;
pub mod users;

use std::sync::Arc;

use crate::api::Router;
use axum::extract::FromRequestParts;
use axum::http::StatusCode;
use axum::http::request::Parts;
use axum::response::{IntoResponse, Response};
use serde_json::{Map, Value, json};
use tylix_auth::{TokenError, VerifyOptions};
use tylix_db::Db;

use crate::ratelimit::{Limiter, LoginThrottle};
use crate::shared::Shared;
use crate::store::Store;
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
    pub(crate) throttle: LoginThrottle,
    pub(crate) register_limiter: Limiter,
    pub(crate) change_password_limiter: Limiter,
    /// APP_URL, for the links in emails.
    pub(crate) app_url: String,
    pub(crate) mail_driver: String,
}

impl AuthState {
    pub(crate) fn new(sessions: Sessions, db: Db, store: Store, app_url: String, mail_driver: String) -> Self {
        Self {
            sessions,
            db,
            store,
            throttle: LoginThrottle::default(),
            register_limiter: Limiter::new("register", 20, 3_600_000),
            change_password_limiter: Limiter::new("change-password", 10, 15 * 60_000),
            app_url,
            mail_driver,
        }
    }
}

/// Registers the auth routes. They are listed for the typed client
/// without types: the client generator knows their bodies and responses.
pub(crate) fn routes(r: &mut Router) {
    use controller::*;
    let http = r.untyped();
    http.post("/api/register", register)
        .post("/api/login", login)
        .post("/api/auth/refresh", refresh)
        .post("/api/auth/logout", logout)
        .get("/api/auth/verify-email", verify_email)
        .get("/api/me", me)
        .get("/api/auth/sessions", sessions)
        .delete("/api/auth/sessions/:id", revoke_session)
        .post("/api/auth/logout-all", logout_all)
        .post("/api/auth/change-password", change_password);
    for (method, pattern, auth) in [
        ("POST", "/api/register", false),
        ("POST", "/api/login", false),
        ("POST", "/api/auth/refresh", false),
        ("POST", "/api/auth/logout", false),
        ("GET", "/api/auth/verify-email", false),
        ("GET", "/api/me", true),
        ("GET", "/api/auth/sessions", true),
        ("DELETE", "/api/auth/sessions/:id", true),
        ("POST", "/api/auth/logout-all", true),
        ("POST", "/api/auth/change-password", true),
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

fn unauthorized(message: &str) -> Response {
    (StatusCode::UNAUTHORIZED, axum::Json(json!({ "error": message }))).into_response()
}

// verifyTylixAccessToken's answer for a token that isn't a JWT.
fn legacy_token_error(token: &str) -> &'static str {
    let canonical = |s: &str| {
        !s.is_empty()
            && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            && tylix_auth::base64url_decode(s).is_some_and(|bytes| tylix_auth::base64url_encode(bytes) == s)
    };
    match token.split('.').collect::<Vec<_>>()[..] {
        // Two-part tokens of controllers older than 1.5: never signed by
        // this backend's keys.
        [payload, signature] if canonical(payload) && canonical(signature) => "Invalid signature",
        _ => "Malformed token",
    }
}

impl<S: Send + Sync> FromRequestParts<S> for AuthUser {
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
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
        if token.split('.').count() != 3 {
            return Err(unauthorized(legacy_token_error(&token)));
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
