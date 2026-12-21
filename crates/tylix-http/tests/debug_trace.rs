//! With APP_DEBUG, a crash's JSON answer says where it happened (src/trace.rs).

use std::collections::HashMap;

use axum::body::Body;
use axum::http::Request;
use http_body_util::BodyExt;
use serde_json::Value;
use tower::ServiceExt;
use tylix_core::Env;
use tylix_http::{App, Error};

#[derive(Debug)]
struct Gone;
impl std::fmt::Display for Gone {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the database is gone")
    }
}
impl std::error::Error for Gone {}

fn lookup() -> Result<i64, Gone> {
    Err(Gone)
}

async fn fails() -> Result<String, Error> {
    let n = lookup()?; // line 27: where the error is placed
    Ok(n.to_string())
}

async fn panics() -> Result<String, Error> {
    let list: Vec<i64> = Vec::new();
    Ok(list[3].to_string()) // line 33
}

async fn get(debug: bool, path: &str) -> (u16, Value) {
    let env = Env::from_map(HashMap::from([
        ("APP_DEBUG".to_string(), debug.to_string()),
        ("LOG_LEVEL".to_string(), "silent".to_string()),
    ]));
    let router = App::with_env(env)
        .routes(|r| {
            r.get("/api/fails", fails);
            r.get("/api/panics", panics);
        })
        .into_router()
        .unwrap();
    let req = Request::builder()
        .uri(path)
        .header("accept", "application/json")
        .body(Body::empty())
        .unwrap();
    let res = router.oneshot(req).await.unwrap();
    let status = res.status().as_u16();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&bytes).unwrap())
}

fn first_app(debug: &Value) -> &Value {
    debug["frames"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["kind"] == "app")
        .expect("an app frame")
}

#[tokio::test]
async fn an_error_is_placed_at_its_question_mark() {
    let (status, body) = get(true, "/api/fails").await;
    assert_eq!(status, 500);
    let debug = &body["debug"];
    assert_eq!(debug["message"], "the database is gone");
    assert_eq!(debug["runtime"], "Rust");
    assert!(debug["name"].as_str().unwrap().ends_with("Gone"), "{}", debug["name"]);
    let frame = first_app(debug);
    assert!(
        frame["file"].as_str().unwrap().ends_with("tests/debug_trace.rs"),
        "{frame}"
    );
    assert_eq!(frame["line"], 27);
}

#[tokio::test]
async fn a_panic_is_placed_where_it_panicked() {
    let (status, body) = get(true, "/api/panics").await;
    assert_eq!(status, 500);
    let debug = &body["debug"];
    assert_eq!(debug["name"], "panic");
    let frame = first_app(debug);
    assert!(
        frame["file"].as_str().unwrap().ends_with("tests/debug_trace.rs"),
        "{frame}"
    );
    assert_eq!(frame["line"], 33);
}

#[tokio::test]
async fn nothing_without_app_debug() {
    let (_, body) = get(false, "/api/fails").await;
    assert!(body.get("debug").is_none(), "{body}");
}
