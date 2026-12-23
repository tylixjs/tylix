//! MySQL and MariaDB, with `mysql2`'s values (the ORM's `MysqlAdapter`).

use chrono::{NaiveDate, NaiveDateTime, NaiveTime};
use serde_json::{Number, Value};
use sqlx::mysql::{MySqlArguments, MySqlConnectOptions, MySqlPool, MySqlPoolOptions, MySqlRow, MySqlValueRef};
use sqlx::{Arguments, Column, Decode, Executor, MySql, Row as _, TypeInfo, ValueRef};

use crate::params::{iso, mysql_datetime};
use crate::{DatabaseSettings, DbError, Dialect, Row, RunResult};

/// What every new connection runs first.
fn session(settings: &DatabaseSettings) -> Vec<String> {
    let mut session = Vec::new();
    let timeout = settings.query_timeout;
    if !timeout.is_zero() {
        session.push(match settings.dialect {
            Dialect::Mariadb => format!("SET SESSION max_statement_time = {}", timeout.as_secs_f64()),
            // MySQL has a limit for SELECT only.
            _ => format!("SET SESSION max_execution_time = {}", timeout.as_millis()),
        });
    }
    if settings.read_only {
        session.push("SET SESSION TRANSACTION READ ONLY".into());
    }
    session
}

pub(crate) fn pool(options: &MySqlConnectOptions, settings: &DatabaseSettings) -> MySqlPool {
    // No idle reaping: it needs a background task, and Db::from_env must
    // work before the Tokio runtime starts.
    let mut pool = MySqlPoolOptions::new()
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

// mysql2's execute(): numbers as integers or doubles, strings as text
// (ISO times rewritten for DATETIME), booleans as 1/0, null as NULL.
fn arguments(params: &[Value]) -> Result<MySqlArguments, DbError> {
    let mut args = MySqlArguments::default();
    for param in params {
        let added = match param {
            Value::Null => args.add(Option::<String>::None),
            Value::Bool(b) => args.add(i64::from(*b)),
            Value::Number(n) => match (n.as_i64(), n.as_u64()) {
                (Some(i), _) => args.add(i),
                (None, Some(u)) => args.add(u),
                _ => args.add(n.as_f64().unwrap_or(0.0)),
            },
            Value::String(s) => args.add(mysql_datetime(s).unwrap_or_else(|| s.clone())),
            other => args.add(other.to_string()),
        };
        added.map_err(|e| DbError::new(e.to_string()))?;
    }
    Ok(args)
}

fn decode<'r, T: Decode<'r, MySql>>(raw: MySqlValueRef<'r>) -> Result<T, DbError> {
    T::decode(raw).map_err(|e| DbError::new(e.to_string()))
}

fn number(f: f64) -> Value {
    Number::from_f64(f).map_or(Value::Null, Value::Number)
}

fn value_of(raw: MySqlValueRef<'_>) -> Result<Value, DbError> {
    if raw.is_null() {
        return Ok(Value::Null);
    }
    let name = raw.type_info().name().to_string();
    Ok(match name.as_str() {
        // TINYINT(1) is a number in mysql2, not a boolean.
        "BOOLEAN" | "TINYINT" | "SMALLINT" | "MEDIUMINT" | "INT" | "BIGINT" | "YEAR" => {
            Value::from(decode::<i64>(raw)?)
        }
        "TINYINT UNSIGNED" | "SMALLINT UNSIGNED" | "MEDIUMINT UNSIGNED" | "INT UNSIGNED" | "BIGINT UNSIGNED" => {
            Value::from(decode::<u64>(raw)?)
        }
        "FLOAT" => number(f64::from(decode::<f32>(raw)?)),
        "DOUBLE" => number(decode::<f64>(raw)?),
        // mysql2 returns DECIMAL as text (decimalNumbers: false).
        "DECIMAL" => Value::from(decode::<String>(raw)?),
        "DATETIME" | "TIMESTAMP" => Value::from(iso(decode::<NaiveDateTime>(raw)?)),
        "DATE" => Value::from(iso(decode::<NaiveDate>(raw)?.and_time(NaiveTime::MIN))),
        "TIME" => Value::from(decode::<NaiveTime>(raw)?.format("%H:%M:%S").to_string()),
        // mysql2 parses JSON columns.
        "JSON" => {
            let text = decode::<String>(raw)?;
            serde_json::from_str(&text).unwrap_or(Value::String(text))
        }
        n if n.contains("BLOB") || n.contains("BINARY") || n == "BIT" || n == "GEOMETRY" => {
            Value::from(String::from_utf8_lossy(&decode::<Vec<u8>>(raw)?).into_owned())
        }
        _ => Value::from(decode::<String>(raw)?),
    })
}

fn to_row(row: &MySqlRow) -> Result<Row, DbError> {
    let mut out = Row::new();
    for (i, column) in row.columns().iter().enumerate() {
        let raw = row.try_get_raw(i).map_err(|e| DbError::new(e.to_string()))?;
        out.insert(column.name().to_string(), value_of(raw)?);
    }
    Ok(out)
}

pub(crate) async fn all<'e>(
    pool: impl sqlx::Executor<'e, Database = sqlx::MySql>,
    sql: &str,
    params: &[Value],
) -> Result<Vec<Row>, DbError> {
    let rows = sqlx::query_with(sql, arguments(params)?)
        .fetch_all(pool)
        .await
        .map_err(|e| DbError::query(e, sql))?;
    rows.iter().map(to_row).collect()
}

pub(crate) async fn run<'e>(
    pool: impl sqlx::Executor<'e, Database = sqlx::MySql>,
    sql: &str,
    params: &[Value],
) -> Result<RunResult, DbError> {
    let done = sqlx::query_with(sql, arguments(params)?)
        .execute(pool)
        .await
        .map_err(|e| DbError::query(e, sql))?;
    Ok(RunResult {
        changes: done.rows_affected(),
        last_insert_id: Some(done.last_insert_id() as i64).filter(|id| *id != 0),
    })
}
