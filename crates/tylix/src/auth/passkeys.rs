//! Passkeys: `createPasskeys` in `@tylix/auth` and the AuthController's
//! endpoints, on the same `passkeys` table and cookie. A passkey belongs to
//! the site's host name: APP_URL's, or PASSKEY_RP_ID to share it between
//! subdomains.

use std::sync::Arc;

use axum::Extension;
use axum::extract::Path;
use axum::http::{HeaderMap, StatusCode};
use serde_json::{Value, json};
use tylix_auth::cookies::{expire_cookie, set_cookie};
use tylix_auth::passkey::{Expected, verify_login, verify_registration};
use tylix_core::time::{iso_from_ms, now_iso};
use tylix_db::{DbError, Direction, Row, row};
use tylix_http::{Error, JsonBody, RequestInfo};

use super::activity::{Visit, host_cookie, sha256_hex};
use super::controller::{Reply, auth, error, field, ok, reply, text, too_many};
use super::magic::first_cookie;
use super::sessions::{js_string, text as column, time};
use super::{AuthState, AuthUser, users};
use crate::shared::Shared;

const COOKIE: &str = "auth.passkey";
const TTL_SECONDS: i64 = 5 * 60;

// The host name passkeys are for, and the origins their answers may come
// from.
fn site(visit: &Visit) -> (String, Vec<String>) {
    let state = visit.state;
    let host = visit
        .headers
        .get("host")
        .and_then(|h| h.to_str().ok())
        .unwrap_or("localhost:3000");
    let base = if state.app_url_set {
        state.app_url.clone()
    } else {
        format!("http://{host}")
    };
    let (rp_id, origin) = match reqwest::Url::parse(&base) {
        Ok(url) => (
            url.host_str().unwrap_or_default().to_string(),
            url.origin().ascii_serialization(),
        ),
        Err(_) => (String::new(), base),
    };
    let mut origins = vec![origin];
    if !state.production {
        // The dev server may run on another port than APP_URL says.
        origins.push(format!("http://{host}"));
    }
    (state.env.get_non_empty("PASSKEY_RP_ID").unwrap_or(rp_id), origins)
}

// A new challenge, and the sealed cookie that brings it back.
fn remember(visit: &Visit, kind: &str, user_id: &Value) -> (String, String) {
    let challenge = tylix_auth::random_token(32);
    let sealed = visit.state.sealer.seal(
        &json!({ "c": challenge, "k": kind, "u": user_id }),
        "passkey",
        Some(TTL_SECONDS),
    );
    let name = host_cookie(COOKIE, visit.secure());
    let cookie = set_cookie(&name, &sealed, "/", Some(TTL_SECONDS as u64), visit.secure());
    (challenge, cookie)
}

// The challenge this browser was given, once: None when there is none for
// this kind and user. The cookie clears it.
async fn recall(visit: &Visit<'_>, kind: &str, user_id: &Value) -> Result<(Option<String>, String), Error> {
    let name = host_cookie(COOKIE, visit.secure());
    let clear = expire_cookie(&name, "/", visit.secure());
    let stored = first_cookie(visit.headers, &name).and_then(|v| visit.state.sealer.unseal(&v, "passkey"));
    let Some(stored) = stored else {
        return Ok((None, clear));
    };
    let challenge = stored.get("c").and_then(Value::as_str).unwrap_or_default();
    let same_user = js_string(stored.get("u").unwrap_or(&Value::Null)) == js_string(user_id);
    if stored.get("k").and_then(Value::as_str) != Some(kind) || !same_user || challenge.is_empty() {
        return Ok((None, clear));
    }
    let key = format!("passkey:{}", sha256_hex(challenge));
    let uses = visit.state.store.increment(&key, 1, Some(TTL_SECONDS * 1000)).await?;
    Ok(((uses == 1).then(|| challenge.to_string()), clear))
}

async fn of_user(state: &AuthState, user_id: &Value) -> Result<Vec<Row>, DbError> {
    state
        .db
        .table("passkeys")
        .where_eq("user_id", user_id.clone())
        .order_by("id", Direction::Asc)
        .get()
        .await
}

// Passkey.toSafeObject.
fn safe(row: &Row) -> Value {
    json!({
        "id": row.get("id"),
        "name": row.get("name"),
        "createdAt": time(row, "created_at").map(iso_from_ms),
        "lastUsedAt": time(row, "last_used_at").map(iso_from_ms),
    })
}

