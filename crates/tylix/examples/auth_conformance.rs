//! The auth conformance fixture (contract/auth/fixture, after `tylix
//! make:auth` and `tylix migrate`) served by Rust: the same database and
//! .env as the Node server next to it.
//!
//!   auth_conformance --app <app dir>
//!
//! Its routes behind permissions are the fixture's
//! app/routes/conformance.js.

use std::path::PathBuf;

use axum::response::{IntoResponse, Response};
use tylix::core::{AppConfig, Env};
use tylix::prelude::*;

async fn done() -> Response {
    Json(json!({ "ok": true })).into_response()
}

// In the team named in the path: its grants and the global ones.
async fn team_users(ctx: Ctx, user: AuthUser, Path(team): Path<String>) -> Result<Response, Error> {
    ctx.authorize_in(&user, &team, "users.view").await?;
    Ok(done().await)
}

async fn cover(upload: Upload) -> Response {
    Json(json!({ "files": upload.files().len() })).into_response()
}

fn main() {
    let mut args = std::env::args().skip(1);
    let app_dir = match (args.next().as_deref(), args.next()) {
        (Some("--app"), Some(dir)) => PathBuf::from(dir),
        _ => {
            eprintln!("usage: auth_conformance --app <dir>");
            std::process::exit(2);
        }
    };
    let mut env = Env::load(&app_dir, "production").unwrap_or_else(|err| panic!("reading .env: {err}"));
    // tylix.config and app/permissions, as `tylix build` resolves them.
    if let Some(config) = AppConfig::load(&app_dir) {
        env = env.with_config(config.unwrap_or_else(|err| panic!("{err}")));
    }
    tylix::App::with_env(env, &app_dir)
        .app_dir(&app_dir)
        .auth()
        .routes(|r| {
            r.post("/api/conformance/posts", done).permission("posts.create");
            r.delete("/api/conformance/posts/:id", done).permission("posts.delete");
            r.get("/api/conformance/users", done).permission("users.view");
            // Read only once the guard let the request in.
            r.post("/api/conformance/covers", cover)
                .permission("posts.create")
                .upload(UploadRules::new().types(["image/*"]));
            r.get("/api/conformance/teams/:team/users", team_users).auth();
        })
        .run();
}
