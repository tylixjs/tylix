//! The HTTP conformance fixture (contract/http/fixture) served by Rust. It
//! registers the same routes as the fixture's app/routes/conformance.js.
//!
//!   conformance --app <app dir>                         pages and public/ from disk
//!   conformance --app <app dir> --pack <file>           pages and public/ from a pack
//!
//! Settings come from <app dir>/.env and the environment, as in Node.

use std::path::PathBuf;

use serde_json::{Value, json};
use tylix_core::Env;
use tylix_http::prelude::*;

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

async fn big() -> Json<Value> {
    let items: Vec<Value> = (0..200).map(|i| json!({ "i": i, "text": "conformance" })).collect();
    Json(json!({ "items": items }))
}

async fn small() -> Json<Value> {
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
    let app = App::with_env(env);
    let app = match pack {
        Some(pack) => app.pack_file(pack, app_dir.join("public")),
        None => app.app_dir(&app_dir),
    };
    app.routes(|r| {
        r.get("/conformance/forbidden", forbidden);
        r.get("/conformance/maintenance", maintenance);
        r.get("/conformance/boom", boom);
        r.post("/api/conformance/echo", echo);
        r.get("/api/conformance/big", big);
        r.get("/api/conformance/small", small);
    })
    .run();
}
