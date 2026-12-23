//! Read replicas and query timeouts, on the servers in `TYLIX_TEST_*`.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use serde_json::json;
use tylix_core::Env;
use tylix_db::Db;

/// `.env` for the server in `TYLIX_TEST_<name>`, with `more` (where `$HOST`
/// is its host and port).
fn settings(name: &str, more: &[(&str, &str)]) -> Option<Env> {
    let url = std::env::var(format!("TYLIX_TEST_{name}")).ok()?;
    let (_, rest) = url.split_once("://")?;
    let (login, rest) = rest.rsplit_once('@')?;
    let (host, database) = rest.split_once('/')?;
    let (user, password) = login.split_once(':').unwrap_or((login, ""));
    let (hostname, port) = host.split_once(':')?;
    let mut vars: HashMap<String, String> = [
        ("DATABASE_DRIVER", name.to_ascii_lowercase()),
        ("DATABASE_HOST", hostname.into()),
        ("DATABASE_PORT", port.into()),
        ("DATABASE_USER", user.into()),
        ("DATABASE_PASSWORD", password.into()),
        ("DATABASE_NAME", database.split('?').next()?.into()),
    ]
    .into_iter()
    .map(|(k, v): (&str, String)| (k.to_string(), v))
    .collect();
    for (key, value) in more {
        vars.insert(key.to_string(), value.replace("$HOST", host));
    }
    Some(Env::from_map(vars))
}

const SERVERS: [&str; 4] = ["MYSQL", "MARIADB", "POSTGRES", "COCKROACH"];

#[tokio::test]
async fn reads_go_to_a_replica_that_answers() {
    for name in SERVERS {
        // The first can't be reached; the second is the same server.
        let Some(env) = settings(name, &[("DATABASE_REPLICA_HOSTS", "127.0.0.1:1, $HOST")]) else {
            continue;
        };
        let db = Db::from_env(&env, Path::new(".")).unwrap();
        let table = "replica_probe_rust";
        db.run(&format!("DROP TABLE IF EXISTS {table}"), &[]).await.unwrap();
        db.run(&format!("CREATE TABLE {table} (id INT PRIMARY KEY)"), &[])
            .await
            .unwrap();
        db.run(&format!("INSERT INTO {table} (id) VALUES (1)"), &[])
            .await
            .unwrap();
        let queries = Arc::new(AtomicUsize::new(0));
        let seen = queries.clone();
        db.on_query(move |_| {
            seen.fetch_add(1, Ordering::Relaxed);
        });

        let replica = db.replica();
        assert!(replica.is_read_only() && !db.is_read_only(), "{name}");
        for _ in 0..4 {
            assert_eq!(replica.table(table).count().await.unwrap(), 1, "{name}");
        }
        assert_eq!(queries.load(Ordering::Relaxed), 4, "{name}: each query is seen once");
        // Reads are on a read-only connection: they didn't reach the primary.
        let write = format!("INSERT INTO {table} (id) VALUES (2)");
        assert!(replica.all(&write, &[]).await.is_err(), "{name}: a write in a read");
        let err = replica.run(&write, &[]).await.unwrap_err();
        assert!(err.message().contains("only reads"), "{name}: {err}");
        assert!(replica.all(&format!("SELECT nope FROM {table}"), &[]).await.is_err());

        // A test's pinned transaction covers the replica's reads.
        let pinned = db.pin_transaction().await.unwrap();
        db.run(&write, &[]).await.unwrap();
        assert_eq!(replica.table(table).count().await.unwrap(), 2, "{name}: pinned");
        pinned.end(false).await.unwrap();
        db.run(&format!("DROP TABLE {table}"), &[]).await.unwrap();
        db.close().await;

        // None can be reached: the database answers.
        let env = settings(name, &[("DATABASE_REPLICA_HOSTS", "127.0.0.1:1")]).unwrap();
        let db = Db::from_env(&env, Path::new(".")).unwrap();
        let row = db.replica().get("SELECT 1 AS one", &[]).await.unwrap().unwrap();
        assert_eq!(row["one"], json!(1), "{name}");
    }
}

#[tokio::test]
async fn slow_statements_are_stopped() {
    for name in SERVERS {
        let Some(env) = settings(name, &[("DATABASE_QUERY_TIMEOUT_MS", "150")]) else {
            continue;
        };
        let db = Db::from_env(&env, Path::new(".")).unwrap();
        let sleep = if db.dialect().is_mysql() {
            "SELECT SLEEP(5) AS s"
        } else {
            "SELECT CAST(pg_sleep(5) AS TEXT) AS s"
        };
        let started = Instant::now();
        let answer = db.all(sleep, &[]).await;
        // MySQL and MariaDB may end SLEEP() early instead of failing.
        assert!(answer.is_err() || db.dialect().is_mysql(), "{name}: it finished");
        assert!(started.elapsed() < Duration::from_secs(2), "{name}");
        db.all("SELECT 1 AS one", &[]).await.unwrap();
    }
}

#[test]
fn bad_settings_are_refused() {
    for (key, value) in [
        ("DATABASE_REPLICA_HOSTS", "db:port"),
        ("DATABASE_QUERY_TIMEOUT_MS", "soon"),
    ] {
        let env = Env::from_map(HashMap::from([
            ("DATABASE_DRIVER".to_string(), "postgres".to_string()),
            (key.to_string(), value.to_string()),
        ]));
        assert!(Db::from_env(&env, Path::new(".")).is_err(), "{key}");
    }
}