pub(super) async fn passkeys(Extension(shared): Extension<Arc<Shared>>, user: AuthUser) -> Reply {
    let rows = of_user(auth(&shared)?, &user.user_id).await?;
    ok(json!({ "passkeys": rows.iter().map(safe).collect::<Vec<_>>() }))
}

pub(super) async fn passkey_options(
    Extension(shared): Extension<Arc<Shared>>,
    me: AuthUser,
    info: RequestInfo,
    headers: HeaderMap,
) -> Reply {
    let state = auth(&shared)?;
    let visit = Visit {
        shared: &shared,
        state,
        info: &info,
        headers: &headers,
    };
    let Some(user) = users::find(&state.db, &me.user_id).await? else {
        return error(StatusCode::NOT_FOUND, "User not found.");
    };
    let id = users::id_of(&user);
    let exclude: Vec<Value> = of_user(state, &id)
        .await?
        .iter()
        .map(|row| {
            let mut entry = json!({ "type": "public-key", "id": row.get("credential_id") });
            let names = column(row, "transports").unwrap_or_default();
            let transports: Vec<&str> = names.split(',').filter(|t| !t.is_empty()).collect();
            if !transports.is_empty() {
                entry["transports"] = json!(transports);
            }
            entry
        })
        .collect();
    let (challenge, cookie) = remember(&visit, "create", &id);
    let (rp_id, _) = site(&visit);
    let email = users::text(&user, "email");
    let name = Some(users::text(&user, "name"))
        .filter(|n| !n.is_empty())
        .unwrap_or(email);
    let options = json!({
        "publicKey": {
            "rp": { "id": rp_id, "name": state.env.get_non_empty("APP_NAME").unwrap_or_else(|| rp_id.clone()) },
            "user": {
                "id": tylix_auth::base64url_encode(js_string(&id).as_bytes()),
                "name": email,
                "displayName": name,
            },
            "challenge": challenge,
            "pubKeyCredParams": [{ "type": "public-key", "alg": -7 }, { "type": "public-key", "alg": -257 }],
            "timeout": TTL_SECONDS * 1000,
            "excludeCredentials": exclude,
            "authenticatorSelection": {
                "residentKey": "required",
                "requireResidentKey": true,
                "userVerification": "required",
            },
            "attestation": "none",
        },
    });
    Ok(reply(StatusCode::OK, Some(options), vec![cookie]))
}

pub(super) async fn add_passkey(
    Extension(shared): Extension<Arc<Shared>>,
    me: AuthUser,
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
    let Some(user) = users::find(&state.db, &me.user_id).await? else {
        return error(StatusCode::NOT_FOUND, "User not found.");
    };
    let id = users::id_of(&user);
    let (challenge, clear) = recall(&visit, "create", &id).await?;
    let answer = |status: StatusCode, body: Value| Ok(reply(status, Some(body), vec![clear.clone()]));
    let (rp_id, origins) = site(&visit);
    let made = match &challenge {
        Some(challenge) => verify_registration(
            field(&body, "credential"),
            &Expected {
                challenge,
                rp_id: &rp_id,
                origins: &origins,
            },
        ),
        None => Err("expired"),
    };
    let made = match made {
        Ok(made) => made,
        Err(reason) => {
            tracing::warn!("[auth] A passkey was refused ({reason}).");
            return answer(
                StatusCode::BAD_REQUEST,
                json!({ "error": "This passkey couldn't be added. Please try again." }),
            );
        }
    };
    let table = || state.db.table("passkeys");
    if table().where_eq("credential_id", made.id.clone()).exists().await? {
        return answer(
            StatusCode::CONFLICT,
            json!({ "error": "This passkey is already in use." }),
        );
    }
    let units: Vec<u16> = text(&body, "name").trim().encode_utf16().take(100).collect();
    let name = Some(String::from_utf16_lossy(&units))
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "Passkey".into());
    let row = table()
        .create(row! {
            "user_id" => id.clone(),
            "credential_id" => made.id,
            "public_key" => made.public_key,
            "sign_count" => made.sign_count,
            "name" => name,
            "transports" => made.transports.join(","),
        })
        .await?;
    let event = visit.record("passkey.added", id, None).await;
    visit.notify(
        &user,
        "A passkey was added to your account",
        "Your account can now be opened with a new passkey.",
        &event,
    );
    answer(StatusCode::CREATED, json!({ "passkey": safe(&row) }))
}

