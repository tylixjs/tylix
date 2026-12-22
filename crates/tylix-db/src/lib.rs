//! The app's database for the Rust backend (`rfcs/0001-rust-backend.md`).
//!
//! Same settings as `@tylix/orm` (`DATABASE_DRIVER`, `DATABASE_HOST`, ...),
//! same tables, same values: rows come back as JSON objects with the
//! columns in table order, exactly what a Node model returns, so a row can
//! be sent to the browser by either backend and look the same. Times are
//! the ISO text the ORM writes ([`tylix_core::time`]).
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
//! Drivers: SQLite, MySQL, MariaDB, PostgreSQL and CockroachDB (the
//! PostgreSQL protocol). Values follow the Node drivers (`node:sqlite`,
//! `mysql2`, `pg`), so a row reads the same from either backend:
//!
//! | Column | SQLite | MySQL / MariaDB | PostgreSQL |
//! |---|---|---|---|
//! | integers | number | number (`TINYINT(1)` too) | number; `BIGINT` as text |
//! | `DECIMAL` / `NUMERIC` | number | text | text |
//! | booleans | 0 / 1 | 0 / 1 | `true` / `false` |
//! | `DATETIME` / `TIMESTAMP` | the stored text | ISO text (UTC) | ISO text (UTC) |
//! | `JSON` | text | parsed | parsed |
//!
//! Times are read as UTC, which is what the ORM writes; run the database
//! and both servers in UTC (`TZ=UTC`), as `mysql2` and `pg` read them in
//! the process's time zone.

mod error;
mod model;
mod mysql;
mod params;
mod postgres;
mod query;
mod settings;
mod sqlite;

use std::path::Path;
use std::sync::Arc;

pub use error::DbError;
pub use model::{Model, ModelQuery, Page, PageMeta, eager, ops as model_ops};
pub use postgres::Listener;
pub use query::{Direction, Query};
pub use serde_json::{Map, Value};
pub use settings::{DatabaseSettings, Driver};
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

/// Which database the app uses. MariaDB speaks MySQL and CockroachDB
/// speaks PostgreSQL: they share their SQL with those, as in the ORM.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dialect {
    Sqlite,
    Mysql,
    Mariadb,
    Postgres,
    Cockroach,
}

impl Dialect {
    /// MySQL or MariaDB: backtick quoting, `ON DUPLICATE KEY`, no
    /// `RETURNING`.
    pub fn is_mysql(self) -> bool {
        matches!(self, Dialect::Mysql | Dialect::Mariadb)
    }

    /// PostgreSQL or CockroachDB: `$1` placeholders, `RETURNING`.
    pub fn is_postgres(self) -> bool {
        matches!(self, Dialect::Postgres | Dialect::Cockroach)
    }

    /// `INSERT`/`UPDATE ... RETURNING *`: a written row comes back from
    /// the same statement (SQLite 3.35+, PostgreSQL, CockroachDB).
    pub fn has_returning(self) -> bool {
        !self.is_mysql()
    }

    /// The `DATABASE_DRIVER` name.
    pub fn name(self) -> &'static str {
        match self {
            Dialect::Sqlite => "sqlite",
            Dialect::Mysql => "mysql",
            Dialect::Mariadb => "mariadb",
            Dialect::Postgres => "postgres",
            Dialect::Cockroach => "cockroach",
        }
    }
}

#[derive(Debug)]
enum Pool {
    Sqlite(sqlx::SqlitePool),
    Mysql(sqlx::MySqlPool),
    Postgres(sqlx::PgPool),
}

