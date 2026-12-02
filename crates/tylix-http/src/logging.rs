use tracing_subscriber::EnvFilter;
use tylix_core::Env;

/// Logs to the console as the Node server does: `LOG_LEVEL` (debug, info,
/// warn, error or silent; default info) and `LOG_FORMAT` (json or pretty;
/// default json in production). Does nothing if logging is already set up.
pub fn init(env: &Env, production: bool) {
    let level = match env.get_non_empty("LOG_LEVEL").as_deref() {
        Some("debug") => "debug",
        Some("warn" | "warning") => "warn",
        Some("error") => "error",
        Some("silent") => "off",
        _ => "info",
    };
    let filter = EnvFilter::try_from_env("RUST_LOG").unwrap_or_else(|_| EnvFilter::new(level));
    let json = match env.get_non_empty("LOG_FORMAT").as_deref() {
        Some("json") => true,
        Some("pretty") => false,
        _ => production,
    };
    let builder = tracing_subscriber::fmt().with_env_filter(filter).with_target(false);
    let _ = if json {
        builder.json().try_init()
    } else {
        builder.try_init()
    };
}
