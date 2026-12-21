//! The app-facing API: #[derive(Model)], #[derive(Validate)] with
//! Valid<T>, and .auth() / .permission() on routes.

use std::collections::HashMap;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;
use tylix::core::{AppConfig, Env};
use tylix::db::Db;
use tylix::prelude::*;

const SECRET: &str = "ergonomics-test-secret-0123456789abcdef";

#[derive(Debug, Serialize, Deserialize, Model, Api)]
#[model(table = "posts", soft_deletes, fillable(title, body, user_id))]
pub struct Post {
    pub id: i64,
    pub title: String,
    pub body: Option<String>,
    #[model(belongs_to = User)]
    pub user_id: i64,
    pub deleted_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize, Deserialize, Model)]
#[model(has_many(posts = Post))]
pub struct User {
    pub id: i64,
    pub name: String,
}

#[derive(Debug, Serialize, Deserialize, Validate, Api)]
pub struct NewPost {
    #[validate(max_length = 20, required_message = "Give the post a title.")]
    pub title: String,
    #[validate(min_length = 3)]
    pub body: Option<String>,
    #[validate(one_of("draft", "live"))]
    pub status: Option<String>,
}

async fn store(ctx: Ctx, user: AuthUser, Valid(input): Valid<NewPost>) -> Result<(StatusCode, Json<Post>), Error> {
    let post = Post::create(
        ctx.db()?,
        json!({ "title": input.title, "body": input.body, "user_id": user.user_id, "id": 999 }),
    )
    .await?;
    Ok((StatusCode::CREATED, Json(post)))
}

async fn show(ctx: Ctx, Path(id): Path<i64>) -> Result<Json<Post>, Error> {
    Ok(Json(Post::find(ctx.db()?, id).await?.or_abort(404)?))
}

