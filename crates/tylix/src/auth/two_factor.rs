//! Signing in with a second step: `createTwoFactor` in `@tylix/auth` and
//! the `twoFactor` methods of the generated AuthController, on the same
//! table (`auth_two_factor`), cookie and counters, so a sign-in begun on a
//! Node server finishes on a Rust one.
//!
//! A password, a link or a provider proves the first step. The browser then
//! gets a cookie that says so instead of a session, which starts once a
//! code from the authenticator app (or a recovery code) is accepted. Each
//! code works once, and an account gets five tries per 15 minutes.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use axum::Extension;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::Response;
use serde_json::{Map, Value, json};
use tylix_auth::cookies::{expire_cookie, set_cookie};
use tylix_auth::mfa::{
    TotpUri, VerifyTotpOptions, generate_recovery_codes, generate_totp_secret, totp_uri, verify_recovery_code,
    verify_totp,
};
use tylix_auth::{SignOptions, VerifyOptions};
use tylix_core::time::{iso_from_ms, now_iso};
use tylix_db::{DbError, Row, row};
use tylix_http::{Error, JsonBody, RequestInfo};

use super::activity::{Visit, host_cookie, sha256_hex};
use super::controller::{Reply, auth, error, field, invalid, ok, reply, text, too_many};
use super::magic::first_cookie;
use super::sessions::{js_string, time};
use super::{AuthState, AuthUser, users};
use crate::shared::Shared;

const TABLE: &str = "auth_two_factor";
const COOKIE: &str = "auth.two-factor";
const TYPE: &str = "two-factor";
const PURPOSE: &str = "totp";
const TTL_SECONDS: u64 = 10 * 60;
const RECOVERY_CODES: usize = 10;
const ALREADY_ON: &str = "Two-factor sign-in is already on.";

/// What signing in led to: a session, or waiting for the code.
pub(super) struct SignIn {
    pub cookies: Vec<String>,
    waiting: bool,
}

impl SignIn {
    /// The answer to code that signed someone in.
    pub fn answer(self, user: &Row) -> Response {
        let body = if self.waiting {
            json!({ "twoFactor": true })
        } else {
            json!({ "user": users::safe(user) })
        };
        reply(StatusCode::OK, Some(body), self.cookies)
    }

    /// Where a browser goes: on, or to the login page's second step.
    pub fn location(&self, return_to: String) -> String {
        if self.waiting {
            format!(
                "/login?two_factor=1&next={}",
                tylix_mail::mime::encode_uri_component(&return_to)
            )
        } else {
            return_to
        }
    }
}

impl Visit<'_> {
    /// `AuthController.signIn`, for someone who proved who they are with a
    /// password, a link or a provider: starts their session or, when their
    /// account has two-factor sign-in, starts waiting for the code.
    pub async fn sign_in(&self, user: &Row, method: &str, persistent: bool) -> Result<SignIn, Error> {
        let id = users::id_of(user);
        if active(self.state, &id).await?.is_none() {
            return Ok(SignIn {
                cookies: self.start_session(user, method, persistent).await?,
                waiting: false,
            });
        }
        let mut claims = Map::new();
        claims.insert("uid".into(), id);
        claims.insert("m".into(), method.into());
        claims.insert("p".into(), persistent.into());
        claims.insert("f".into(), fingerprint(user).into());
        let token = self
            .state
            .sessions
            .signer()
            .sign(claims, &SignOptions::of_type(TYPE, TTL_SECONDS));
        let name = host_cookie(COOKIE, self.secure());
        Ok(SignIn {
            cookies: vec![set_cookie(&name, &token, "/", Some(TTL_SECONDS), self.secure())],
            waiting: true,
        })
    }

    async fn two_factor_changed(
        &self,
        user_id: &Value,
        kind: &'static str,
        title: &str,
        message: &str,
    ) -> Result<(), Error> {
        let event = self.record(kind, user_id.clone(), None).await;
        if let Some(user) = users::find(&self.state.db, user_id).await? {
            self.notify(&user, title, message, &event);
        }
        Ok(())
    }
}

// A new password ends sign-ins that were waiting for their code.
fn fingerprint(user: &Row) -> String {
    sha256_hex(&format!("two-factor:{}", users::text(user, "password")))[..32].to_string()
}