// One transaction every query of a Db (and its clones) runs in while a
// test pins it (Db::pin_transaction).
enum Pinned {
    Sqlite(sqlx::Transaction<'static, sqlx::Sqlite>),
    Mysql(sqlx::Transaction<'static, sqlx::MySql>),
    Postgres(sqlx::Transaction<'static, sqlx::Postgres>),
}

type PinSlot = Arc<std::sync::Mutex<Option<Arc<tokio::sync::Mutex<Option<Pinned>>>>>>;

/// A connection pool to the app's database. Cheap to clone.
#[derive(Clone)]
pub struct Db {
    pool: Arc<Pool>,
    dialect: Dialect,
    read_only: bool,
    pinned: PinSlot,
}

impl std::fmt::Debug for Db {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Db")
            .field("pool", &self.pool)
            .field("dialect", &self.dialect)
            .finish_non_exhaustive()
    }
}

/// The transaction [`Db::pin_transaction`] started. Dropping it rolls the
/// transaction back (when its connection closes, at the latest); [`end`]
/// waits for that, or commits.
///
/// [`end`]: PinnedTransaction::end
#[must_use = "the transaction ends when this is dropped"]
pub struct PinnedTransaction {
    slot: PinSlot,
}

impl PinnedTransaction {
    /// Commits (`keep`) or rolls back what was written, and unpins the
    /// database.
    pub async fn end(self, keep: bool) -> Result<(), DbError> {
        let pinned = self.slot.lock().unwrap_or_else(|p| p.into_inner()).take();
        let Some(pinned) = pinned else { return Ok(()) };
        let taken = pinned.lock().await.take();
        let result = match (taken, keep) {
            (None, _) => Ok(()),
            (Some(Pinned::Sqlite(tx)), true) => tx.commit().await,
            (Some(Pinned::Sqlite(tx)), false) => tx.rollback().await,
            (Some(Pinned::Mysql(tx)), true) => tx.commit().await,
            (Some(Pinned::Mysql(tx)), false) => tx.rollback().await,
            (Some(Pinned::Postgres(tx)), true) => tx.commit().await,
            (Some(Pinned::Postgres(tx)), false) => tx.rollback().await,
        };
        result.map_err(|e| DbError::new(format!("Ending the test's transaction: {e}")))
    }
}

impl Drop for PinnedTransaction {
    fn drop(&mut self) {
        // sqlx rolls a dropped transaction back.
        self.slot.lock().unwrap_or_else(|p| p.into_inner()).take();
    }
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
    /// `DATABASE_DRIVER` (default `sqlite`) and the driver's settings
    /// (`DATABASE_FILENAME`; `DATABASE_HOST`, `DATABASE_PORT`,
    /// `DATABASE_USER`, `DATABASE_PASSWORD`, `DATABASE_NAME`;
    /// `DATABASE_URL` and `DATABASE_SSL` for PostgreSQL). Relative SQLite
    /// paths are relative to `base_dir` (the app folder), whose name is the
    /// default database name. Connects lazily: the first query opens the
    /// first connection.
    pub fn from_env(env: &Env, base_dir: &Path) -> Result<Self, DbError> {
        Self::connect(&DatabaseSettings::from_env(env, base_dir)?)
    }

    /// A database from explicit settings (connects lazily).
    pub fn connect(settings: &DatabaseSettings) -> Result<Self, DbError> {
        match &settings.driver {
            Driver::Sqlite { path } => Self::open_sqlite(path, settings.read_only),
            Driver::Mysql(options) => Ok(Self {
                pool: Arc::new(Pool::Mysql(mysql::pool(
                    options,
                    settings.max_connections,
                    settings.read_only,
                ))),
                dialect: settings.dialect,
                read_only: settings.read_only,
                pinned: Default::default(),
            }),
            Driver::Postgres(options) => Ok(Self {
                pool: Arc::new(Pool::Postgres(postgres::pool(
                    options,
                    settings.max_connections,
                    settings.dialect == Dialect::Cockroach,
                    settings.read_only,
                ))),
                dialect: settings.dialect,
                read_only: settings.read_only,
                pinned: Default::default(),
            }),
        }
    }

    /// A database from a URL: `sqlite:path`, `mysql://user:pass@host/db`,
    /// `mariadb://...`, `postgres://...` or `cockroach://...` (connects
    /// lazily). For tools and tests; apps use [`Db::from_env`].
    pub fn from_url(url: &str) -> Result<Self, DbError> {
        use std::str::FromStr;
        let (scheme, rest) = url
            .split_once(':')
            .ok_or_else(|| DbError::new(format!("not a database URL: {url}")))?;
        let invalid = |e: sqlx::Error| DbError::new(format!("{url}: {e}"));
        let (dialect, driver) = match scheme {
            "sqlite" => {
                let path = rest.trim_start_matches("//");
                return Self::sqlite(Path::new(if path.is_empty() { ":memory:" } else { path }));
            }
            "mysql" | "mariadb" => (
                if scheme == "mariadb" {
                    Dialect::Mariadb
                } else {
                    Dialect::Mysql
                },
                Driver::Mysql(
                    sqlx::mysql::MySqlConnectOptions::from_str(&format!("mysql:{rest}"))
                        .map_err(invalid)?
                        .charset("utf8mb4"),
                ),
            ),
            "postgres" | "postgresql" | "cockroach" => (
                if scheme == "cockroach" {
                    Dialect::Cockroach
                } else {
                    Dialect::Postgres
                },
                Driver::Postgres(
                    sqlx::postgres::PgConnectOptions::from_str(&format!("postgres:{rest}")).map_err(invalid)?,
                ),
            ),
            other => return Err(DbError::new(format!("unknown database URL scheme \"{other}\""))),
        };
        Self::connect(&DatabaseSettings {
            dialect,
            driver,
            max_connections: 5,
            read_only: false,
        })
    }

    /// A SQLite database file (created when missing, as Node does).
    pub fn sqlite(path: &Path) -> Result<Self, DbError> {
        Self::open_sqlite(path, false)
    }

    fn open_sqlite(path: &Path, read_only: bool) -> Result<Self, DbError> {
        Ok(Self {
            pool: Arc::new(Pool::Sqlite(sqlite::pool(path, read_only)?)),
            dialect: Dialect::Sqlite,
            read_only,
            pinned: Default::default(),
        })
    }

    pub fn dialect(&self) -> Dialect {
        self.dialect
    }

    /// Whether the database has `LISTEN`/`NOTIFY`: PostgreSQL does.
    /// CockroachDB speaks its protocol, but doesn't.
    pub fn can_listen(&self) -> bool {
        self.dialect() == Dialect::Postgres
    }

    /// Runs `LISTEN` on a connection of its own. PostgreSQL only.
    pub async fn listen(&self, channel: &str) -> Result<Listener, DbError> {
        match &*self.pool {
            Pool::Postgres(pool) if self.can_listen() => postgres::listen(pool, channel).await,
            _ => Err(DbError::new("LISTEN needs PostgreSQL.")),
        }
    }

    /// Opened read-only (`TYLIX_DB_READ_ONLY=1`): every write fails.
    pub fn is_read_only(&self) -> bool {
        self.read_only
    }

    /// `name` quoted for this database (`"name"`, or `` `name` `` on MySQL).
    pub fn quote(&self, name: &str) -> String {
        if self.dialect.is_mysql() {
            format!("`{}`", name.replace('`', "``"))
        } else {
            format!("\"{}\"", name.replace('"', "\"\""))
        }
    }

    /// The first row of a query, or `None`. Placeholders are `?` on every
    /// database.
    pub async fn get(&self, sql: &str, params: &[Value]) -> Result<Option<Row>, DbError> {
        match &*self.pool {
            Pool::Sqlite(pool) => match self.pin() {
                Some(pinned) => match pinned.lock().await.as_mut() {
                    Some(Pinned::Sqlite(tx)) => sqlite::get(&mut **tx, sql, params).await,
                    _ => Err(ended()),
                },
                None => sqlite::get(pool, sql, params).await,
            },
            _ => Ok(self.all(sql, params).await?.into_iter().next()),
        }
    }

    /// Every row of a query.
    pub async fn all(&self, sql: &str, params: &[Value]) -> Result<Vec<Row>, DbError> {
        if let Some(pinned) = self.pin() {
            return match pinned.lock().await.as_mut() {
                Some(Pinned::Sqlite(tx)) => sqlite::all(&mut **tx, sql, params).await,
                Some(Pinned::Mysql(tx)) => mysql::all(&mut **tx, sql, params).await,
                Some(Pinned::Postgres(tx)) => postgres::all(tx, sql, params).await,
                None => Err(ended()),
            };
        }
        match &*self.pool {
            Pool::Sqlite(pool) => sqlite::all(pool, sql, params).await,
            Pool::Mysql(pool) => mysql::all(pool, sql, params).await,
            Pool::Postgres(pool) => {
                let mut conn = pool.acquire().await.map_err(|e| DbError::query(e, sql))?;
                postgres::all(&mut conn, sql, params).await
            }
        }
    }

    /// Runs a statement that returns no rows. On PostgreSQL an `INSERT`
    /// without `RETURNING` gets `RETURNING id`, for
    /// [`RunResult::last_insert_id`] (as the ORM's adapter does).
    pub async fn run(&self, sql: &str, params: &[Value]) -> Result<RunResult, DbError> {
        if let Some(pinned) = self.pin() {
            return match pinned.lock().await.as_mut() {
                Some(Pinned::Sqlite(tx)) => sqlite::run(&mut **tx, sql, params).await,
                Some(Pinned::Mysql(tx)) => mysql::run(&mut **tx, sql, params).await,
                Some(Pinned::Postgres(tx)) => postgres::run(tx, sql, params).await,
                None => Err(ended()),
            };
        }
        match &*self.pool {
            Pool::Sqlite(pool) => sqlite::run(pool, sql, params).await,
            Pool::Mysql(pool) => mysql::run(pool, sql, params).await,
            Pool::Postgres(pool) => {
                let mut conn = pool.acquire().await.map_err(|e| DbError::query(e, sql))?;
                postgres::run(&mut conn, sql, params).await
            }
        }
    }

    fn pin(&self) -> Option<Arc<tokio::sync::Mutex<Option<Pinned>>>> {
        self.pinned.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    /// Starts a transaction that every query of this database and its
    /// clones runs in, on one connection, until the returned value ends it
    /// (for tests: `tylix::testing` rolls each test's writes back with
    /// it). Queries wait for each other meanwhile.
    pub async fn pin_transaction(&self) -> Result<PinnedTransaction, DbError> {
        let begin = |e: sqlx::Error| DbError::new(format!("Starting the test's transaction: {e}"));
        let pinned = match &*self.pool {
            Pool::Sqlite(pool) => Pinned::Sqlite(pool.begin().await.map_err(begin)?),
            Pool::Mysql(pool) => Pinned::Mysql(pool.begin().await.map_err(begin)?),
            Pool::Postgres(pool) => Pinned::Postgres(pool.begin().await.map_err(begin)?),
        };
        let mut slot = self.pinned.lock().unwrap_or_else(|p| p.into_inner());
        if slot.is_some() {
            return Err(DbError::new("This database is already in a pinned transaction."));
        }
        *slot = Some(Arc::new(tokio::sync::Mutex::new(Some(pinned))));
        Ok(PinnedTransaction {
            slot: self.pinned.clone(),
        })
    }

    /// Resolves when the database answers (`/ready`).
    pub async fn ping(&self) -> Result<(), DbError> {
        self.get("SELECT 1", &[]).await.map(|_| ())
    }

    /// Whether a table exists.
    pub async fn has_table(&self, table: &str) -> Result<bool, DbError> {
        let sql = match self.dialect {
            Dialect::Sqlite => "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
            Dialect::Mysql | Dialect::Mariadb => {
                "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?"
            }
            Dialect::Postgres | Dialect::Cockroach => {
                "SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename = ?"
            }
        };
        Ok(self.get(sql, &[Value::from(table)]).await?.is_some())
    }

    /// The columns of a table, in table order (empty when it doesn't
    /// exist).
    pub async fn columns(&self, table: &str) -> Result<Vec<String>, DbError> {
        let sql = match self.dialect {
            Dialect::Sqlite => "SELECT name FROM pragma_table_info(?)",
            Dialect::Mysql | Dialect::Mariadb => {
                "SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION"
            }
            Dialect::Postgres | Dialect::Cockroach => {
                "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? ORDER BY ordinal_position"
            }
        };
        Ok(self
            .all(sql, &[Value::from(table)])
            .await?
            .into_iter()
            .filter_map(|row| row.get("name").and_then(Value::as_str).map(str::to_string))
            .collect())
    }

    /// A query on one table.
    pub fn table(&self, table: &str) -> Query<'_> {
        Query::new(self, table)
    }

    /// Closes every connection (waits for the ones in use).
    pub async fn close(&self) {
        match &*self.pool {
            Pool::Sqlite(pool) => pool.close().await,
            Pool::Mysql(pool) => pool.close().await,
            Pool::Postgres(pool) => pool.close().await,
        }
    }
}

fn ended() -> DbError {
    DbError::new("The test's transaction has ended.")
}

/// Any serializable value as JSON (`Null` when it can't be).
pub fn to_value<T: serde::Serialize + ?Sized>(value: &T) -> Value {
    serde_json::to_value(value).unwrap_or(Value::Null)
}

/// A number column as `i64`, whichever way the driver returned it (`pg`
/// returns `BIGINT` and `COUNT(*)` as text).
pub fn as_i64(value: &Value) -> Option<i64> {
    match value {
        Value::Number(n) => n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)),
        Value::String(s) => s.trim().parse().ok(),
        Value::Bool(b) => Some(i64::from(*b)),
        _ => None,
    }
}
