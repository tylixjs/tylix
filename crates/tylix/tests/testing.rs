//! tylix::testing: the in-process client, on a real SQLite database, with
//! each test's writes rolled back.

use std::path::PathBuf;

use serde_json::json;
use tylix::db::Db;
use tylix::prelude::*;
use tylix::testing::{Client, Options};

async fn store(ctx: Ctx, user: AuthUser, Json(body): Json<Value>) -> Result<(StatusCode, Json<Row>), Error> {
    let title = body["title"].as_str().unwrap_or_default().to_string();
    if title.is_empty() {
        return Err(Error::validation([("title", "Give the post a title.")]));
    }
    let db = ctx.db()?;
    let id = db
        .table("posts")
        .insert(row! { "title" => title.clone(), "user_id" => user.user_id.clone() })
        .await?;
    ctx.dispatch("SendWelcome", json!({ "title": title })).await?;
    ctx.mail()
        .send(
            Message::new()
                .to("ada@example.com")
                .subject(format!("New post {title}"))
                .text("hi"),
        )
        .await?;
    Ok((
        StatusCode::CREATED,
        Json(db.table("posts").where_eq("id", id).first().await?.or_abort(500)?),
    ))
}

async fn index(ctx: Ctx) -> Result<Json<Vec<Row>>, Error> {
    Ok(Json(ctx.db()?.table("posts").get().await?))
}

fn app() -> App {
    App::new().auth().routes(|r| {
        r.post("/api/posts", store);
        r.get("/api/posts", index);
    })
}

// An app folder with a SQLite database that has the tables.
async fn folder(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("tylix-testing-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("tylix.config.js"), "export default {}\n").unwrap();
    std::fs::write(
        dir.join(".env"),
        "DATABASE_DRIVER=sqlite\nDATABASE_FILENAME=app.sqlite\nMAIL_DRIVER=log\n",
    )
    .unwrap();
    let db = Db::sqlite(&dir.join("app.sqlite")).unwrap();
    for sql in [
        "CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, user_id INTEGER)",
        "CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT, payload TEXT, status TEXT DEFAULT 'pending', attempts INTEGER DEFAULT 0, available_at TEXT, created_at TEXT, updated_at TEXT)",
    ] {
        db.run(sql, &[]).await.unwrap();
    }
    db.close().await;
    dir
}

async fn count(dir: &std::path::Path) -> i64 {
    let db = Db::sqlite(&dir.join("app.sqlite")).unwrap();
    let n = db.table("posts").count().await.unwrap();
    db.close().await;
    n as i64
}

#[tokio::test]
async fn requests_as_users_rolled_back() {
    let dir = folder("rollback").await;
    let options = || Options {
        dir: Some(dir.clone()),
        ..Default::default()
    };
    {
        let c = Client::with(app, options()).await;
        c.get("/api/posts").await.assert_status(200);
        c.post("/api/posts", json!({ "title": "Hi" })).await.assert_status(401);

        let created = c.post("/api/posts", json!({ "title": "Hi" })).as_user(7).await;
        created.assert_status(201);
        assert_eq!(created.get("title"), "Hi");
        assert_eq!(created.get("user_id"), 7);
        let invalid = c.post("/api/posts", json!({ "title": "" })).as_user(7).await;
        invalid.assert_status(422);
        assert_eq!(invalid.get("errors.title.0"), "Give the post a title.");

        // The test's own queries see the requests' rows.
        assert_eq!(c.db().table("posts").count().await.unwrap(), 1);
        assert_eq!(c.get("/api/posts").await.get("0.title"), "Hi");

        let jobs = c.dispatched("SendWelcome").await;
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0]["payload"]["title"], "Hi");
        assert_eq!(c.mail_to("ADA@example.com").len(), 1);
        assert_eq!(c.mail()[0].subject, "New post Hi");
        c.finish().await;
    }
    assert_eq!(count(&dir).await, 0, "rolled back by finish");

    {
        let c = Client::with(app, options()).await;
        c.post("/api/posts", json!({ "title": "Dropped" }))
            .as_user(1)
            .await
            .assert_status(201);
    }
    // Dropped without finish: rolled back as its connection closes.
    let mut left = count(&dir).await;
    for _ in 0..50 {
        if left == 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        left = count(&dir).await;
    }
    assert_eq!(left, 0, "rolled back on drop");

    {
        let c = Client::with(
            app,
            Options {
                keep_data: true,
                ..options()
            },
        )
        .await;
        c.post("/api/posts", json!({ "title": "Kept" }))
            .as_user(1)
            .await
            .assert_status(201);
    }
    assert_eq!(count(&dir).await, 1, "keep_data commits");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn the_test_environment() {
    let dir = folder("env").await;
    std::fs::write(dir.join(".env.test"), "GREETING=from .env.test\n").unwrap();
    let c = Client::with(
        || {
            App::new().routes(|r| {
                r.get("/api/env", |ctx: Ctx| async move {
                    Json(json!({
                        "mode": ctx.env().mode(),
                        "greeting": ctx.env().get("GREETING"),
                        "store": ctx.store().map(|s| s.driver()).unwrap_or("none"),
                        "extra": ctx.env().get("EXTRA"),
                    }))
                });
            })
        },
        Options {
            dir: Some(dir.clone()),
            env: vec![("EXTRA".into(), "yes".into())],
            ..Default::default()
        },
    )
    .await;
    let res = c.get("/api/env").await;
    res.assert_status(200);
    assert_eq!(
        res.json,
        json!({ "mode": "test", "greeting": "from .env.test", "store": "memory", "extra": "yes" })
    );
    // App::new() outside a client reads the current folder again.
    assert!(App::new().env().get("EXTRA").is_none());
    drop(c);
    let _ = std::fs::remove_dir_all(&dir);
}