// The user's row, confirmed or not. Only a database without the table
// counts as "off": any other error is one, so trouble with the database
// never skips the second step.
async fn find(state: &AuthState, user_id: &Value) -> Result<Option<Row>, DbError> {
    static WARNED: AtomicBool = AtomicBool::new(false);
    match state.db.table(TABLE).where_eq("user_id", user_id.clone()).first().await {
        Err(err) if err.is_missing_table() => {
            if !WARNED.swap(true, Ordering::Relaxed) {
                tracing::warn!(
                    "[auth] Two-factor sign-in is off: there is no auth_two_factor table. Run \"tylix make:auth\" and \"tylix migrate\" to add it."
                );
            }
            Ok(None)
        }
        found => found,
    }
}

async fn active(state: &AuthState, user_id: &Value) -> Result<Option<Row>, DbError> {
    let row = find(state, user_id).await?;
    Ok(row.filter(|row| time(row, "confirmed_at").is_some()))
}

fn recovery_hashes(row: &Row) -> Vec<String> {
    let stored = row.get("recovery_codes").and_then(Value::as_str).unwrap_or("[]");
    serde_json::from_str(stored).unwrap_or_default()
}

// The time step of a right code.
fn verify_secret(state: &AuthState, row: &Row, code: &str) -> Option<i64> {
    let sealed = row.get("secret").and_then(Value::as_str)?;
    let secret = state.sealer.unseal(sealed, PURPOSE)?;
    let options = VerifyTotpOptions {
        last_used_step: Some(row.get("last_step").and_then(Value::as_i64).unwrap_or(0)),
        ..VerifyTotpOptions::default()
    };
    verify_totp(code, secret.as_str()?, &options).step
}

// Check-and-set: true for the one request that changed the row from what
// it read.
async fn swap(state: &AuthState, row: &Row, column: &str, values: Row) -> Result<bool, DbError> {
    let read = |name: &str| row.get(name).cloned().unwrap_or(Value::Null);
    let changed = state
        .db
        .table(TABLE)
        .where_eq("id", read("id"))
        .where_eq(column, read(column))
        .touch_update(values)
        .await?;
    Ok(changed == 1)
}

// What a code led to.
enum Checked<T> {
    Right(T),
    Wrong { last_try: bool },
    Wait { seconds: u64 },
}

// One try with a code, counted for the account.
async fn attempt<T>(
    state: &AuthState,
    user_id: &Value,
    verify: impl Future<Output = Result<Option<T>, Error>>,
) -> Result<Checked<T>, Error> {
    let account = js_string(user_id);
    let (verdict, last_try) = state.two_factor_tries.take(&state.store, &account).await?;
    if !verdict.allowed {
        return Ok(Checked::Wait {
            seconds: verdict.retry_after_seconds,
        });
    }
    let Some(result) = verify.await? else {
        return Ok(Checked::Wrong { last_try });
    };
    state.two_factor_tries.reset(&state.store, &account).await?;
    Ok(Checked::Right(result))
}

enum Used {
    App,
    Recovery { left: usize },
}

// Takes a code from the app, or a recovery code, and uses it up.
async fn check(state: &AuthState, user_id: &Value, code: &str) -> Result<Checked<Used>, Error> {
    attempt(state, user_id, async {
        let Some(row) = active(state, user_id).await? else {
            return Ok(None);
        };
        let code: String = code.split_whitespace().collect();
        if code.len() == 6 && code.bytes().all(|b| b.is_ascii_digit()) {
            let Some(step) = verify_secret(state, &row, &code) else {
                return Ok(None);
            };
            let won = swap(state, &row, "last_step", row! { "last_step" => step }).await?;
            return Ok(won.then_some(Used::App));
        }
        let mut hashes = recovery_hashes(&row);
        let Some(index) = verify_recovery_code(&code, &hashes) else {
            return Ok(None);
        };
        hashes.remove(index);
        let values = row! { "recovery_codes" => json!(hashes).to_string() };
        let won = swap(state, &row, "recovery_codes", values).await?;
        Ok(won.then_some(Used::Recovery { left: hashes.len() }))
    })
    .await
}

fn code_of(body: &Value) -> String {
    match field(body, "code") {
        Value::String(code) => code.clone(),
        Value::Number(code) => code.to_string(),
        _ => String::new(),
    }
}

fn one_error(name: &str, message: &str) -> Reply {
    invalid(Map::from_iter([(name.to_string(), json!([message]))]))
}

fn wrong_code() -> Reply {
    one_error("code", "This code is wrong or was used already.")
}

fn wait(seconds: u64) -> Reply {
    too_many(seconds, "Too many wrong codes.")
}

fn secret_answer(body: Value) -> Reply {
    let mut res = ok(body)?;
    res.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(res)
}

