//! `.env` files, read exactly as `loadEnv` in `@tylix/shared` reads them
//! (packages/shared/src/config/loadEnv.js), so a Node app and a Rust app in
//! the same folder see the same settings.
//!
//! Files are read in this order, and the first one that sets a key wins:
//!
//! ```text
//! .env.<mode>.local   machine-specific overrides for one environment
//! .env.local          machine-specific overrides (not loaded in tests)
//! .env.<mode>         settings for one environment (production, test, ...)
//! .env                shared defaults
//! ```
//!
//! `<mode>` is `APP_ENV`, else `NODE_ENV`, else `APP_ENV` from `.env`,
//! else the default mode. A variable set in the shell always wins.
//!
//! Unlike Node, nothing is written into the process environment (that is
//! `unsafe` in Rust 2024): read values through [`Env::get`].

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::Path;

/// How a value was written, which decides whether `${VAR}` expands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// Unquoted or double-quoted: `${VAR}` expands.
    Expand,
    /// Single-quoted: exactly as written.
    Literal,
    /// An unterminated quote: kept as written, not expanded.
    Plain,
}

/// The settings an app runs with: the shell's environment over its
/// `.env` files.
#[derive(Debug, Clone)]
pub struct Env {
    vars: HashMap<String, String>,
    sources: HashMap<String, String>,
    shell: Shell,
    mode: String,
    defaults: HashMap<String, String>,
    config: std::sync::Arc<crate::AppConfig>,
}

#[derive(Debug, Clone)]
enum Shell {
    Process,
    Fixed(HashMap<String, String>),
}

impl Shell {
    fn get(&self, key: &str) -> Option<String> {
        match self {
            Shell::Process => std::env::var_os(key).map(|v| v.to_string_lossy().into_owned()),
            Shell::Fixed(map) => map.get(key).cloned(),
        }
    }
}

/// The `.env` files for a mode, highest precedence first.
pub fn env_files(mode: &str) -> Vec<String> {
    let mut files = vec![format!(".env.{mode}.local")];
    if mode != "test" {
        files.push(".env.local".to_string());
    }
    files.push(format!(".env.{mode}"));
    files.push(".env".to_string());
    files
}

