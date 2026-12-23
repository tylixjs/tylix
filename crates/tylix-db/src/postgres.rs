//! PostgreSQL and CockroachDB, with node-postgres's values (the ORM's
//! `PostgresAdapter`).
//!
//! node-postgres sends every parameter as untyped text and lets the server
//! decide what each one is from where it appears (`'1'` into a boolean
//! column is `true`, `'7'` compared with an integer column is `7`). sqlx
//! sends typed binary values instead, so here each statement is prepared
//! first, the server says what type each parameter has, and every value is
//! converted to that type: the same statements work with the same values
//! as in Node.

use std::str::FromStr;

use chrono::{DateTime, NaiveDate, NaiveDateTime, NaiveTime, Utc};
use rust_decimal::Decimal;
use serde_json::{Number, Value};
use sqlx::postgres::{
    PgArguments, PgConnectOptions, PgConnection, PgPool, PgPoolOptions, PgRow, PgTypeInfo, PgTypeKind, PgValueRef,
};
use sqlx::{Arguments, Column, Decode, Either, Executor, Postgres, Row as _, Statement, TypeInfo, ValueRef};
use uuid::Uuid;

use crate::params::{iso, parse_instant, parse_time, positional, returning_id};
use crate::{DatabaseSettings, DbError, Dialect, Row, RunResult};

/// CockroachDB session settings for every pooled connection, as Node's
/// `CockroachAdapter` sets them: SERIAL ids count 1, 2, 3 from a sequence
/// (not 64-bit `unique_rowid()` values), INT is 4 bytes as on PostgreSQL,
/// and `change()` migrations may alter a column's type.
const COCKROACH_SESSION: [&str; 3] = [
    "SET serial_normalization = 'sql_sequence'",
    "SET default_int_size = 4",
    "SET enable_experimental_alter_column_type_general = true",
];

/// A read-only app's session (`TYLIX_DB_READ_ONLY=1`).
const READ_ONLY_SESSION: &str = "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY";

/// What every new connection runs first.
fn session(settings: &DatabaseSettings) -> Vec<String> {
    let mut session = Vec::new();
    if settings.dialect == Dialect::Cockroach {
        session.extend(COCKROACH_SESSION.map(String::from));
    }
    if !settings.query_timeout.is_zero() {
        session.push(format!(
            "SET statement_timeout = {}",
            settings.query_timeout.as_millis()
        ));
    }
    if settings.read_only {
        session.push(READ_ONLY_SESSION.into());
    }
    session
}

pub(crate) fn pool(options: &PgConnectOptions, settings: &DatabaseSettings) -> PgPool {
    // No idle reaping: it needs a background task, and Db::from_env must
    // work before the Tokio runtime starts.
    let mut pool = PgPoolOptions::new()
        .max_connections(settings.max_connections)
        .acquire_timeout(settings.acquire_timeout())
        .min_connections(0)
        .idle_timeout(None)
        .max_lifetime(None);
    let session = session(settings);
    if !session.is_empty() {
        // A connection whose setup fails is closed, never used.
        pool = pool.after_connect(move |conn, _meta| {
            let session = session.clone();
            Box::pin(async move {
                for statement in &session {
                    conn.execute(statement.as_str()).await?;
                }
                Ok(())
            })
        });
    }
    pool.connect_lazy_with(options.clone())
}

/// A `LISTEN` on a connection of its own ([`crate::Db::listen`]).
#[derive(Debug)]
pub struct Listener(sqlx::postgres::PgListener);

impl Listener {
    /// The payload of the next `NOTIFY`; `None` once the connection is lost.
    pub async fn next(&mut self) -> Option<String> {
        let notification = self.0.try_recv().await.ok()??;
        Some(notification.payload().to_string())
    }
}

pub(crate) async fn listen(pool: &PgPool, channel: &str) -> Result<Listener, DbError> {
    // One connection, outside the app's pool: it is never given back.
    let own = PgPoolOptions::new()
        .max_connections(1)
        .idle_timeout(None)
        .max_lifetime(None)
        .connect_with((*pool.connect_options()).clone())
        .await
        .map_err(|e| DbError::query(e, "LISTEN"))?;
    let mut listener = sqlx::postgres::PgListener::connect_with(&own)
        .await
        .map_err(|e| DbError::query(e, "LISTEN"))?;
    listener
        .listen(channel)
        .await
        .map_err(|e| DbError::query(e, "LISTEN"))?;
    Ok(Listener(listener))
}

fn bad(value: &Value, ty: &str) -> DbError {
    DbError::new(format!("invalid input for a {ty} parameter: {value}"))
}

