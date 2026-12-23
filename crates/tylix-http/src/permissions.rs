//! What a render worker may touch. Node's permission model starts it
//! without writes, child processes, worker threads and native addons, and
//! with reads limited to the page code and the packages it runs: a hole in
//! a page or in one of its packages can't read `.env`, `storage/` or the
//! database (contract/frontend/render.md, "Permissions").
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

/// `TYLIX_RENDER_PERMISSIONS` and `TYLIX_RENDER_ALLOW_READ`.
#[derive(Debug, Clone, Default)]
pub struct RenderPermissions {
    /// `TYLIX_RENDER_PERMISSIONS=off`: start the workers without limits.
    pub off: bool,
    /// More files and folders to read, relative to the app folder.
    pub allow_read: Vec<String>,
}

impl RenderPermissions {
    pub(crate) fn from_env(get: impl Fn(&str) -> Option<String>) -> Self {
        let off = get("TYLIX_RENDER_PERMISSIONS")
            .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "off" | "false" | "0"));
        let allow_read = get("TYLIX_RENDER_ALLOW_READ")
            .unwrap_or_default()
            .split(',')
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_owned)
            .collect();
        Self { off, allow_read }
    }

    /// Node's arguments before the script. `entry` is the page code's file
    /// (`None` for .tyx pages: their worker reads nothing from the app).
    pub(crate) fn args(&self, node: &str, app: &Path, script: &Path, entry: Option<&Path>) -> Vec<String> {
        if self.off {
            return Vec::new();
        }
        let version = node_version(node);
        if version < (22, 13) {
            return Vec::new();
        }
        let mut args = vec!["--permission".to_owned()];
        // Node 25 limits the network too; Node 22 doesn't know the flag.
        if version.0 >= 25 {
            args.push("--allow-net".into());
        }
        let mut paths = Readable::find(&real(app), script, entry);
        for extra in &self.allow_read {
            if extra == "*" {
                paths.push(PathBuf::from("*"));
                continue;
            }
            let path = app.join(extra);
            paths.push(real(&path));
            paths.push(path);
        }
        args.extend(paths.iter().map(|p| format!("--allow-fs-read={}", p.display())));
        args
    }
}

