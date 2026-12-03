//! `tylix.config` for the Rust backend.
//!
//! The config file is JavaScript (or TypeScript), so the binary can't read
//! it. `tylix dev` and `tylix build` resolve it and write
//! `.tylix/config.json`, which a release build embeds in its pack:
//!
//! ```json
//! {
//!   "version": 1,
//!   "env": { "APP_NAME": "Shop", "PORT": "8080", "CSP_MODE": "enforce" },
//!   "config": { "auth": { "tokenExpiresInSeconds": 600 }, "permissions": { "superAdmin": "super-admin" } }
//! }
//! ```
//!
//! `env` holds the settings the config file sets, under the environment
//! variable that overrides each one, so [`Env::with_config`](crate::Env::with_config)
//! layers them exactly as Node does: the environment (`.env` files and the
//! shell) wins, then the config file, then the default. `config` holds
//! values no variable sets. Secrets (`AUTH_SECRET`, passwords, API keys)
//! are never written: they come from the environment only.

use std::path::Path;

use serde_json::{Map, Value};

/// The file `tylix dev` and `tylix build` write.
pub const CONFIG_FILE: &str = ".tylix/config.json";

/// A resolved `tylix.config`.
#[derive(Debug, Clone, Default)]
pub struct AppConfig {
    /// Settings by environment variable name.
    pub env: Vec<(String, String)>,
    /// Values without a variable (`auth.tokenExpiresInSeconds`, ...).
    pub tree: Value,
}

impl AppConfig {
    /// Parses `.tylix/config.json`.
    pub fn parse(bytes: &[u8]) -> Result<Self, String> {
        let value: Value = serde_json::from_slice(bytes).map_err(|e| format!("{CONFIG_FILE}: {e}"))?;
        let version = value.get("version").and_then(Value::as_u64);
        if version != Some(1) {
            return Err(format!(
                "{CONFIG_FILE} is format version {version:?}; this binary reads 1. Run `tylix build` again."
            ));
        }
        let env = value
            .get("env")
            .and_then(Value::as_object)
            .map(|map| {
                map.iter()
                    .filter_map(|(k, v)| match v {
                        Value::String(s) => Some((k.clone(), s.clone())),
                        Value::Number(n) => Some((k.clone(), n.to_string())),
                        Value::Bool(b) => Some((k.clone(), b.to_string())),
                        _ => None,
                    })
                    .collect()
            })
            .unwrap_or_default();
        let tree = value.get("config").cloned().unwrap_or(Value::Object(Map::new()));
        Ok(Self { env, tree })
    }

    /// `<app_dir>/.tylix/config.json`, when `tylix dev` or `tylix build`
    /// wrote one.
    pub fn load(app_dir: &Path) -> Option<Result<Self, String>> {
        match std::fs::read(app_dir.join(CONFIG_FILE)) {
            Ok(bytes) => Some(Self::parse(&bytes)),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
            Err(err) => Some(Err(format!("{CONFIG_FILE}: {err}"))),
        }
    }

    /// A value by dotted path: `get("auth.tokenExpiresInSeconds")`.
    pub fn get(&self, path: &str) -> Option<&Value> {
        let mut current = &self.tree;
        for part in path.split('.') {
            current = current.get(part)?;
        }
        (!current.is_null()).then_some(current)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_reads_paths() {
        let config = AppConfig::parse(
            br#"{"version":1,"env":{"PORT":"8080","APP_DEBUG":true,"X":[1]},"config":{"auth":{"tokenExpiresInSeconds":600}}}"#,
        )
        .unwrap();
        assert!(config.env.contains(&("PORT".into(), "8080".into())));
        assert!(config.env.contains(&("APP_DEBUG".into(), "true".into())));
        assert_eq!(config.env.len(), 2);
        assert_eq!(config.get("auth.tokenExpiresInSeconds"), Some(&Value::from(600)));
        assert_eq!(config.get("auth.missing"), None);
        assert!(AppConfig::parse(br#"{"version":2}"#).is_err());
    }
}