fn is_key(key: &str) -> bool {
    let mut chars = key.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn find_close(body: &[char], quote: char) -> Option<usize> {
    let mut i = 0;
    while i < body.len() {
        if quote == '"' && body[i] == '\\' {
            i += 2;
            continue;
        }
        if body[i] == quote {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// Parses `.env` text into `(key, value, kind)` entries, in file order.
pub fn parse_env(text: &str) -> Vec<(String, String, Kind)> {
    let text = text.strip_prefix('\u{FEFF}').unwrap_or(text);
    let lines: Vec<&str> = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    let mut entries = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let trimmed = lines[i].trim();
        i += 1;
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some(eq) = trimmed.find('=') else { continue };
        let mut key = trimmed[..eq].trim();
        if let Some(rest) = key.strip_prefix("export")
            && rest.starts_with(char::is_whitespace)
        {
            key = rest.trim_start();
        }
        if !is_key(key) {
            continue;
        }
        let rest = trimmed[eq + 1..].trim();
        let quote = rest.chars().next();
        if let Some(quote @ ('\'' | '"')) = quote {
            // Find the closing quote, continuing onto following lines.
            let mut body: Vec<char> = rest.chars().skip(1).collect();
            let mut close = find_close(&body, quote);
            while close.is_none() && i < lines.len() {
                body.push('\n');
                body.extend(lines[i].chars());
                i += 1;
                close = find_close(&body, quote);
            }
            let Some(close) = close else {
                entries.push((key.to_string(), rest.to_string(), Kind::Plain));
                continue;
            };
            let inner: String = body[..close].iter().collect();
            if quote == '\'' {
                entries.push((key.to_string(), inner, Kind::Literal));
            } else {
                entries.push((key.to_string(), unescape_double(&inner), Kind::Expand));
            }
            continue;
        }
        // Unquoted: a # after whitespace starts a comment.
        let mut value = rest;
        let chars: Vec<(usize, char)> = rest.char_indices().collect();
        for w in chars.windows(2) {
            if w[0].1.is_whitespace() && w[1].1 == '#' {
                value = rest[..w[0].0].trim_end();
                break;
            }
        }
        entries.push((key.to_string(), value.to_string(), Kind::Expand));
    }
    entries
}

// \n \r \t \" \\ in double quotes. \$ stays until expansion.
fn unescape_double(inner: &str) -> String {
    let mut out = String::with_capacity(inner.len());
    let mut chars = inner.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\\' {
            let replaced = match chars.peek() {
                Some('n') => Some('\n'),
                Some('r') => Some('\r'),
                Some('t') => Some('\t'),
                Some('"') => Some('"'),
                Some('\\') => Some('\\'),
                _ => None,
            };
            if let Some(r) = replaced {
                chars.next();
                out.push(r);
                continue;
            }
        }
        out.push(c);
    }
    out
}

// A `${NAME}` or `${NAME:-default}` reference starting at `s[at]` (the
// `$`): (name, default, byte length).
fn reference_at(s: &str, at: usize) -> Option<(&str, Option<&str>, usize)> {
    let rest = s[at..].strip_prefix("${")?;
    let name_len = rest
        .char_indices()
        .find(|&(i, c)| !(c.is_ascii_alphabetic() || c == '_' || (i > 0 && c.is_ascii_digit())))
        .map_or(rest.len(), |(i, _)| i);
    if name_len == 0 {
        return None;
    }
    let name = &rest[..name_len];
    let after = &rest[name_len..];
    if let Some(stripped) = after.strip_prefix('}') {
        let _ = stripped;
        return Some((name, None, 2 + name_len + 1));
    }
    let fallback_part = after.strip_prefix(":-")?;
    let close = fallback_part.find('}')?;
    Some((name, Some(&fallback_part[..close]), 2 + name_len + 2 + close + 1))
}

fn expand(value: &str, lookup: &mut dyn FnMut(&str) -> Option<String>) -> String {
    let mut out = String::with_capacity(value.len());
    let mut i = 0;
    while i < value.len() {
        let c = value[i..].chars().next().unwrap_or_default();
        if c == '\\'
            && let Some((_, _, len)) = reference_at(value, i + 1)
        {
            out.push_str(&value[i + 1..i + 1 + len]); // escaped: kept as text
            i += 1 + len;
            continue;
        }
        if c == '$'
            && let Some((name, fallback, len)) = reference_at(value, i)
        {
            match lookup(name) {
                Some(found) if !found.is_empty() => out.push_str(&found),
                _ => out.push_str(fallback.unwrap_or("")),
            }
            i += len;
            continue;
        }
        out.push(c);
        i += c.len_utf8();
    }
    out.replace("\\$", "$")
}

struct Entry {
    value: String,
    kind: Kind,
    file: String,
}

impl Env {
    /// Reads the `.env` files in `base_dir`. `default_mode` is the mode when
    /// neither the shell nor `.env` sets `APP_ENV` / `NODE_ENV` (Node uses
    /// `"development"`; a release binary passes `"production"`).
    pub fn load(base_dir: &Path, default_mode: &str) -> io::Result<Self> {
        Self::load_with(base_dir, default_mode, Shell::Process)
    }

    /// [`Env::load`] with a fixed shell environment instead of the
    /// process's (for tests and tools).
    pub fn load_with_shell(base_dir: &Path, default_mode: &str, shell: HashMap<String, String>) -> io::Result<Self> {
        Self::load_with(base_dir, default_mode, Shell::Fixed(shell))
    }

    /// Only these values, no files and no process environment.
    pub fn from_map(vars: HashMap<String, String>) -> Self {
        Self {
            vars,
            sources: HashMap::new(),
            shell: Shell::Fixed(HashMap::new()),
            mode: "development".into(),
            defaults: HashMap::new(),
            config: Default::default(),
        }
    }

    fn load_with(base_dir: &Path, default_mode: &str, shell: Shell) -> io::Result<Self> {
        let read = |name: &str| match fs::read_to_string(base_dir.join(name)) {
            Ok(text) => Ok(Some(text)),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(err),
        };
        let base_entries = read(".env")?.map(|t| parse_env(&t)).unwrap_or_default();
        let non_empty = |v: Option<String>| v.filter(|v| !v.is_empty());
        let mode = non_empty(shell.get("APP_ENV"))
            .or_else(|| non_empty(shell.get("NODE_ENV")))
            .or_else(|| {
                non_empty(
                    base_entries
                        .iter()
                        .rev()
                        .find(|(k, _, _)| k == "APP_ENV")
                        .map(|(_, v, _)| v.clone()),
                )
            })
            .unwrap_or_else(|| default_mode.to_string());

        let mut chosen: HashMap<String, Entry> = HashMap::new();
        let mut order: Vec<String> = Vec::new();
        for file in env_files(&mode) {
            let entries = if file == ".env" {
                base_entries.clone()
            } else {
                match read(&file)? {
                    Some(text) => parse_env(&text),
                    None => continue,
                }
            };
            // The last one in a file wins; the first file that has a key wins.
            let mut seen: Vec<(String, String, Kind)> = Vec::new();
            for (key, value, kind) in entries {
                if let Some(slot) = seen.iter_mut().find(|(k, _, _)| *k == key) {
                    *slot = (key, value, kind);
                } else {
                    seen.push((key, value, kind));
                }
            }
            for (key, value, kind) in seen {
                if let std::collections::hash_map::Entry::Vacant(slot) = chosen.entry(key) {
                    order.push(slot.key().clone());
                    slot.insert(Entry {
                        value,
                        kind,
                        file: file.clone(),
                    });
                }
            }
        }

        let mut resolved: HashMap<String, String> = HashMap::new();
        let mut resolving: Vec<String> = Vec::new();
        fn lookup(
            name: &str,
            shell: &Shell,
            chosen: &HashMap<String, Entry>,
            resolved: &mut HashMap<String, String>,
            resolving: &mut Vec<String>,
        ) -> Option<String> {
            if let Some(v) = shell.get(name) {
                return Some(v);
            }
            if let Some(v) = resolved.get(name) {
                return Some(v.clone());
            }
            let entry = chosen.get(name)?;
            if resolving.iter().any(|r| r == name) {
                return None; // a cycle
            }
            resolving.push(name.to_string());
            let value = if entry.kind == Kind::Expand {
                expand(&entry.value, &mut |n| lookup(n, shell, chosen, resolved, resolving))
            } else {
                entry.value.clone()
            };
            resolving.pop();
            resolved.insert(name.to_string(), value.clone());
            Some(value)
        }

        let mut vars = HashMap::new();
        let mut sources = HashMap::new();
        for key in order {
            if shell.get(&key).is_some() {
                continue; // the shell wins
            }
            let value = lookup(&key, &shell, &chosen, &mut resolved, &mut resolving).unwrap_or_default();
            sources.insert(key.clone(), chosen[&key].file.clone());
            vars.insert(key, value);
        }
        Ok(Self {
            vars,
            sources,
            shell,
            mode,
            defaults: HashMap::new(),
            config: Default::default(),
        })
    }

    /// A setting: the shell's value, else the `.env` files', else the
    /// default given with [`Env::with_default`] (also used when the
    /// setting is empty).
    pub fn get(&self, key: &str) -> Option<String> {
        let value = self.shell.get(key).or_else(|| self.vars.get(key).cloned());
        match (value, self.defaults.get(key)) {
            (Some(v), Some(d)) if v.is_empty() => Some(d.clone()),
            (None, Some(d)) => Some(d.clone()),
            (v, _) => v,
        }
    }

    /// The value `key` has when nothing sets it (or sets it empty).
    pub fn with_default(mut self, key: &str, value: &str) -> Self {
        self.defaults.insert(key.to_string(), value.to_string());
        self
    }

    /// Layers a resolved `tylix.config` under the environment: each of its
    /// settings applies when no `.env` file or shell variable sets it (as
    /// in Node, where the environment beats the config file). Replaces a
    /// config layered before.
    pub fn with_config(mut self, config: crate::AppConfig) -> Self {
        for (key, _) in &self.config.env {
            self.defaults.remove(key);
        }
        for (key, value) in &config.env {
            self.defaults.insert(key.clone(), value.clone());
        }
        self.config = std::sync::Arc::new(config);
        self
    }

    /// A `tylix.config` value no variable sets, by dotted path
    /// (`auth.tokenExpiresInSeconds`).
    pub fn config(&self, path: &str) -> Option<&serde_json::Value> {
        self.config.get(path)
    }

    /// Whether `key`'s value comes from `tylix.config` (not the
    /// environment).
    pub fn from_config_file(&self, key: &str) -> bool {
        self.shell.get(key).is_none() && !self.vars.contains_key(key) && self.config.env.iter().any(|(k, _)| k == key)
    }

    /// A setting that is set and not empty.
    pub fn get_non_empty(&self, key: &str) -> Option<String> {
        self.get(key).filter(|v| !v.is_empty())
    }

    /// `true` only when the setting is exactly `"true"`, as in Node.
    pub fn is_true(&self, key: &str) -> bool {
        self.get(key).as_deref() == Some("true")
    }

    /// Which `.env` file set `key`, or `None` (unset, or set in the shell).
    pub fn source(&self, key: &str) -> Option<&str> {
        if self.shell.get(key).is_some() {
            return None;
        }
        self.sources.get(key).map(String::as_str)
    }

    /// The mode the files were chosen for (`APP_ENV`, `NODE_ENV`, ...).
    pub fn mode(&self) -> &str {
        &self.mode
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(files: &[(&str, &str)]) -> tempdir::Dir {
        let dir = tempdir::Dir::new();
        for (name, text) in files {
            fs::write(dir.path().join(name), text).unwrap();
        }
        dir
    }

    // A minimal temporary folder, removed on drop.
    mod tempdir {
        use std::path::{Path, PathBuf};
        use std::sync::atomic::{AtomicU32, Ordering};
        static NEXT: AtomicU32 = AtomicU32::new(0);
        pub struct Dir(PathBuf);
        impl Dir {
            pub fn new() -> Self {
                let n = NEXT.fetch_add(1, Ordering::SeqCst);
                let path = std::env::temp_dir().join(format!("tylix-env-{}-{n}", std::process::id()));
                std::fs::create_dir_all(&path).unwrap();
                Self(path)
            }
            pub fn path(&self) -> &Path {
                &self.0
            }
        }
        impl Drop for Dir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
    }

    #[test]
    fn parses_comments_quotes_escapes_and_multi_line_values() {
        let text = [
            "\u{FEFF}# a comment",
            "T_PLAIN=hello",
            "export T_COMMENT=value # trailing comment",
            "T_HASH=abc#def",
            "T_SINGLE='literal ${X} \\n'",
            "T_DOUBLE=\"a\\nb \\\"q\\\"\"",
            "T_MULTI=\"line one",
            "line two\"",
            "not a line",
            "1BAD=x",
        ]
        .join("\n");
        let entries: HashMap<String, (String, Kind)> = parse_env(&text)
            .into_iter()
            .map(|(k, v, kind)| (k, (v, kind)))
            .collect();
        assert_eq!(entries["T_PLAIN"].0, "hello");
        assert_eq!(entries["T_COMMENT"].0, "value");
        assert_eq!(entries["T_HASH"].0, "abc#def");
        assert_eq!(entries["T_SINGLE"], ("literal ${X} \\n".to_string(), Kind::Literal));
        assert_eq!(entries["T_DOUBLE"].0, "a\nb \"q\"");
        assert_eq!(entries["T_MULTI"].0, "line one\nline two");
        assert!(!entries.contains_key("1BAD"));
    }

    #[test]
    fn expansion_shell_wins_layered_files_and_sources() {
        let dir = project(&[
            (
                ".env",
                &[
                    "T_PLAIN=base",
                    "T_REF=${T_PLAIN}/api",
                    "T_DEFAULT=${T_MISSING:-fallback}",
                    "T_SHELL=from file",
                    "T_LOCAL=base",
                    "T_MODE=base",
                    "T_CYCLE_A=${T_CYCLE_B}",
                    "T_CYCLE_B=${T_CYCLE_A}",
                    "T_ESC=\"cost \\${T_PLAIN}\"",
                    "APP_ENV=staging",
                ]
                .join("\n"),
            ),
            (".env.local", "T_LOCAL=local\nT_MODE=local"),
            (".env.staging", "T_MODE=staging\nT_PLAIN=staged"),
        ]);
        let shell = HashMap::from([("T_SHELL".to_string(), "from shell".to_string())]);
        let env = Env::load_with_shell(dir.path(), "development", shell).unwrap();
        assert_eq!(env.mode(), "staging");
        assert_eq!(env.get("T_PLAIN").unwrap(), "staged", ".env.<mode> beats .env");
        assert_eq!(
            env.get("T_REF").unwrap(),
            "staged/api",
            "expansion uses the winning value"
        );
        assert_eq!(env.get("T_DEFAULT").unwrap(), "fallback");
        assert_eq!(env.get("T_SHELL").unwrap(), "from shell");
        assert_eq!(env.get("T_LOCAL").unwrap(), "local");
        assert_eq!(env.get("T_MODE").unwrap(), "local", ".env.local beats .env.<mode>");
        assert_eq!(
            env.get("T_CYCLE_A").unwrap(),
            "",
            "a cycle expands to empty instead of hanging"
        );
        assert_eq!(env.get("T_ESC").unwrap(), "cost ${T_PLAIN}");
        assert_eq!(env.source("T_MODE"), Some(".env.local"));
        assert_eq!(env.source("T_PLAIN"), Some(".env.staging"));
        assert_eq!(env.source("T_SHELL"), None);
    }

    #[test]
    fn no_env_file_is_fine_and_local_is_skipped_in_tests() {
        let empty = project(&[]);
        let env = Env::load_with_shell(empty.path(), "production", HashMap::new()).unwrap();
        assert_eq!(env.mode(), "production");
        assert_eq!(env.get("T_LOCAL"), None);

        let dir = project(&[(".env", "T_LOCAL=base"), (".env.local", "T_LOCAL=local")]);
        let shell = HashMap::from([("APP_ENV".to_string(), "test".to_string())]);
        let env = Env::load_with_shell(dir.path(), "development", shell).unwrap();
        assert_eq!(env.get("T_LOCAL").unwrap(), "base");
    }

    #[test]
    fn unterminated_quotes_and_odd_references() {
        let entries = parse_env("A=\"never closed\nB=x");
        assert_eq!(
            entries,
            vec![("A".to_string(), "\"never closed".to_string(), Kind::Plain)]
        );
        let env = Env::from_map(HashMap::new());
        let _ = env;
        let mut none = |_: &str| None;
        assert_eq!(expand("${A:-}x${B:x}$ ${}", &mut none), "x${B:x}$ ${}");
        assert_eq!(expand("a\\$b", &mut none), "a$b");
    }
}
