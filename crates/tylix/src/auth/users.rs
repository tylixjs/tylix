//! The `users` table, as the generated `app/models/User` uses it.

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tylix_core::time::now_iso;
use tylix_db::{Db, DbError, Row, row};
use tylix_http::Error;

pub(crate) const TABLE: &str = "users";

/// Emails are compared and stored trimmed and lowercased.
pub fn normalize_email(value: &str) -> String {
    value.trim().to_lowercase()
}

pub(crate) async fn find(db: &Db, id: &Value) -> Result<Option<Row>, DbError> {
    db.table(TABLE).where_eq("id", id.clone()).first().await
}

pub(crate) async fn find_by_email(db: &Db, email: &str) -> Result<Option<Row>, DbError> {
    db.table(TABLE).where_eq("email", normalize_email(email)).first().await
}

/// The user without the password hash (`User.toSafeObject`).
pub fn safe(user: &Row) -> Value {
    let mut user = user.clone();
    user.shift_remove("password");
    Value::Object(user)
}

pub(crate) fn is_verified(user: &Row) -> bool {
    match user.get("email_verified_at") {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        Some(_) => true,
    }
}

pub(crate) fn id_of(user: &Row) -> Value {
    user.get("id").cloned().unwrap_or(Value::Null)
}

pub(crate) fn text<'a>(user: &'a Row, field: &str) -> &'a str {
    user.get(field).and_then(Value::as_str).unwrap_or_default()
}

/// scrypt is slow on purpose (~32 MiB, tens of ms): never on the async
/// executor.
pub(crate) async fn hash_password(password: String) -> Result<String, Error> {
    tokio::task::spawn_blocking(move || tylix_auth::password::hash_password(&password))
        .await
        .map_err(|e| Error::internal(e.to_string()))?
        .map_err(|e| Error::internal(e.to_string()))
}

pub(crate) async fn verify_password(password: String, stored: Option<String>) -> Result<bool, Error> {
    tokio::task::spawn_blocking(move || tylix_auth::password::verify_password(&password, stored.as_deref()))
        .await
        .map_err(|e| Error::internal(e.to_string()))
}

/// `User.create()` and the generated UserObserver's `created` hook, which
/// queues the welcome email (`tylix queue:work` sends it).
pub(crate) async fn create(db: &Db, name: &Value, email: &str, password: String) -> Result<Row, Error> {
    let hashed = hash_password(password).await?;
    let user = db
        .table(TABLE)
        .create(row! {
            "name" => name.clone(),
            "email" => normalize_email(email),
            "password" => hashed,
        })
        .await?;
    dispatch(db, "SendWelcomeEmail", json!({ "userId": id_of(&user) })).await?;
    Ok(user)
}

/// `dispatch(job, payload)` from `@tylix/core`: a pending row in `jobs`.
pub async fn dispatch(db: &Db, job: &str, payload: Value) -> Result<(), DbError> {
    db.table("jobs")
        .create(row! {
            "job" => job,
            "payload" => payload.to_string(),
            "status" => "pending",
            "attempts" => 0,
        })
        .await
        .map(|_| ())
}

pub(crate) async fn update_password(db: &Db, id: &Value, password: String) -> Result<(), Error> {
    let hashed = hash_password(password).await?;
    db.table(TABLE)
        .where_eq("id", id.clone())
        .touch_update(row! { "password" => hashed })
        .await?;
    Ok(())
}

pub(crate) async fn mark_verified(db: &Db, id: &Value) -> Result<(), DbError> {
    db.table(TABLE)
        .where_eq("id", id.clone())
        .touch_update(row! { "email_verified_at" => now_iso() })
        .await
        .map(|_| ())
}

/// Verification links are bound to the address they were sent to.
pub(crate) fn email_fingerprint(email: &str) -> String {
    let digest = Sha256::digest(format!("email-verify:{}", normalize_email(email)).as_bytes());
    hex::encode(digest)[..32].to_string()
}
