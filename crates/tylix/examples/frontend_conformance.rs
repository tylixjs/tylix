//! The hosted-frontend conformance fixture (contract/frontend) served by
//! Rust: the create-tylix starter's API (auth and the posts routes, the
//! starter's own file) next to the Node server running the same app, so
//! server-rendered pages load the same data on both.
//!
//!   frontend_conformance --app <app dir>

use std::path::PathBuf;

use tylix::core::{AppConfig, Env};

// The Rust starter's posts routes, as create-tylix writes them.
#[path = "../../../packages/create-tylix/src/templates/rust/src/routes/posts.rs"]
mod posts;

fn main() {
    let mut args = std::env::args().skip(1);
    let app_dir = match (args.next().as_deref(), args.next()) {
        (Some("--app"), Some(dir)) => PathBuf::from(dir),
        _ => {
            eprintln!("usage: frontend_conformance --app <dir>");
            std::process::exit(2);
        }
    };
    let mut env = Env::load(&app_dir, "production").unwrap_or_else(|err| panic!("reading .env: {err}"));
    if let Some(config) = AppConfig::load(&app_dir) {
        env = env.with_config(config.unwrap_or_else(|err| panic!("{err}")));
    }
    tylix::App::with_env(env, &app_dir)
        .app_dir(&app_dir)
        .auth()
        .routes(posts::routes)
        .run();
}
