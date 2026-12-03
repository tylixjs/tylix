//! The auth conformance fixture (contract/auth/fixture, after `tylix
//! make:auth` and `tylix migrate`) served by Rust: the same database and
//! .env as the Node server next to it.
//!
//!   auth_conformance --app <app dir>

use std::path::PathBuf;

use tylix::core::{AppConfig, Env};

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
    tylix::App::with_env(env, &app_dir).app_dir(&app_dir).auth().run();
}