// The app's name in the authenticator app.
fn issuer(state: &AuthState) -> String {
    state.env.get_non_empty("APP_NAME").unwrap_or_else(|| {
        let host = state.app_url.split_once("://").map_or("", |(_, rest)| rest);
        let host = host.split(['/', ':']).next().unwrap_or_default();
        if host.is_empty() || !state.app_url_set {
            "localhost".into()
        } else {
            host.into()
        }
    })
}

pub(super) async fn status(Extension(shared): Extension<Arc<Shared>>, user: AuthUser) -> Reply {
    let row = active(auth(&shared)?, &user.user_id).await?;
    ok(json!({
        "enabled": row.is_some(),
        "confirmedAt": row.as_ref().and_then(|row| time(row, "confirmed_at")).map(iso_from_ms),
        "recoveryCodesLeft": row.as_ref().map_or(0, |row| recovery_hashes(row).len()),
    }))
}

pub(super) async fn setup(Extension(shared): Extension<Arc<Shared>>, me: AuthUser, JsonBody(body): JsonBody) -> Reply {
    let state = auth(&shared)?;
    let limit = state
        .change_password_limiter
        .hit(&state.store, &js_string(&me.user_id))
        .await?;
    if !limit.allowed {
        return too_many(limit.retry_after_seconds, "Too many requests.");
    }
    let user = users::find(&state.db, &me.user_id).await?;
    let stored = user.as_ref().map(|u| users::text(u, "password").to_string());
    let matches = users::verify_password(text(&body, "password"), stored).await?;
    let Some(user) = user.filter(|_| matches) else {
        return one_error("password", "Your current password is incorrect.");
    };
    let id = users::id_of(&user);
    if active(state, &id).await?.is_some() {
        return error(StatusCode::CONFLICT, ALREADY_ON);
    }
    let secret = generate_totp_secret();
    let sealed = state.sealer.seal(&json!(secret), PURPOSE, None);
    let table = || state.db.table(TABLE);
    table()
        .where_eq("user_id", id.clone())
        .where_null("confirmed_at")
        .delete()
        .await?;
    let made = table()
        .insert(row! {
            "user_id" => id.clone(),
            "secret" => sealed,
            "last_step" => 0,
            "recovery_codes" => "[]",
            "created_at" => now_iso(),
            "updated_at" => now_iso(),
        })
        .await;
    if let Err(err) = made {
        // user_id is unique: another request was first.
        if active(state, &id).await?.is_some() {
            return error(StatusCode::CONFLICT, ALREADY_ON);
        }
        return Err(err.into());
    }
    let issuer = issuer(state);
    let uri = totp_uri(&TotpUri::new(&secret, &issuer, users::text(&user, "email")));
    secret_answer(json!({ "secret": secret, "uri": uri }))
}

pub(super) async fn confirm(
    Extension(shared): Extension<Arc<Shared>>,
    me: AuthUser,
    info: RequestInfo,
    headers: HeaderMap,
    JsonBody(body): JsonBody,
) -> Reply {
    let state = auth(&shared)?;
    let code = code_of(&body);
    let result = attempt(state, &me.user_id, async {
        let row = find(state, &me.user_id).await?;
        let Some(row) = row.filter(|row| time(row, "confirmed_at").is_none()) else {
            return Ok(None);
        };
        let Some(step) = verify_secret(state, &row, &code) else {
            return Ok(None);
        };
        let (codes, hashes) = generate_recovery_codes(RECOVERY_CODES);
        let values = row! {
            "confirmed_at" => now_iso(),
            "last_step" => step,
            "recovery_codes" => json!(hashes).to_string(),
        };
        Ok(swap(state, &row, "last_step", values).await?.then_some(codes))
    })
    .await?;
    let codes = match result {
        Checked::Right(codes) => codes,
        Checked::Wrong { .. } => return wrong_code(),
        Checked::Wait { seconds } => return wait(seconds),
    };
    let visit = Visit {
        shared: &shared,
        state,
        info: &info,
        headers: &headers,
    };
    visit
        .two_factor_changed(
            &me.user_id,
            "two-factor.enabled",
            "Two-factor sign-in is on",
            "Signing in to your account now also needs a code from your authenticator app.",
        )
        .await?;
    secret_answer(json!({ "ok": true, "recoveryCodes": codes }))
}

