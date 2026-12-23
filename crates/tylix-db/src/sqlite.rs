use std::path::Path;
use std::str::FromStr;

use serde_json::{Number, Value};
use sqlx::sqlite::{
    SqliteArguments, SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteRow, SqliteSynchronous,
    SqliteValueRef,
};
use sqlx::{Arguments, Column, Decode, Executor, Row as _, Sqlite, SqlitePool, TypeInfo, ValueRef};

use crate::{DbError, Row, RunResult};

pub(crate) fn pool(path: &Path, max: u32, read_only: bool) -> Result<SqlitePool, DbError> {
    let options = if path.as_os_str() == ":memory:" {
        SqliteConnectOptions::from_str("sqlite::memory:").map_err(|e| DbError::new(e.to_string()))?
    } else {
        SqliteConnectOptions::new().filename(path)
    }
    // As node:sqlite: the file is created when missing and foreign keys
    // are enforced. WAL, as Node's SqliteAdapter sets it: readers keep
    // reading while another process (the queue worker, a Node CLI command)
    // writes. synchronous = NORMAL is safe with WAL and much faster.
    .create_if_missing(!read_only)
    .foreign_keys(true)
    .busy_timeout(std::time::Duration::from_secs(5));
    let options = if read_only {
        // The file keeps the journal mode it has. (query_only also covers
        // an in-memory database, which can't be opened read-only.)
        options
            .read_only(path.as_os_str() != ":memory:")
            .pragma("query_only", "ON")
    } else if path.as_os_str() == ":memory:" {
        options
    } else {
        options
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Normal)
    };
    // Every connection to ":memory:" is a database of its own.
    let max = if path.as_os_str() == ":memory:" { 1 } else { max };
    // No idle reaping: it needs a background task, and Db::from_env must
    // work before the Tokio runtime starts.
    Ok(SqlitePoolOptions::new()
        .max_connections(max)
        .min_connections(0)
        .idle_timeout(None)
        .max_lifetime(None)
        .connect_lazy_with(options))
}

fn arguments(params: &[Value]) -> Result<SqliteArguments<'static>, DbError> {
    let mut args = SqliteArguments::default();
    for param in params {
        let added = match param {
            Value::Null => args.add(Option::<String>::None),
            Value::Bool(b) => args.add(i64::from(*b)),
            Value::Number(n) => match n.as_i64() {
                Some(i) => args.add(i),
                None => args.add(n.as_f64().unwrap_or(0.0)),
            },
            Value::String(s) => args.add(s.clone()),
            // Arrays and objects are stored as JSON text, as the ORM's
            // json columns are.
            other => args.add(other.to_string()),
        };
        added.map_err(|e| DbError::new(e.to_string()))?;
    }
    Ok(args)
}

fn decode<'r, T: Decode<'r, Sqlite>>(raw: SqliteValueRef<'r>) -> Result<T, DbError> {
    T::decode(raw).map_err(|e| DbError::new(e.to_string()))
}

// node:sqlite's values: INTEGER -> number, REAL -> number, TEXT -> string,
// NULL -> null. BLOBs are read as text (the ORM never writes them).
fn to_row(row: &SqliteRow) -> Result<Row, DbError> {
    let mut out = Row::new();
    for (i, column) in row.columns().iter().enumerate() {
        let raw = row.try_get_raw(i).map_err(|e| DbError::new(e.to_string()))?;
        let value = if raw.is_null() {
            Value::Null
        } else {
            match raw.type_info().name() {
                "INTEGER" => Value::from(decode::<i64>(raw)?),
                "REAL" => Number::from_f64(decode::<f64>(raw)?).map_or(Value::Null, Value::Number),
                "BLOB" => Value::from(String::from_utf8_lossy(&decode::<Vec<u8>>(raw)?).into_owned()),
                _ => Value::from(decode::<String>(raw)?),
            }
        };
        out.insert(column.name().to_string(), value);
    }
    Ok(out)
}

pub(crate) async fn get<'e>(
    pool: impl Executor<'e, Database = Sqlite>,
    sql: &str,
    params: &[Value],
) -> Result<Option<Row>, DbError> {
    let row = sqlx::query_with(sql, arguments(params)?)
        .fetch_optional(pool)
        .await
        .map_err(|e| DbError::query(e, sql))?;
    row.as_ref().map(to_row).transpose()
}

pub(crate) async fn all<'e>(
    pool: impl Executor<'e, Database = Sqlite>,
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
    pool: impl Executor<'e, Database = Sqlite>,
    sql: &str,
    params: &[Value],
) -> Result<RunResult, DbError> {
    let done = sqlx::query_with(sql, arguments(params)?)
        .execute(pool)
        .await
        .map_err(|e| DbError::query(e, sql))?;
    Ok(RunResult {
        changes: done.rows_affected(),
        last_insert_id: Some(done.last_insert_rowid()).filter(|id| *id != 0),
    })
}
