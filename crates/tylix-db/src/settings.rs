//! Where the app's database is, read from the same settings `loadConfig`
//! (`@tylix/shared`) reads, with the same per-driver defaults.

use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::time::Duration;

use sqlx::mysql::{MySqlConnectOptions, MySqlSslMode};
use sqlx::postgres::{PgConnectOptions, PgSslMode};
use tylix_core::Env;

use crate::{DbError, Dialect};

/// How to reach one database.
#[derive(Debug, Clone)]
pub enum Driver {
    Sqlite { path: PathBuf },
    Mysql(MySqlConnectOptions),
    Postgres(PgConnectOptions),
}

/// The app's database settings.
#[derive(Debug, Clone)]
pub struct DatabaseSettings {
    pub dialect: Dialect,
    pub driver: Driver,
    /// The pool's size (`DATABASE_POOL_MAX`; default 10, as the Node
    /// drivers; 8 for SQLite files).
    pub max_connections: u32,
    /// `TYLIX_DB_READ_ONLY=1` (`tylix tinker --read-only`): the database
    /// refuses every write on this app's connections. SQLite files are
    /// opened read-only; the others get a read-only session.
    pub read_only: bool,
    /// `DATABASE_QUERY_TIMEOUT_MS` (default 0, no limit): the database stops
    /// a statement that runs longer. On MySQL only `SELECT`s have one;
    /// SQLite has none.
    pub query_timeout: Duration,
    /// `DATABASE_REPLICA_HOSTS` (comma separated `host` or `host:port`):
    /// the read replicas of [`crate::Db::replica`]. The other settings are
    /// the database's.
    pub replicas: Vec<Driver>,
    /// One of them.
    pub(crate) is_replica: bool,
}

impl DatabaseSettings {
    // How long a statement waits for a connection: sqlx's 30 s, but less
    // for a replica, where another server can answer.
    pub(crate) fn acquire_timeout(&self) -> Duration {
        Duration::from_secs(if self.is_replica { 2 } else { 30 })
    }