pub(super) async fn new_recovery_codes(
    Extension(shared): Extension<Arc<Shared>>,
    me: AuthUser,
    info: RequestInfo,
    headers: HeaderMap,
    JsonBody(body): JsonBody,
) -> Reply {
    let state = auth(&shared)?;
    match check(state, &me.user_id, &code_of(&body)).await? {
        Checked::Right(_) => {}
        Checked::Wrong { .. } => return wrong_code(),
        Checked::Wait { seconds } => return wait(seconds),
    }
    let (codes, hashes) = generate_recovery_codes(RECOVERY_CODES);
    state
        .db
        .table(TABLE)
        .where_eq("user_id", me.user_id.clone())
        .touch_update(row! { "recovery_codes" => json!(hashes).to_string() })
        .await?;
    let visit = Visit {
        shared: &shared,
        state,
        info: &info,
        headers: &headers,
    };
    visit
        .two_factor_changed(
            &me.user_id,
            "two-factor.recovery-codes",
            "New recovery codes were made",
            "The earlier recovery codes of your account no longer work.",
        )
        .await?;
    secret_answer(json!({ "recoveryCodes": codes }))
}

pub(super) async fn disable(
    Extension(shared): Extension<Arc<Shared>>,
    me: AuthUser,
    info: RequestInfo,
    headers: HeaderMap,
    JsonBody(body): JsonBody,
) -> Reply {
    let state = auth(&shared)?;
    match check(state, &me.user_id, &code_of(&body)).await? {
        Checked::Right(_) => {}
        Checked::Wrong { .. } => return wrong_code(),
        Checked::Wait { seconds } => return wait(seconds),
    }
    state
        .db
        .table(TABLE)
        .where_eq("user_id", me.user_id.clone())
        .delete()
        .await?;
    let visit = Visit {
        shared: &shared,
        state,
        info: &info,
        headers: &headers,
    };
    visit
        .two_factor_changed(
            &me.user_id,
            "two-factor.disabled",
            "Two-factor sign-in is off",
            "Signing in to your account no longer needs a code from your authenticator app.",
        )
        .await?;
    ok(json!({ "ok": true }))
}

// The sign-in this browser began: whose, how, and whether it is to be
// remembered. None when there is none, or it expired.
async fn pending(visit: &Visit<'_>) -> Result<Option<(Row, String, bool)>, Error> {
    let state = visit.state;
    let name = host_cookie(COOKIE, visit.secure());
    let claims = first_cookie(visit.headers, &name).and_then(|token| {
        state
            .sessions
            .signer()
            .verify(&token, &VerifyOptions::of_type(TYPE))
            .ok()
    });
    let Some(claims) = claims else {
        return Ok(None);
    };
    let uid = claims.get("uid").cloned().unwrap_or(Value::Null);
    let user = users::find(&state.db, &uid)
        .await?
        .filter(|user| claims.get("f").and_then(Value::as_str) == Some(fingerprint(user).as_str()));
    let method = claims
        .get("m")
        .and_then(Value::as_str)
        .unwrap_or("password")
        .to_string();
    let persistent = claims.get("p") != Some(&Value::Bool(false));
    Ok(user.map(|user| (user, method, persistent)))
}

pub(super) async fn challenge(
    Extension(shared): Extension<Arc<Shared>>,
    info: RequestInfo,
    headers: HeaderMap,
    JsonBody(body): JsonBody,
) -> Reply {
    let state = auth(&shared)?;
    let visit = Visit {
        shared: &shared,
        state,
        info: &info,
        headers: &headers,
    };
    let clear = expire_cookie(&host_cookie(COOKIE, visit.secure()), "/", visit.secure());
    let Some((user, method, persistent)) = pending(&visit).await? else {
        return Ok(reply(
            StatusCode::BAD_REQUEST,
            Some(json!({ "error": "This sign-in has expired. Log in again.", "code": "TWO_FACTOR_EXPIRED" })),
            vec![clear],
        ));
    };
    let id = users::id_of(&user);
    let used = match check(state, &id, &code_of(&body)).await? {
        Checked::Right(used) => used,
        Checked::Wrong { last_try } => {
            let event = visit.record("login.failed", id, Some(TYPE)).await;
            if last_try {
                visit.notify(
                    &user,
                    "Wrong codes for your account",
                    "Someone got past the first step of signing in to your account, then entered several wrong codes. If it wasn't you, change your password.",
                    &event,
                );
            }
            return wrong_code();
        }
        Checked::Wait { seconds } => {
            visit.record("login.failed", id, Some(TYPE)).await;
            return wait(seconds);
        }
    };
    if let Used::Recovery { left } = used {
        let event = visit.record("two-factor.recovery-used", id, None).await;
        let message = format!("Someone signed in to your account with a recovery code. {left} left.");
        visit.notify(&user, "A recovery code was used", &message, &event);
    }
    let mut cookies = vec![clear];
    cookies.extend(visit.start_session(&user, &method, persistent).await?);
    Ok(reply(
        StatusCode::OK,
        Some(json!({ "user": users::safe(&user) })),
        cookies,
    ))
}
