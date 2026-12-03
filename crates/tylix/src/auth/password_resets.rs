//! The `password_resets` table, as the generated `app/models/PasswordReset`
//! uses it: only a SHA-256 of the link's token is stored, only the newest
//! link works, and a link is used once even when two requests race.

use serde_json::Value;
use sha2::{Digest, Sha256};
use tylix_core::time::{iso_from_ms, ms_from_iso, now_iso, now_ms};
use tylix_db::{Db, DbError, Row, row};

const TABLE: &str = "password_resets";
const TTL_MS: i64 = 60 * 60 * 1000;

fn hash(raw: &str) -> String {
    hex::encode(Sha256::digest(raw.as_bytes()))
}

fn is_raw_token(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        Some(_) => true,
    }
}

/// `PasswordReset.issue(email)`: retires older links, stores a new one and
/// returns its raw token (64 hex characters) for the email.
pub(crate) async fn issue(db: &Db, email: &str) -> Result<String, DbError> {
    invalidate_for(db, email).await?;
    let raw = tylix_auth::random_hex(32);
    db.table(TABLE)
        .create(row! {
            "email" => email,
            "token_hash" => hash(&raw),
            "expires_at" => iso_from_ms(now_ms() + TTL_MS),
            "used_at" => Value::Null,
        })
        .await?;
    Ok(raw)
}

/// `PasswordReset.findValid(rawToken, email)`.
pub(crate) async fn find_valid(db: &Db, raw: &str, email: &str) -> Result<Option<Row>, DbError> {
    if !is_raw_token(raw) {
        return Ok(None);
    }
    let Some(record) = db.table(TABLE).where_eq("token_hash", hash(raw)).first().await? else {
        return Ok(None);
    };
    if record.get("email").and_then(Value::as_str) != Some(email) || truthy(record.get("used_at")) {
        return Ok(None);
    }
    let expires = record.get("expires_at").and_then(Value::as_str).and_then(ms_from_iso);
    // new Date(expires_at) < now: an unreadable time counts as expired.
    if expires.is_none_or(|t| t < now_ms()) {
        return Ok(None);
    }
    Ok(Some(record))
}

/// `PasswordReset.consume(record)`: true for the one request that claims it.
pub(crate) async fn consume(db: &Db, record: &Row) -> Result<bool, DbError> {
    let token_hash = record.get("token_hash").and_then(Value::as_str).unwrap_or_default();
    let changed = db
        .table(TABLE)
        .where_eq("id", record.get("id").cloned().unwrap_or(Value::Null))
        .where_eq("token_hash", token_hash)
        .touch_update(row! {
            "token_hash" => format!("used:{token_hash}"),
            "used_at" => now_iso(),
        })
        .await?;
    Ok(changed == 1)
}

/// `PasswordReset.invalidateFor(email)`.
pub(crate) async fn invalidate_for(db: &Db, email: &str) -> Result<(), DbError> {
    let open = db
        .table(TABLE)
        .where_eq("email", email)
        .where_null("used_at")
        .get()
        .await?;
    for record in open {
        consume(db, &record).await?;
    }
    Ok(())
}
