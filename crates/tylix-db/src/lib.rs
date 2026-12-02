//! The app's database for the Rust backend (`rfcs/0001-rust-backend.md`,
//! step R3).
//!
//! Same settings as `@tylix/orm` (`DATABASE_DRIVER`, `DATABASE_FILENAME`,
//! ...), same tables, same values: rows come back as JSON objects with
//! the columns in table order, exactly what a Node model returns, so a
//! row can be sent to the browser by either backend and look the same.
//! Times are the ISO text the ORM writes ([`tylix_core::time`]).
//!
//! Migrations stay with `tylix migrate` (Node), so both backends share one
//! migration history.
//!
//! ```ignore
//! let db = Db::from_env(&env, Path::new("."))?;
//! let user = db.table("users").where_eq("email", "ann@example.com").first().await?;
//! let id = db.table("posts").insert(row! { "title" => "Hi" }).await?;
//! ```
//!
//! Drivers: SQLite. MySQL, MariaDB and Postgres follow (the RFC's R3
//! starts with the driver the conformance fixture uses).

mod error;
mod query;
mod sqlite;

use std::path::Path;
use std::sync::Arc;

pub use error::DbError;
pub use query::{Direction, Query};
pub use serde_json::{Map, Value};
use tylix_core::Env;

/// One row: column name -> value, in the table's column order.
pub type Row = Map<String, Value>;

/// A row as a struct (`#[derive(Deserialize)]`), by column name.
pub fn from_row<T: serde::de::DeserializeOwned>(row: Row) -> Result<T, DbError> {
    serde_json::from_value(Value::Object(row)).map_err(|e| DbError::new(format!("Reading a row: {e}")))
}

/// What a write did.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RunResult {
    /// Rows changed (inserted, updated or deleted).
    pub changes: u64,
    /// The id of an inserted row.
    pub last_insert_id: Option<i64>,
}

/// Which database the app uses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dialect {
    Sqlite,
}

#[derive(Debug)]
enum Pool {
    Sqlite(sqlx::SqlitePool),
}

/// A connection pool to the app's database. Cheap to clone.
#[derive(Debug, Clone)]
pub struct Db {
    pool: Arc<Pool>,
}

/// Builds a [`Row`]: `row! { "title" => "Hi", "views" => 3 }`.
#[macro_export]
macro_rules! row {
    () => { $crate::Row::new() };
    ($($key:expr => $value:expr),+ $(,)?) => {{
        let mut row = $crate::Row::new();
        $( row.insert(::std::string::String::from($key), $crate::Value::from($value)); )+
        row
    }};
}

impl Db {
    /// The database `.env` describes, as `loadConfig` reads it:
    /// `DATABASE_DRIVER` (default `sqlite`) and the driver's settings.
    /// Relative SQLite paths are relative to `base_dir` (the app folder).
    /// Connects lazily: the first query opens the first connection.
    pub fn from_env(env: &Env, base_dir: &Path) -> Result<Self, DbError> {
        let driver = env
            .get_non_empty("DATABASE_DRIVER")
            .filter(|d| d != "none")
            .unwrap_or_else(|| "sqlite".into());
        match driver.as_str() {
            "sqlite" => {
                let filename = env
                    .get_non_empty("DATABASE_FILENAME")
                    .unwrap_or_else(|| "database.sqlite".into());
                let path = Path::new(&filename);
                let path = if path.is_absolute() || filename == ":memory:" {
                    path.to_path_buf()
                } else {
                    base_dir.join(path)
                };
                Self::sqlite(&path)
            }
            other => Err(DbError::new(format!(
                "DATABASE_DRIVER={other} isn't supported by the Rust backend yet (SQLite is; MySQL, MariaDB and Postgres are next)."
            ))),
        }
    }

    /// A SQLite database file (created when missing, as Node does).
    pub fn sqlite(path: &Path) -> Result<Self, DbError> {
        Ok(Self {
            pool: Arc::new(Pool::Sqlite(sqlite::pool(path)?)),
        })
    }

    pub fn dialect(&self) -> Dialect {
        match &*self.pool {
            Pool::Sqlite(_) => Dialect::Sqlite,
        }
    }

    /// `"name"` quoted for this database.
    pub fn quote(&self, name: &str) -> String {
        match self.dialect() {
            Dialect::Sqlite => format!("\"{}\"", name.replace('"', "\"\"")),
        }
    }

    /// The first row of a query, or `None`. Placeholders are `?`.
    pub async fn get(&self, sql: &str, params: &[Value]) -> Result<Option<Row>, DbError> {
        match &*self.pool {
            Pool::Sqlite(pool) => sqlite::get(pool, sql, params).await,
        }
    }

    /// Every row of a query.
    pub async fn all(&self, sql: &str, params: &[Value]) -> Result<Vec<Row>, DbError> {
        match &*self.pool {
            Pool::Sqlite(pool) => sqlite::all(pool, sql, params).await,
        }
    }

    /// Runs a statement that returns no rows.
    pub async fn run(&self, sql: &str, params: &[Value]) -> Result<RunResult, DbError> {
        match &*self.pool {
            Pool::Sqlite(pool) => sqlite::run(pool, sql, params).await,
        }
    }

    /// Resolves when the database answers (`/ready`).
    pub async fn ping(&self) -> Result<(), DbError> {
        self.get("SELECT 1", &[]).await.map(|_| ())
    }

    /// Whether a table exists.
    pub async fn has_table(&self, table: &str) -> Result<bool, DbError> {
        match self.dialect() {
            Dialect::Sqlite => Ok(self
                .get(
                    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
                    &[Value::from(table)],
                )
                .await?
                .is_some()),
        }
    }

    /// A query on one table.
    pub fn table(&self, table: &str) -> Query<'_> {
        Query::new(self, table)
    }
}