/// `path` with its links resolved, or as it is when it doesn't exist.
pub(crate) fn real(path: &Path) -> PathBuf {
    let path = std::fs::canonicalize(path)
        .or_else(|_| std::path::absolute(path))
        .unwrap_or_else(|_| path.to_path_buf());
    // Windows: Node doesn't take a drive's verbatim form (\\?\C:\...).
    match path.to_str().and_then(|p| p.strip_prefix(r"\\?\")) {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => PathBuf::from(rest),
        _ => path,
    }
}

// `node --version` as (major, minor), asked once per command. (0, 0) when
// it can't be started (starting the worker reports that) or isn't Node.
fn node_version(node: &str) -> (u32, u32) {
    static KNOWN: OnceLock<Mutex<HashMap<String, (u32, u32)>>> = OnceLock::new();
    let mut known = KNOWN
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(version) = known.get(node) {
        return *version;
    }
    let Ok(out) = std::process::Command::new(node).arg("--version").output() else {
        return (0, 0);
    };
    let version = parse_version(&String::from_utf8_lossy(&out.stdout));
    known.insert(node.to_owned(), version);
    version
}

fn parse_version(text: &str) -> (u32, u32) {
    let Some(text) = text.trim().strip_prefix('v') else {
        return (0, 0);
    };
    let mut parts = text.split('.').map(|p| p.parse().unwrap_or(0));
    (parts.next().unwrap_or(0), parts.next().unwrap_or(0))
}

// The files and folders a worker reads: the page code's folder, the package
// the worker script is in, every node_modules Node looks in from those, and
// the real folders of linked packages (npm workspaces, `npm link`, pnpm's
// global store) the app or the worker depends on. A link to a package that
// isn't a dependency (another app of the workspace) isn't followed.
#[derive(Default)]
struct Readable {
    app: PathBuf,
    paths: Vec<PathBuf>,
    seen: HashSet<PathBuf>,
    queue: Vec<(PathBuf, Vec<String>)>,
}

impl Readable {
    fn find(app: &Path, script: &Path, entry: Option<&Path>) -> Vec<PathBuf> {
        let mut found = Self {
            app: app.to_path_buf(),
            ..Self::default()
        };
        if let Some(folder) = entry.and_then(Path::parent) {
            found.add(folder);
            found.modules(folder);
            if let Some((package, json)) = package_of(folder) {
                let names = dependencies(&json, true);
                found.queue.push((package, names));
            }
        }
        let folder = script.parent().unwrap_or(script);
        match package_of(folder) {
            Some((package, json)) if !found.app.starts_with(&package) => found.package(&package, &json),
            // Not the whole app when the script is its own, but its packages.
            own => {
                found.add(if found.app.clone().starts_with(folder) {
                    script
                } else {
                    folder
                });
                found.modules(folder);
                if let Some((package, json)) = own {
                    let names = dependencies(&json, true);
                    found.queue.push((package, names));
                }
            }
        }
        while let Some((from, names)) = found.queue.pop() {
            for name in names {
                found.dependency(&from, &name);
            }
        }
        found.paths
    }

    fn add(&mut self, path: &Path) {
        if self.seen.insert(path.to_path_buf()) {
            self.paths.push(path.to_path_buf());
        }
    }

    // The node_modules folders Node looks in from `folder`. One that is a
    // link itself (shared between releases) counts under both names.
    fn modules(&mut self, folder: &Path) {
        for dir in folder.ancestors() {
            let modules = dir.join("node_modules");
            if modules.is_dir() {
                self.add(&modules);
                self.add(&real(&modules));
            }
        }
    }

    fn package(&mut self, package: &Path, json: &serde_json::Value) {
        self.add(package);
        self.modules(package);
        self.queue.push((package.to_path_buf(), dependencies(json, false)));
    }

    fn dependency(&mut self, from: &Path, name: &str) {
        let Some(link) = from
            .ancestors()
            .map(|dir| dir.join("node_modules").join(name))
            .find(|dir| dir.is_dir())
        else {
            return;
        };
        let package = real(&link);
        // Inside a folder that is readable already, or around the app.
        if self.paths.iter().any(|p| package.starts_with(p)) || self.app.starts_with(&package) {
            return;
        }
        let json = package_json(&package).unwrap_or_default();
        self.package(&package, &json);
    }
}

fn package_json(folder: &Path) -> Option<serde_json::Value> {
    serde_json::from_slice(&std::fs::read(folder.join("package.json")).ok()?).ok()
}

// The nearest folder up with a package.json that names a package (one
// without a name only sets the module type of a folder).
fn package_of(folder: &Path) -> Option<(PathBuf, serde_json::Value)> {
    folder.ancestors().find_map(|dir| {
        let json = package_json(dir)?;
        json.get("name")?.as_str()?;
        Some((dir.to_path_buf(), json))
    })
}

fn dependencies(json: &serde_json::Value, dev: bool) -> Vec<String> {
    let mut fields = vec!["dependencies", "optionalDependencies", "peerDependencies"];
    // A bundler leaves an app's devDependencies as imports too.
    if dev {
        fields.push("devDependencies");
    }
    fields
        .iter()
        .filter_map(|field| json.get(field)?.as_object())
        .flat_map(|deps| deps.keys().cloned())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions() {
        assert_eq!(parse_version("v22.23.4\n"), (22, 23));
        assert_eq!(parse_version("1.3.2\n"), (0, 0));
        assert_eq!(parse_version(""), (0, 0));
        assert_eq!(node_version("/no/such/node"), (0, 0));
    }

    #[test]
    fn settings() {
        let get = |off: &'static str, read: &'static str| {
            RenderPermissions::from_env(move |k| match k {
                "TYLIX_RENDER_PERMISSIONS" => Some(off.to_owned()),
                _ => Some(read.to_owned()),
            })
        };
        assert!(get("Off", "").off);
        assert!(!get("on", "").off);
        assert_eq!(get("", " content, ,/srv/x").allow_read, ["content", "/srv/x"]);
        assert!(
            get("off", "")
                .args("node", Path::new("/"), Path::new("/x.js"), None)
                .is_empty()
        );
    }

    // What a worker of a workspace app reads: its page code, node_modules,
    // the linked packages it uses, and no other app of the workspace.
    #[cfg(unix)]
    #[test]
    fn readable_folders() {
        use std::os::unix::fs::symlink;
        let root = real(&std::env::temp_dir()).join(format!("tylix-readable-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let package = |dir: &str, json: &str| {
            std::fs::create_dir_all(root.join(dir)).unwrap();
            std::fs::write(root.join(dir).join("package.json"), json).unwrap();
        };
        package("ws", r#"{"name":"ws"}"#);
        package("ws/apps/web", r#"{"name":"web","dependencies":{"ui":"*","left":"*"}}"#);
        package("ws/apps/api", r#"{"name":"api"}"#);
        package("ws/apps/web/dist/server", r#"{"type":"module"}"#);
        package("ws/node_modules/left", r#"{"name":"left"}"#);
        package(
            "ws/ui",
            r#"{"name":"ui","dependencies":{"theme":"*"},"devDependencies":{"api":"*"}}"#,
        );
        package("theme", r#"{"name":"theme","peerDependencies":{"web":"*"}}"#);
        package("cli", r#"{"name":"@tylix/cli"}"#);
        std::fs::create_dir_all(root.join("cli/src")).unwrap();
        std::fs::create_dir_all(root.join("cli/node_modules")).unwrap();
        for (name, target) in [
            ("ui", "ws/ui"),
            ("theme", "theme"),
            ("web", "ws/apps/web"),
            ("api", "ws/apps/api"),
        ] {
            symlink(root.join(target), root.join("ws/node_modules").join(name)).unwrap();
        }
        let app = root.join("ws/apps/web");
        let find = |script: &str, entry: Option<&str>| {
            let entry = entry.map(|e| root.join(e));
            let mut found: Vec<String> = Readable::find(&app, &root.join(script), entry.as_deref())
                .iter()
                .filter_map(|p| Some(p.strip_prefix(&root).ok()?.display().to_string()))
                .collect();
            found.sort();
            found
        };
        assert_eq!(
            find("cli/src/worker.js", Some("ws/apps/web/dist/server/entry-server.js")),
            [
                "cli",
                "cli/node_modules",
                "theme",
                "ws/apps/web/dist/server",
                "ws/node_modules",
                "ws/ui"
            ]
        );
        assert_eq!(find("cli/src/worker.js", None), ["cli", "cli/node_modules"]);
        // A script of the app's own: that file, not the app.
        assert_eq!(
            find("ws/apps/web/worker.js", None),
            ["theme", "ws/apps/web/worker.js", "ws/node_modules", "ws/ui"]
        );
        std::fs::remove_dir_all(&root).unwrap();
    }
}