async fn destroy(ctx: Ctx, Path(id): Path<i64>) -> Result<StatusCode, Error> {
    let post = Post::find(ctx.db()?, id).await?.or_abort(404)?;
    post.delete(ctx.db()?).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn mine(ctx: Ctx, user: AuthUser) -> Result<Json<Vec<Post>>, Error> {
    let me = User::find(ctx.db()?, user.user_id.clone()).await?.or_abort(404)?;
    Ok(Json(me.posts(ctx.db()?).latest().get().await?))
}

async fn setup() -> (axum::Router, Db, std::path::PathBuf) {
    // One folder per test: they run in parallel.
    static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("tylix-ergonomics-{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = Db::sqlite(&dir.join("app.sqlite")).unwrap();
    for sql in [
        "CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, email TEXT, password TEXT, email_verified_at TEXT, created_at TEXT, updated_at TEXT)",
        "CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, body TEXT, user_id INTEGER, deleted_at TEXT, created_at TEXT, updated_at TEXT)",
        "CREATE TABLE auth_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, sid TEXT, user_id INTEGER, token_hash TEXT, prev_token_hash TEXT, rotated_at TEXT, last_used_at TEXT, expires_at TEXT, idle_expires_at TEXT, persistent INTEGER, ip TEXT, user_agent TEXT, data TEXT, created_at TEXT, updated_at TEXT)",
        "CREATE TABLE roles (id INTEGER PRIMARY KEY, name TEXT, description TEXT, created_at TEXT, updated_at TEXT)",
        "CREATE TABLE permissions (id INTEGER PRIMARY KEY, name TEXT, description TEXT, created_at TEXT, updated_at TEXT)",
        "CREATE TABLE role_has_permissions (id INTEGER PRIMARY KEY, role TEXT, permission TEXT)",
        "CREATE TABLE role_inherits (id INTEGER PRIMARY KEY, role TEXT, parent TEXT)",
        "CREATE TABLE model_has_roles (id INTEGER PRIMARY KEY, subject_type TEXT, subject_id TEXT, role TEXT, team TEXT, expires_at TEXT)",
        "CREATE TABLE model_has_permissions (id INTEGER PRIMARY KEY, subject_type TEXT, subject_id TEXT, permission TEXT, effect TEXT, team TEXT, expires_at TEXT)",
        "INSERT INTO users (name) VALUES ('Ann'), ('Bob')",
        "INSERT INTO roles (name) VALUES ('member'), ('editor')",
        "INSERT INTO role_has_permissions (role, permission) VALUES ('member', 'posts.create'), ('editor', 'posts.*'), ('editor', '!posts.publish')",
        "INSERT INTO model_has_roles (subject_type, subject_id, role) VALUES ('user', '2', 'editor')",
    ] {
        db.run(sql, &[]).await.unwrap();
    }
    let env = Env::from_map(HashMap::from([
        ("AUTH_SECRET".to_string(), SECRET.to_string()),
        ("DATABASE_DRIVER".to_string(), "sqlite".to_string()),
        ("DATABASE_FILENAME".to_string(), "app.sqlite".to_string()),
        ("STORE_DRIVER".to_string(), "memory".to_string()),
    ]))
    .with_config(
        AppConfig::parse(br#"{"version":1,"env":{},"config":{"permissions":{"superAdmin":"super-admin","defaultRoles":["member"]}}}"#)
            .unwrap(),
    );
    let router = tylix::App::with_env(env, &dir)
        .auth()
        .routes(|r| {
            r.post("/api/posts", store).permission("posts.create");
            r.get("/api/posts/mine", mine);
            r.get("/api/posts/:id", show);
            r.delete("/api/posts/:id", destroy).permission("posts.delete");
            r.patch("/api/posts/:id/publish", show).permission("posts.publish");
        })
        .into_router()
        .unwrap();
    (router, db, dir)
}

fn token(user_id: i64) -> String {
    let mut claims = serde_json::Map::new();
    claims.insert("userId".into(), json!(user_id));
    tylix::auth_core::legacy::sign_legacy_token(claims, SECRET, Some(600))
}

async fn call(
    router: &axum::Router,
    method: &str,
    path: &str,
    user: Option<i64>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut req = Request::builder().method(method).uri(path);
    if let Some(id) = user {
        req = req.header("authorization", format!("Bearer {}", token(id)));
    }
    let req = match body {
        Some(b) => {
            let text = b.to_string();
            req.header("content-type", "application/json")
                .header("content-length", text.len())
                .body(Body::from(text))
                .unwrap()
        }
        None => req.body(Body::empty()).unwrap(),
    };
    let res = router.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

#[tokio::test]
async fn models_validation_and_guards() {
    let (app, db, dir) = setup().await;

    // .permission() implies .auth().
    let (status, body) = call(&app, "POST", "/api/posts", None, Some(json!({}))).await;
    assert_eq!(
        (status, body),
        (StatusCode::UNAUTHORIZED, json!({ "error": "Not authenticated." }))
    );

    // Valid<T>: Node's messages, the type's rules, custom messages.
    let (status, body) = call(
        &app,
        "POST",
        "/api/posts",
        Some(1),
        Some(json!({ "title": 7, "body": "x", "status": "gone" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        body,
        json!({ "errors": {
            "title": ["This field must be a string."],
            "body": ["This field must be at least 3 characters."],
            "status": ["This field must be one of: draft, live."],
        } })
    );
    let (_, body) = call(&app, "POST", "/api/posts", Some(1), Some(json!({}))).await;
    assert_eq!(body, json!({ "errors": { "title": ["Give the post a title."] } }));

    // A default role grants posts.create; Model::create keeps fillable columns.
    let (status, post) = call(
        &app,
        "POST",
        "/api/posts",
        Some(1),
        Some(json!({ "title": "Hello", "body": "World", "extra": true })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{post}");
    assert_eq!(post["id"], json!(1), "id isn't fillable");
    assert_eq!(post["user_id"], json!(1));
    let (_, mine) = call(&app, "GET", "/api/posts/mine", Some(1), None).await;
    assert_eq!(mine.as_array().map(Vec::len), Some(1));

    // posts.delete: members can't, editors can (posts.*).
    let (status, body) = call(&app, "DELETE", "/api/posts/1", Some(1), None).await;
    assert_eq!(
        (status, body),
        (
            StatusCode::FORBIDDEN,
            json!({ "error": "You do not have permission to do that.", "required": "posts.delete" })
        )
    );
    let (status, _) = call(&app, "PATCH", "/api/posts/1/publish", Some(2), None).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a deny beats posts.*");
    let (status, _) = call(&app, "DELETE", "/api/posts/1", Some(2), None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    // Soft deleted: gone from the API, still in the table, restorable.
    let (status, body) = call(&app, "GET", "/api/posts/1", None, None).await;
    assert_eq!(
        (status, body),
        (StatusCode::NOT_FOUND, json!({ "error": "Page not found" }))
    );
    let trashed = Post::with_trashed(&db).first().await.unwrap().unwrap();
    assert!(trashed.deleted_at.is_some());
    assert!(trashed.restore(&db).await.unwrap());
    let post = Post::find(&db, 1).await.unwrap().unwrap();
    assert_eq!(post.user(&db).await.unwrap().unwrap().name, "Ann");
    let renamed = post
        .update(&db, row! { "title" => "Renamed", "user_id" => 2 })
        .await
        .unwrap();
    assert_eq!((renamed.title.as_str(), renamed.user_id), ("Renamed", 2));

    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn guards_are_described() {
    let description = tylix::App::new()
        .routes(|r| {
            r.post("/api/posts", store).permission("posts.create");
            r.get("/api/posts/mine", mine);
            r.get("/api/open", show).auth();
        })
        .describe();
    let routes = description["routes"].as_array().unwrap();
    assert_eq!(routes[0]["auth"], json!(true));
    assert_eq!(routes[0]["permission"], json!("posts.create"));
    assert_eq!(routes[0]["body"], json!("NewPost"));
    assert_eq!(routes[2]["auth"], json!(true));
    assert_eq!(routes[2]["permission"], Value::Null);
}

#[tokio::test]
async fn eager_loading_reads_each_relation_once() {
    use tylix::db::eager::{belongs_to_in, has_many_in, key_of};
    let (_app, db, dir) = setup().await;
    let ann: User = db
        .table("users")
        .insert_returning(serde_json::from_value(json!({ "name": "Ann" })).unwrap(), "id")
        .await
        .map(|r| from_row(r).unwrap())
        .unwrap();
    let bob: User = db
        .table("users")
        .insert_returning(serde_json::from_value(json!({ "name": "Bob" })).unwrap(), "id")
        .await
        .map(|r| from_row(r).unwrap())
        .unwrap();
    let mut posts = Vec::new();
    for (title, user) in [("a", &ann), ("b", &ann), ("c", &bob)] {
        posts.push(
            Post::create(&db, json!({ "title": title, "user_id": user.id }))
                .await
                .unwrap(),
        );
    }
    // A soft-deleted post is not loaded, as Post::query() wouldn't return it.
    let gone = Post::create(&db, json!({ "title": "gone", "user_id": ann.id }))
        .await
        .unwrap();
    gone.delete(&db).await.unwrap();

    let by_user = has_many_in::<Post>(
        &db,
        "user_id",
        vec![json!(ann.id), json!(bob.id), json!(ann.id), json!(null), json!(424242)],
    )
    .await
    .unwrap();
    assert_eq!(by_user.len(), 2);
    assert_eq!(by_user[&key_of(&json!(ann.id))].len(), 2);
    assert_eq!(by_user[&key_of(&json!(bob.id))][0].title, "c");

    let owners = belongs_to_in::<User>(&db, posts.iter().map(|p| json!(p.user_id)).collect())
        .await
        .unwrap();
    assert_eq!(owners.len(), 2);
    assert_eq!(owners[&key_of(&json!(posts[2].user_id))].name, "Bob");
    let _ = std::fs::remove_dir_all(dir);
}
