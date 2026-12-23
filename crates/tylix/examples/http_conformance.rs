//! The HTTP conformance fixture (contract/http/fixture) served by Rust. It
//! registers the same routes as the fixture's app/routes/conformance.js.
//! (The whole app, not only tylix-http: `Valid<T>`, and the store the page
//! cache keeps its pages in.)
//!
//!   conformance --app <app dir>                         pages and public/ from disk
//!   conformance --app <app dir> --pack <file>           pages and public/ from a pack
//!
//! Settings come from <app dir>/.env and the environment, as in Node.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tylix::storage::Storage;
use tylix::{Ctx, StoredFile, Upload, UploadRules, Valid, Validate};
use tylix_core::Env;
use tylix_http::prelude::{Error, HttpError, Json, JsonBody, RawBody, abort};

async fn forbidden() -> Result<(), Error> {
    abort!(403, "CONFORMANCE_FORBIDDEN");
}

async fn maintenance() -> Result<(), Error> {
    Err(HttpError::new(503).header("Retry-After", "120").into())
}

async fn boom() -> Result<(), Error> {
    Err(Error::internal("CONFORMANCE_BOOM"))
}

async fn echo(JsonBody(body): JsonBody, RawBody(raw): RawBody) -> Json<Value> {
    Json(json!({ "body": body, "raw": String::from_utf8_lossy(&raw) }))
}

// Files (contract/http/uploads.md).
async fn list_files(JsonBody(body): JsonBody, upload: Upload) -> Json<Value> {
    let files: Vec<Value> = upload
        .files()
        .iter()
        .map(
            |f| json!({ "field": f.field, "name": f.name, "type": f.content_type, "size": f.size, "sha256": f.sha256 }),
        )
        .collect();
    Json(json!({ "body": body, "files": files }))
}

async fn nobody(_: axum::extract::Request, _: axum::middleware::Next) -> Error {
    Error::json(401, json!({ "error": "Not authenticated." }))
}

async fn store_file(ctx: Ctx, upload: Upload) -> Result<(axum::http::StatusCode, Json<StoredFile>), Error> {
    let file = upload.file("file").ok_or_else(|| Error::internal("no file"))?;
    Ok((axum::http::StatusCode::CREATED, Json(file.store(&ctx, "kept").await?)))
}

async fn store_in_s3(ctx: Ctx, JsonBody(body): JsonBody, upload: Upload) -> Result<Json<Value>, Error> {
    let s3 = Storage::new(std::path::Path::new("."), |name| match name {
        "STORAGE_DRIVER" => Some("s3".into()),
        _ => ctx.env().get(name),
    })?;
    let key = body["key"].as_str().unwrap_or_default();
    let file = upload.file("file").ok_or_else(|| Error::internal("no file"))?;
    let url = s3.put(key, file.path(), &file.content_type).await?;
    let signed = s3.signed_url(key, 60)?;
    let small = s3.put("b.txt", b"bytes".to_vec(), "text/plain").await?;
    s3.delete("b.txt").await?;
    s3.delete("b.txt").await?;
    Ok(Json(json!({ "url": url, "signed": signed, "small": small })))
}

// router.rules gives it a bodyLimit above MAX_BODY_BYTES (http.rules.*).
async fn upload(RawBody(raw): RawBody) -> Json<Value> {
    Json(json!({ "bytes": raw.len() }))
}

// The same rules as the Node fixture's signup schema.
#[derive(Serialize, Deserialize, Validate)]
struct Signup {
    #[validate(max_length = 20, required_message = "Tell us your name.")]
    name: String,
    #[validate(email)]
    email: String,
    #[validate(min = 13, max = 120)]
    #[serde(skip_serializing_if = "Option::is_none")]
    age: Option<i64>,
    #[validate(one_of("admin", "member"))]
    #[serde(skip_serializing_if = "Option::is_none")]
    role: Option<String>,
    #[validate(min_length = 8, confirmed)]
    password: String,
}

async fn signup(Valid(body): Valid<Signup>) -> Json<Signup> {
    Json(body)
}

async fn big() -> Json<Value> {
    let items: Vec<Value> = (0..200).map(|i| json!({ "i": i, "text": "conformance" })).collect();
    Json(json!({ "items": items }))
}

async fn small() -> Json<Value> {
    Json(json!({ "ok": true }))
}

// For streamed server renders: the page waits on it.
async fn slow() -> Json<Value> {
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    Json(json!({ "ok": true }))
}

// Longer than the server render may take (TYLIX_RENDER_TIMEOUT_MS=1000).
async fn stuck() -> Json<Value> {
    tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
    Json(json!({ "ok": true }))
}

fn main() {
    let mut args = std::env::args().skip(1);
    let mut app_dir = None;
    let mut pack = None;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--app" => app_dir = args.next().map(PathBuf::from),
            "--pack" => pack = args.next().map(PathBuf::from),
            other => {
                eprintln!("unknown argument {other}");
                std::process::exit(2);
            }
        }
    }
    let Some(app_dir) = app_dir else {
        eprintln!("usage: conformance --app <dir> [--pack <file>]");
        std::process::exit(2);
    };
    let env = Env::load(&app_dir, "production").unwrap_or_else(|err| panic!("reading .env: {err}"));
    let app = tylix::App::with_env(env, &app_dir);
    let app = match pack {
        Some(pack) => app.pack_file(pack),
        None => app.app_dir(&app_dir),
    };
    app.routes(|r| {
        r.get("/conformance/forbidden", forbidden);
        r.get("/conformance/maintenance", maintenance);
        r.get("/conformance/boom", boom);
        r.post("/api/conformance/echo", echo);
        r.post("/api/conformance/upload", upload);
        let types = ["image/*", "text/csv", "application/vnd.oasis.opendocument.text"];
        r.post("/api/conformance/files", list_files)
            .upload(UploadRules::new().max_bytes(4096).max_files(2).types(types));
        r.post("/api/conformance/files/any", list_files)
            .upload(UploadRules::new().max_files(1));
        r.post("/api/conformance/files/store", store_file)
            .upload(UploadRules::new());
        // A guard that lets nobody in: nothing may be read or written.
        // (contract/auth has one with .auth().)
        let guarded = "/api/conformance/files/guarded";
        r.untyped().reads_multipart(axum::http::Method::POST, guarded);
        r.untyped().route(
            guarded,
            axum::routing::post(list_files).route_layer(axum::middleware::from_fn(nobody)),
        );
        r.post("/api/conformance/files/s3", store_in_s3)
            .upload(UploadRules::new());
        r.untyped().post("/api/conformance/signup", signup);
        r.get("/api/conformance/big", big);
        r.get("/api/conformance/small", small);
        r.get("/api/conformance/slow", slow);
        r.get("/api/conformance/stuck", stuck);
    })
    .run();
}