pub(super) async fn remove_passkey(
    Extension(shared): Extension<Arc<Shared>>,
    me: AuthUser,
    info: RequestInfo,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply {
    let state = auth(&shared)?;
    // Only the user's own; someone else's id looks unknown.
    let own = of_user(state, &me.user_id).await?;
    let Some(row_id) = own.iter().filter_map(|r| r.get("id")).find(|v| js_string(v) == id) else {
        return error(StatusCode::NOT_FOUND, "Passkey not found.");
    };
    state
        .db
        .table("passkeys")
        .where_eq("id", row_id.clone())
        .delete()
        .await?;
    let visit = Visit {
        shared: &shared,
        state,
        info: &info,
        headers: &headers,
    };
    visit.record("passkey.removed", me.user_id.clone(), None).await;
    Ok(reply(StatusCode::NO_CONTENT, None, Vec::new()))
}

pub(super) async fn passkey_login_options(
    Extension(shared): Extension<Arc<Shared>>,
    info: RequestInfo,
    headers: HeaderMap,
) -> Reply {
    let visit = Visit {
        shared: &shared,
        state: auth(&shared)?,
        info: &info,
        headers: &headers,
    };
    let (challenge, cookie) = remember(&visit, "get", &Value::Null);
    let options = json!({
        "publicKey": {
            "challenge": challenge,
            "timeout": TTL_SECONDS * 1000,
            "rpId": site(&visit).0,
            "allowCredentials": [],
            "userVerification": "required",
        },
    });
    Ok(reply(StatusCode::OK, Some(options), vec![cookie]))
}

pub(super) async fn passkey_login(
    Extension(shared): Extension<Arc<Shared>>,
    info: RequestInfo,
    headers: HeaderMap,
    JsonBody(body): JsonBody,
) -> Reply {
    let state = auth(&shared)?;
    let limit = state.passkey_limiter.hit(&state.store, &info.ip).await?;
    if !limit.allowed {
        return too_many(limit.retry_after_seconds, "Too many requests.");
    }
    let visit = Visit {
        shared: &shared,
        state,
        info: &info,
        headers: &headers,
    };
    let (challenge, clear) = recall(&visit, "get", &Value::Null).await?;
    let credential = field(&body, "credential");
    let user = match check_login(&visit, credential, challenge.as_deref()).await? {
        Ok(user) => user,
        Err((reason, user_id)) => {
            tracing::warn!("[auth] A passkey sign-in was refused ({reason}).");
            visit.record("login.failed", user_id, Some("passkey")).await;
            return Ok(reply(
                StatusCode::UNAUTHORIZED,
                Some(json!({ "error": "This passkey isn't recognised." })),
                vec![clear],
            ));
        }
    };
    let persistent = field(&body, "remember") != &Value::Bool(false);
    let mut cookies = vec![clear];
    cookies.extend(visit.start_session(&user, "passkey", persistent).await?);
    Ok(reply(
        StatusCode::OK,
        Some(json!({ "user": users::safe(&user) })),
        cookies,
    ))
}

// The user a passkey signs in, or why not and whose it was.
async fn check_login(
    visit: &Visit<'_>,
    credential: &Value,
    challenge: Option<&str>,
) -> Result<Result<Row, (&'static str, Value)>, Error> {
    let state = visit.state;
    let Some(challenge) = challenge else {
        return Ok(Err(("expired", Value::Null)));
    };
    let table = || state.db.table("passkeys");
    let stored = match credential.get("id").and_then(Value::as_str) {
        Some(id) if !id.is_empty() && id.len() <= 1400 => table().where_eq("credential_id", id).first().await?,
        _ => None,
    };
    let Some(stored) = stored else {
        return Ok(Err(("unknown_credential", Value::Null)));
    };
    let owner = stored.get("user_id").cloned().unwrap_or(Value::Null);
    let Some(user) = users::find(&state.db, &owner).await? else {
        return Ok(Err(("no user", Value::Null)));
    };
    let (rp_id, origins) = site(visit);
    let expected = Expected {
        challenge,
        rp_id: &rp_id,
        origins: &origins,
    };
    let public_key = column(&stored, "public_key").unwrap_or_default();
    let count = column(&stored, "sign_count").and_then(|n| n.parse().ok()).unwrap_or(0);
    let count = match verify_login(credential, &expected, &public_key, count) {
        Ok(count) => count,
        Err(reason) => return Ok(Err((reason, users::id_of(&user)))),
    };
    table()
        .where_eq("id", stored.get("id").cloned().unwrap_or(Value::Null))
        .touch_update(row! { "sign_count" => count, "last_used_at" => now_iso() })
        .await?;
    Ok(Ok(user))
}
