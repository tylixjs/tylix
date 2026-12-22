//! `TYLIX_DB_READ_ONLY=1` (`tylix tinker --read-only`): the database refuses
//! writes on every connection of the pool. SQLite always, and the servers in
//! `TYLIX_TEST_*` (drivers.rs).

use std::collections::HashMap;
use std::path::Path;

use serde_json::json;
use tylix_core::Env;
use tylix_db::{Db, Dialect};

const TABLE: &str = "read_only_probe_rs";

// mysql://user:pass@host:port/name as DATABASE_* variables.
fn variables(url: &str) -> HashMap<String, String> {
    let (driver, rest) = url.split_once("://").unwrap();
    let (login, place) = rest.split_once('@').unwrap();
    let (user, password) = login.split_once(':').unwrap_or((login, ""));
    let (address, name) = place.split_once('/').unwrap();
    let (host, port) = address.split_once(':').unwrap();
    [
        ("DATABASE_DRIVER", driver),
        ("DATABASE_HOST", host),
        ("DATABASE_PORT", port),
        ("DATABASE_USER", user),
        ("DATABASE_PASSWORD", password),
        ("DATABASE_NAME", name),
    ]
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .into()
}

fn open(mut vars: HashMap<String, String>, read_only: bool) -> Db {
    if read_only {
        vars.insert("TYLIX_DB_READ_ONLY".into(), "1".into());
    }
    Db::from_env(&Env::from_map(vars), Path::new(".")).unwrap()
}

async fn refuses_writes(vars: HashMap<String, String>) {
    let writer = open(vars.clone(), false);
    let label = writer.dialect();
    let id = match label {
        Dialect::Sqlite => "INTEGER PRIMARY KEY AUTOINCREMENT",
        Dialect::Mysql | Dialect::Mariadb => "INT AUTO_INCREMENT PRIMARY KEY",
        _ => "SERIAL PRIMARY KEY",
    };
    let drop = format!("DROP TABLE IF EXISTS {TABLE}");
    writer.run(&drop, &[]).await.unwrap();
    writer
        .run(&format!("CREATE TABLE {TABLE} (id {id}, title VARCHAR(50))"), &[])
        .await
        .unwrap();
    let insert = format!("INSERT INTO {TABLE} (title) VALUES (?)");
    writer.run(&insert, &[json!("kept")]).await.unwrap();

    let reader = open(vars, true);
    assert!(reader.is_read_only() && !writer.is_read_only());
    let refused = |what: &str, message: String| {
        let m = message.to_ascii_lowercase();
        assert!(
            m.contains("read only") || m.contains("read-only") || m.contains("readonly"),
            "{label:?} {what}: {message}"
        );
    };
    // At once, so the pool opens several connections.
    let tasks: Vec<_> = (0..12)
        .map(|_| {
            let (db, sql) = (reader.clone(), insert.clone());
            tokio::spawn(async move { db.run(&sql, &[json!("no")]).await })
        })
        .collect();
    for task in tasks {
        refused("insert", task.await.unwrap().unwrap_err().message().to_string());
    }
    let error = reader.run(&format!("DROP TABLE {TABLE}"), &[]).await.unwrap_err();
    refused("drop", error.message().to_string());
    let rows = reader.all(&format!("SELECT title FROM {TABLE}"), &[]).await.unwrap();
    assert_eq!(rows.len(), 1, "{label:?}");
    assert_eq!(rows[0].get("title"), Some(&json!("kept")), "{label:?}");
    writer.run(&drop, &[]).await.unwrap();
}

#[tokio::test]
async fn writes_are_refused() {
    let dir = std::env::temp_dir().join(format!("tylix-ro-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let sqlite = |file: &str| {
        HashMap::from([
            ("DATABASE_DRIVER".to_string(), "sqlite".to_string()),
            (
                "DATABASE_FILENAME".to_string(),
                dir.join(file).to_string_lossy().into_owned(),
            ),
        ])
    };
    refuses_writes(sqlite("app.sqlite")).await;
    // A read-only app never creates the file.
    assert!(open(sqlite("missing.sqlite"), true).ping().await.is_err());
    assert!(!dir.join("missing.sqlite").exists());
    std::fs::remove_dir_all(&dir).unwrap();

    for var in [
        "TYLIX_TEST_MYSQL",
        "TYLIX_TEST_MARIADB",
        "TYLIX_TEST_POSTGRES",
        "TYLIX_TEST_COCKROACH",
    ] {
        if let Ok(url) = std::env::var(var)
            && !url.is_empty()
        {
            refuses_writes(variables(&url)).await;
        }
    }
}