// The text node-postgres would send for a value (prepareValue).
fn text_of(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn as_f64(value: &Value) -> Option<f64> {
    match value {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse().ok(),
        Value::Bool(b) => Some(f64::from(u8::from(*b))),
        _ => None,
    }
}

fn as_int(value: &Value, ty: &str) -> Result<i64, DbError> {
    match value {
        Value::Number(n) => n.as_i64().ok_or_else(|| bad(value, ty)),
        Value::String(s) => s.trim().parse().map_err(|_| bad(value, ty)),
        Value::Bool(b) => Ok(i64::from(*b)),
        _ => Err(bad(value, ty)),
    }
}

// boolin: t/true/y/yes/on/1 and f/false/n/no/off/0, any case.
fn as_bool(value: &Value) -> Option<bool> {
    match value {
        Value::Bool(b) => Some(*b),
        Value::Number(n) => n.as_f64().map(|f| f != 0.0),
        Value::String(s) => match s.trim().to_ascii_lowercase().as_str() {
            "t" | "true" | "y" | "yes" | "on" | "1" => Some(true),
            "f" | "false" | "n" | "no" | "off" | "0" => Some(false),
            _ => None,
        },
        _ => None,
    }
}

fn add_one(args: &mut PgArguments, value: &Value, ty: &PgTypeInfo) -> Result<(), DbError> {
    let name = ty.name();
    if value.is_null() {
        return args
            .add(Option::<String>::None)
            .map_err(|e| DbError::new(e.to_string()));
    }
    let added = match name {
        "BOOL" => args.add(as_bool(value).ok_or_else(|| bad(value, name))?),
        "INT2" => args.add(i16::try_from(as_int(value, name)?).map_err(|_| bad(value, name))?),
        "INT4" => args.add(i32::try_from(as_int(value, name)?).map_err(|_| bad(value, name))?),
        "INT8" => args.add(as_int(value, name)?),
        "FLOAT4" => args.add(as_f64(value).ok_or_else(|| bad(value, name))? as f32),
        "FLOAT8" => args.add(as_f64(value).ok_or_else(|| bad(value, name))?),
        "NUMERIC" => args.add(Decimal::from_str(text_of(value).trim()).map_err(|_| bad(value, name))?),
        "TIMESTAMP" => args.add(match value {
            Value::String(s) => parse_time(s).ok_or_else(|| bad(value, name))?.0,
            _ => return Err(bad(value, name)),
        }),
        "TIMESTAMPTZ" => args.add(match value {
            Value::String(s) => parse_instant(s).ok_or_else(|| bad(value, name))?,
            _ => return Err(bad(value, name)),
        }),
        "DATE" => args.add(match value {
            Value::String(s) => parse_time(s).ok_or_else(|| bad(value, name))?.0.date(),
            _ => return Err(bad(value, name)),
        }),
        "TIME" => args.add(
            NaiveTime::parse_from_str(text_of(value).trim(), "%H:%M:%S%.f")
                .or_else(|_| NaiveTime::parse_from_str(text_of(value).trim(), "%H:%M"))
                .map_err(|_| bad(value, name))?,
        ),
        "UUID" => args.add(Uuid::parse_str(text_of(value).trim()).map_err(|_| bad(value, name))?),
        // A string is JSON text (what the ORM passes: JSON.stringify'd
        // values); anything else is the value itself.
        "JSON" | "JSONB" => {
            let json = match value {
                Value::String(s) => serde_json::from_str::<Value>(s).map_err(|_| bad(value, name))?,
                other => other.clone(),
            };
            args.add(sqlx::types::Json(json))
        }
        "BYTEA" => args.add(text_of(value).into_bytes()),
        // Text, and every type read from its text (enums, citext, ...).
        _ => args.add(text_of(value)),
    };
    added.map_err(|e| DbError::new(e.to_string()))
}

fn decode<'r, T: Decode<'r, Postgres>>(raw: PgValueRef<'r>) -> Result<T, DbError> {
    T::decode(raw).map_err(|e| DbError::new(e.to_string()))
}

fn number(f: f64) -> Value {
    Number::from_f64(f).map_or(Value::Null, Value::Number)
}

// node-postgres's type parsers.
fn value_of(raw: PgValueRef<'_>) -> Result<Value, DbError> {
    if raw.is_null() {
        return Ok(Value::Null);
    }
    let info = raw.type_info().into_owned();
    Ok(match info.name() {
        "BOOL" => Value::from(decode::<bool>(raw)?),
        "INT2" => Value::from(decode::<i16>(raw)?),
        "INT4" => Value::from(decode::<i32>(raw)?),
        "OID" => Value::from(decode::<sqlx::postgres::types::Oid>(raw)?.0),
        // 64-bit integers don't fit a JavaScript number: pg returns text.
        "INT8" => Value::from(decode::<i64>(raw)?.to_string()),
        "FLOAT4" => number(f64::from(decode::<f32>(raw)?)),
        "FLOAT8" => number(decode::<f64>(raw)?),
        "NUMERIC" => Value::from(decode::<Decimal>(raw)?.to_string()),
        "TIMESTAMP" => Value::from(iso(decode::<NaiveDateTime>(raw)?)),
        "TIMESTAMPTZ" => Value::from(iso(decode::<DateTime<Utc>>(raw)?.naive_utc())),
        "DATE" => Value::from(iso(decode::<NaiveDate>(raw)?.and_time(NaiveTime::MIN))),
        "TIME" => Value::from(decode::<NaiveTime>(raw)?.format("%H:%M:%S%.f").to_string()),
        "UUID" => Value::from(decode::<Uuid>(raw)?.to_string()),
        "JSON" | "JSONB" => decode::<sqlx::types::Json<Value>>(raw)?.0,
        "BYTEA" => Value::from(String::from_utf8_lossy(&decode::<Vec<u8>>(raw)?).into_owned()),
        "TEXT[]" | "VARCHAR[]" | "BPCHAR[]" | "NAME[]" => Value::from(decode::<Vec<String>>(raw)?),
        "INT4[]" => Value::from(decode::<Vec<i32>>(raw)?),
        "INT2[]" => Value::from(decode::<Vec<i16>>(raw)?),
        "INT8[]" => Value::from(
            decode::<Vec<i64>>(raw)?
                .into_iter()
                .map(|n| n.to_string())
                .collect::<Vec<_>>(),
        ),
        "BOOL[]" => Value::from(decode::<Vec<bool>>(raw)?),
        "FLOAT8[]" => Value::from(decode::<Vec<f64>>(raw)?),
        _ => match info.kind() {
            // Enums and text-like types arrive as their text.
            PgTypeKind::Enum(_) | PgTypeKind::Simple | PgTypeKind::Domain(_) => match raw.as_str() {
                Ok(text) => Value::from(text.to_string()),
                Err(_) => Value::Null,
            },
            _ => Value::Null,
        },
    })
}

fn to_row(row: &PgRow) -> Result<Row, DbError> {
    let mut out = Row::new();
    for (i, column) in row.columns().iter().enumerate() {
        let raw = row.try_get_raw(i).map_err(|e| DbError::new(e.to_string()))?;
        out.insert(column.name().to_string(), value_of(raw)?);
    }
    Ok(out)
}

enum Outcome {
    Rows(Vec<PgRow>),
    Done(u64),
}

// Prepares `sql` (cached per connection), reads the parameter types the
// server inferred, and runs it with each value converted to its type.
async fn execute(conn: &mut PgConnection, sql: &str, params: &[Value], fetch: bool) -> Result<Outcome, DbError> {
    let statement = (&mut *conn)
        .prepare_with(sql, &[])
        .await
        .map_err(|e| DbError::query(e, sql))?;
    let types: Vec<PgTypeInfo> = match statement.parameters() {
        Some(Either::Left(types)) => types.to_vec(),
        _ => Vec::new(),
    };
    if types.len() != params.len() {
        return Err(DbError::statement(
            format!(
                "the statement has {} parameter(s) but {} value(s) were given",
                types.len(),
                params.len()
            ),
            sql,
        ));
    }
    let mut args = PgArguments::default();
    for (value, ty) in params.iter().zip(&types) {
        add_one(&mut args, value, ty).map_err(|e| DbError::statement(e.message(), sql))?;
    }
    let query = sqlx::query_with(sql, args);
    if fetch {
        let rows = query.fetch_all(&mut *conn).await.map_err(|e| DbError::query(e, sql))?;
        Ok(Outcome::Rows(rows))
    } else {
        let done = query.execute(&mut *conn).await.map_err(|e| DbError::query(e, sql))?;
        Ok(Outcome::Done(done.rows_affected()))
    }
}

pub(crate) async fn all(conn: &mut PgConnection, sql: &str, params: &[Value]) -> Result<Vec<Row>, DbError> {
    let sql = positional(sql);
    match execute(conn, &sql, params, true).await? {
        Outcome::Rows(rows) => rows.iter().map(to_row).collect(),
        Outcome::Done(_) => Ok(Vec::new()),
    }
}

pub(crate) async fn run(conn: &mut PgConnection, sql: &str, params: &[Value]) -> Result<RunResult, DbError> {
    let sql = positional(&returning_id(sql));
    if sql.to_ascii_uppercase().contains("RETURNING") {
        let Outcome::Rows(rows) = execute(conn, &sql, params, true).await? else {
            return Ok(RunResult::default());
        };
        let last_insert_id = rows
            .first()
            .map(to_row)
            .transpose()?
            .and_then(|row| row.get("id").and_then(crate::as_i64));
        return Ok(RunResult {
            changes: rows.len() as u64,
            last_insert_id,
        });
    }
    match execute(conn, &sql, params, false).await? {
        Outcome::Done(changes) => Ok(RunResult {
            changes,
            last_insert_id: None,
        }),
        Outcome::Rows(rows) => Ok(RunResult {
            changes: rows.len() as u64,
            last_insert_id: None,
        }),
    }
}
