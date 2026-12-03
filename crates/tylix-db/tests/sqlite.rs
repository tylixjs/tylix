use serde_json::json;
use tylix_db::{Db, Direction, Value, row};

async fn db() -> Db {
    let db = Db::sqlite(std::path::Path::new(":memory:")).unwrap();
    // The users table `tylix make:auth` migrates on SQLite.
    db.run(
        "CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, email TEXT UNIQUE, password TEXT, email_verified_at TEXT, created_at TEXT, updated_at TEXT)",
        &[],
    )
    .await
    .unwrap();
    db
}

#[tokio::test]
async fn rows_read_like_node_sqlite() {
    let db = db().await;
    let user = db
        .table("users")
        .create(row! { "name" => "Ann", "email" => "ann@example.com", "password" => "x" })
        .await
        .unwrap();
    let keys: Vec<&str> = user.keys().map(String::as_str).collect();
    assert_eq!(
        keys,
        [
            "id",
            "name",
            "email",
            "password",
            "email_verified_at",
            "created_at",
            "updated_at"
        ]
    );
    assert_eq!(user["id"], json!(1));
    assert_eq!(user["email_verified_at"], Value::Null);
    assert!(user["created_at"].as_str().unwrap().ends_with('Z'));
    assert!(db.has_table("users").await.unwrap());
    assert!(!db.has_table("nope").await.unwrap());
}

#[tokio::test]
async fn query_builder() {
    let db = db().await;
    for (name, email) in [("Ann", "a@x.io"), ("Bob", "b@x.io"), ("Cy", "c@x.io")] {
        db.table("users")
            .insert(row! { "name" => name, "email" => email })
            .await
            .unwrap();
    }
    let names = |rows: Vec<tylix_db::Row>| {
        rows.iter()
            .map(|r| r["name"].as_str().unwrap().to_string())
            .collect::<Vec<_>>()
    };
    let rows = db
        .table("users")
        .order_by("id", Direction::Desc)
        .limit(2)
        .get()
        .await
        .unwrap();
    assert_eq!(names(rows), ["Cy", "Bob"]);
    let rows = db.table("users").where_ne("name", "Bob").get().await.unwrap();
    assert_eq!(names(rows), ["Ann", "Cy"]);
    assert_eq!(
        db.table("users")
            .where_eq("email_verified_at", Value::Null)
            .count()
            .await
            .unwrap(),
        3
    );
    assert_eq!(
        db.table("users")
            .where_eq("name", "Bob")
            .touch_update(row! { "name" => "Rob" })
            .await
            .unwrap(),
        1
    );
    assert!(
        db.table("users")
            .where_eq("name", "Rob")
            .first()
            .await
            .unwrap()
            .unwrap()["updated_at"]
            .is_string()
    );
    assert_eq!(
        db.table("users")
            .where_eq("name", "Nobody")
            .update(row! { "name" => "x" })
            .await
            .unwrap(),
        0
    );
    assert_eq!(db.table("users").where_eq("name", "Ann").delete().await.unwrap(), 1);
    let err = db
        .table("users")
        .insert(row! { "email" => "c@x.io" })
        .await
        .unwrap_err();
    assert!(err.is_unique_violation(), "{err}");
    let err = db.table("nope").get().await.unwrap_err();
    assert!(err.is_missing_table(), "{err}");
}

// A file database is put in WAL, as Node's SqliteAdapter does, so the
// server's writes commit while a worker is reading.
#[tokio::test]
async fn file_database_uses_wal() {
    let dir = std::env::temp_dir().join(format!("tylix-wal-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("app.sqlite");
    let _ = std::fs::remove_file(&file);
    let db = Db::sqlite(&file).unwrap();
    let mode = db.get("PRAGMA journal_mode", &[]).await.unwrap().unwrap();
    assert_eq!(mode.get("journal_mode"), Some(&json!("wal")));
    let sync = db.get("PRAGMA synchronous", &[]).await.unwrap().unwrap();
    assert_eq!(sync.get("synchronous"), Some(&json!(1)), "NORMAL");
    let memory = Db::sqlite(std::path::Path::new(":memory:")).unwrap();
    let mode = memory.get("PRAGMA journal_mode", &[]).await.unwrap().unwrap();
    assert_eq!(mode.get("journal_mode"), Some(&json!("memory")));
    std::fs::remove_dir_all(&dir).unwrap();
}
