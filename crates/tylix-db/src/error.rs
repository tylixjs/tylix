use std::fmt;

/// A database error: the driver's message, and the statement that failed
/// (kept out of [`fmt::Display`], so responses and logs never print
/// parameters by accident).
#[derive(Debug, Clone)]
pub struct DbError {
    message: String,
    sql: Option<String>,
    lost: bool,
}

impl DbError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            sql: None,
            lost: false,
        }
    }

    pub(crate) fn query(err: sqlx::Error, sql: &str) -> Self {
        Self {
            message: err.to_string(),
            sql: Some(sql.to_string()),
            lost: is_connection_error(&err),
        }
    }

    pub fn message(&self) -> &str {
        &self.message
    }

    /// The SQL that failed, when a statement did.
    pub fn sql(&self) -> Option<&str> {
        self.sql.as_deref()
    }

    /// A statement refused before the driver ran it.
    pub(crate) fn statement(message: impl Into<String>, sql: &str) -> Self {
        Self {
            sql: Some(sql.to_string()),
            ..Self::new(message)
        }
    }

    /// The connection failed rather than the statement: another server may
    /// answer it.
    pub(crate) fn connection_lost(&self) -> bool {
        self.lost
    }

    /// A unique index refused the row (two sign-ups with one email).
    pub fn is_unique_violation(&self) -> bool {
        let m = self.message.to_ascii_lowercase();
        m.contains("unique constraint") || m.contains("duplicate entry") || m.contains("duplicate key")
    }

    /// The table doesn't exist (migrations not run).
    pub fn is_missing_table(&self) -> bool {
        let m = self.message.to_ascii_lowercase();
        m.contains("no such table")
            || (m.contains("table") && m.contains("doesn't exist"))
            || (m.contains("relation") && m.contains("does not exist"))
    }
}

fn is_connection_error(err: &sqlx::Error) -> bool {
    use sqlx::Error::{Database, Io, PoolClosed, PoolTimedOut, Protocol, Tls, WorkerCrashed};
    match err {
        Io(_) | Tls(_) | Protocol(_) | PoolTimedOut | PoolClosed | WorkerCrashed => true,
        // Shutting down, starting up, too many connections, connection
        // exceptions (MySQL's too).
        Database(e) => e
            .code()
            .is_some_and(|code| code.starts_with("57P0") || code.starts_with("08") || code == "53300"),
        _ => false,
    }
}

impl fmt::Display for DbError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Database error: {}", self.message)
    }
}

impl std::error::Error for DbError {}