    /// `DATABASE_DRIVER` (default `sqlite`; `none` counts as unset) and its
    /// settings. Missing values take `loadConfig`'s defaults: host
    /// `127.0.0.1`, the driver's port, user `root` (MySQL, MariaDB,
    /// CockroachDB) or `postgres`, and the app folder's name as the
    /// database name.
    pub fn from_env(env: &Env, base_dir: &Path) -> Result<Self, DbError> {
        let driver = env
            .get_non_empty("DATABASE_DRIVER")
            .filter(|d| d != "none")
            .unwrap_or_else(|| "sqlite".into())
            .to_ascii_lowercase();
        let folder_name = std::fs::canonicalize(base_dir)
            .ok()
            .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
            .unwrap_or_else(|| "tylix".into());
        let host = env.get_non_empty("DATABASE_HOST").unwrap_or_else(|| "127.0.0.1".into());
        let port = |default: u16| -> Result<u16, DbError> {
            match env.get_non_empty("DATABASE_PORT") {
                None => Ok(default),
                Some(p) => p
                    .trim()
                    .parse()
                    .map_err(|_| DbError::new(format!("DATABASE_PORT must be a port number, got {p:?}."))),
            }
        };
        let user = |default: &str| env.get_non_empty("DATABASE_USER").unwrap_or_else(|| default.into());
        let password = env.get("DATABASE_PASSWORD").unwrap_or_default();
        let database = env.get_non_empty("DATABASE_NAME").unwrap_or(folder_name);
        let pool_max = match env.get_non_empty("DATABASE_POOL_MAX") {
            None => None,
            Some(n) => Some(n.trim().parse::<u32>().ok().filter(|n| *n > 0).ok_or_else(|| {
                DbError::new(format!("DATABASE_POOL_MAX must be a whole number above 0, got {n:?}."))
            })?),
        };

        let (dialect, driver) = match driver.as_str() {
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
                (Dialect::Sqlite, Driver::Sqlite { path })
            }
            "mysql" | "mariadb" => {
                let mut options = MySqlConnectOptions::new()
                    .host(&host)
                    .port(port(3306)?)
                    .username(&user("root"))
                    .password(&password)
                    .database(&database)
                    // mysql2's default charset.
                    .charset("utf8mb4");
                // DATABASE_SSL=true: TLS, with the certificate and host name
                // checked. DATABASE_SSL_CA (a provider's own CA) turns it on
                // by itself.
                let ca = env.get_non_empty("DATABASE_SSL_CA");
                match env.get_non_empty("DATABASE_SSL").as_deref() {
                    Some("false" | "0") => options = options.ssl_mode(MySqlSslMode::Disabled),
                    Some("true" | "1") => options = options.ssl_mode(MySqlSslMode::VerifyIdentity),
                    _ if ca.is_some() => options = options.ssl_mode(MySqlSslMode::VerifyIdentity),
                    _ => {}
                }
                if let Some(ca) = ca {
                    options = options.ssl_ca(base_dir.join(ca));
                }
                let dialect = if driver == "mariadb" {
                    Dialect::Mariadb
                } else {
                    Dialect::Mysql
                };
                (dialect, Driver::Mysql(options))
            }
            "postgres" | "postgresql" | "cockroach" | "cockroachdb" => {
                let cockroach = driver.starts_with("cockroach");
                // DATABASE_URL (as hosted databases give out) wins over the
                // separate values, as in loadConfig.
                let mut options = match env.get_non_empty("DATABASE_URL") {
                    Some(url) => PgConnectOptions::from_str(&url)
                        .map_err(|e| DbError::new(format!("DATABASE_URL isn't a usable PostgreSQL URL: {e}")))?,
                    None => PgConnectOptions::new()
                        .host(&host)
                        .port(port(if cockroach { 26257 } else { 5432 })?)
                        .username(&user(if cockroach { "root" } else { "postgres" }))
                        .password(&password)
                        .database(&database)
                        // node-postgres doesn't use TLS unless asked to.
                        .ssl_mode(PgSslMode::Disable),
                };
                // DATABASE_SSL=true: TLS, with the certificate checked
                // (node-postgres's `ssl: true`).
                match env.get_non_empty("DATABASE_SSL").as_deref() {
                    Some("true" | "1") => options = options.ssl_mode(PgSslMode::VerifyFull),
                    Some("false" | "0") => options = options.ssl_mode(PgSslMode::Disable),
                    _ => {}
                }
                if cockroach {
                    // The CockroachAdapter's session: SERIAL ids from a
                    // sequence and 4-byte INTs, so ids are small numbers.
                    options = options.options([("serial_normalization", "sql_sequence"), ("default_int_size", "4")]);
                }
                let dialect = if cockroach {
                    Dialect::Cockroach
                } else {
                    Dialect::Postgres
                };
                (dialect, Driver::Postgres(options))
            }
            "mongodb" => {
                return Err(DbError::new(
                    "DATABASE_DRIVER=mongodb isn't supported by the Rust backend (rfcs/0001-rust-backend.md). Use SQLite, MySQL, MariaDB, PostgreSQL or CockroachDB.",
                ));
            }
            other => {
                return Err(DbError::new(format!(
                    "Unknown DATABASE_DRIVER \"{other}\". Use sqlite, mysql, mariadb, postgres or cockroach."
                )));
            }
        };
        let max_connections = pool_max.unwrap_or(match &driver {
            Driver::Sqlite { path } if path.as_os_str() == ":memory:" => 1,
            Driver::Sqlite { .. } => 8,
            _ => 10,
        });
        let query_timeout = match env.get_non_empty("DATABASE_QUERY_TIMEOUT_MS") {
            None => Duration::ZERO,
            Some(n) => Duration::from_millis(n.trim().parse().map_err(|_| {
                DbError::new(format!(
                    "DATABASE_QUERY_TIMEOUT_MS must be a whole number, 0 or more, got {n:?}."
                ))
            })?),
        };
        let hosts = env.get_non_empty("DATABASE_REPLICA_HOSTS").unwrap_or_default();
        let replicas = hosts
            .split(',')
            .map(str::trim)
            .filter(|host| !host.is_empty())
            .map(|host| at_host(&driver, host))
            .collect::<Result<Vec<_>, _>>()?
            .into_iter()
            .flatten()
            .collect();
        Ok(Self {
            query_timeout,
            replicas,
            is_replica: false,
            dialect,
            driver,
            max_connections,
            read_only: matches!(env.get_non_empty("TYLIX_DB_READ_ONLY").as_deref(), Some("1" | "true")),
        })
    }
}

