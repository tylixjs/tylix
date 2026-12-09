//! Tests of the API: requests go to the app in-process (no server), on its
//! database, inside a transaction that is rolled back when each test ends.
//! `tylix test` runs them (cargo test in server/).

use tylix::db::row;
use tylix::testing::Client;
use tylix::prelude::json;

#[tokio::test]
async fn hello() {
    let c = Client::new(crate::app).await;
    let res = c.get("/api/hello").await;
    res.assert_status(200);
    assert_eq!(res.get("backend"), "rust");
}

#[tokio::test]
async fn posts() {
    let c = Client::new(crate::app).await;
    c.get("/api/posts").await.assert_status(401);

    // A user made for this test only: the rollback removes it.
    let user = c
        .db()
        .table("users")
        .create(row! { "name" => "Ada", "email" => "ada@example.com", "password" => "not a real hash" })
        .await
        .unwrap();
    let id = user["id"].clone();

    let created = c.post("/api/posts", json!({ "title": "Hello", "body": "First post." })).as_user(id.clone()).await;
    created.assert_status(201);
    assert_eq!(created.get("title"), "Hello");
    let invalid = c.post("/api/posts", json!({ "title": "" })).as_user(id.clone()).await;
    invalid.assert_status(422);
    assert_eq!(invalid.get("errors.title.0"), "Give the post a title.");
    let list = c.get("/api/posts").as_user(id.clone()).await;
    list.assert_status(200);
    assert_eq!(list.get("0.title"), "Hello");
}