/// The same database at another `host` or `host:port`; `None` for SQLite.
fn at_host(driver: &Driver, entry: &str) -> Result<Option<Driver>, DbError> {
    let (host, port) = match entry.rsplit_once(':') {
        // An IPv6 address without a port has colons of its own.
        Some((host, port)) if !host.contains(':') || host.ends_with(']') => {
            let port = port
                .parse::<u16>()
                .ok()
                .filter(|p| *p > 0)
                .ok_or_else(|| DbError::new(format!("DATABASE_REPLICA_HOSTS has a bad port: {entry:?}.")))?;
            (host, Some(port))
        }
        _ => (entry, None),
    };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    Ok(match driver {
        Driver::Sqlite { .. } => None,
        Driver::Mysql(options) => {
            let options = options.clone().host(host);
            Some(Driver::Mysql(match port {
                Some(port) => options.port(port),
                None => options,
            }))
        }
        Driver::Postgres(options) => {
            let options = options.clone().host(host);
            Some(Driver::Postgres(match port {
                Some(port) => options.port(port),
                None => options,
            }))
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn env(pairs: &[(&str, &str)]) -> Env {
        Env::from_map(
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect::<HashMap<_, _>>(),
        )
    }

    #[test]
    fn defaults_follow_load_config() {
        let s = DatabaseSettings::from_env(&env(&[]), Path::new(".")).unwrap();
        assert_eq!(s.dialect, Dialect::Sqlite);
        let s = DatabaseSettings::from_env(&env(&[("DATABASE_DRIVER", "none")]), Path::new(".")).unwrap();
        assert_eq!(s.dialect, Dialect::Sqlite);
        let s = DatabaseSettings::from_env(&env(&[("DATABASE_DRIVER", "mariadb")]), Path::new(".")).unwrap();
        assert_eq!(s.dialect, Dialect::Mariadb);
        assert_eq!(s.max_connections, 10);
        let Driver::Mysql(options) = s.driver else { panic!() };
        assert_eq!(options.get_port(), 3306);
        assert_eq!(options.get_username(), "root");
        let s = DatabaseSettings::from_env(&env(&[("DATABASE_DRIVER", "cockroach")]), Path::new(".")).unwrap();
        let Driver::Postgres(options) = s.driver else { panic!() };
        assert_eq!(options.get_port(), 26257);
        assert!(DatabaseSettings::from_env(&env(&[("DATABASE_DRIVER", "mongodb")]), Path::new(".")).is_err());
        assert!(
            DatabaseSettings::from_env(
                &env(&[("DATABASE_DRIVER", "postgres"), ("DATABASE_PORT", "x")]),
                Path::new(".")
            )
            .is_err()
        );
    }

    #[test]
    fn mysql_tls() {
        let mode = |pairs: &[(&str, &str)]| {
            let pairs = [&[("DATABASE_DRIVER", "mysql")], pairs].concat();
            let s = DatabaseSettings::from_env(&env(&pairs), Path::new(".")).unwrap();
            let Driver::Mysql(options) = s.driver else { panic!() };
            options.get_ssl_mode()
        };
        assert!(matches!(mode(&[]), MySqlSslMode::Preferred));
        assert!(matches!(
            mode(&[("DATABASE_SSL", "true")]),
            MySqlSslMode::VerifyIdentity
        ));
        assert!(matches!(
            mode(&[("DATABASE_SSL_CA", "ca.pem")]),
            MySqlSslMode::VerifyIdentity
        ));
        assert!(matches!(
            mode(&[("DATABASE_SSL", "false"), ("DATABASE_SSL_CA", "ca.pem")]),
            MySqlSslMode::Disabled
        ));
    }
}
