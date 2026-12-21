use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::pack::{PACKAGE_MOUNTS, Pack};
use crate::uri::decode_uri_component;

/// A static file to send.
#[derive(Debug, Clone)]
pub struct Asset {
    pub bytes: Vec<u8>,
    pub content_type: &'static str,
    /// A hosted frontend's build file (`dist/client`).
    pub client: bool,
    /// A Vite-fingerprinted file under `/assets/`: never changes, so it may
    /// be cached for good.
    pub immutable: bool,
}

/// Where a static file's bytes are.
#[derive(Debug, Clone)]
pub enum AssetSource {
    /// A file on disk, to read (or stream) when it is sent. `modified` and
    /// `size` tell whether a copy kept from before is still current.
    File {
        path: PathBuf,
        size: u64,
        modified: Option<std::time::SystemTime>,
    },
    /// A file from a pack, already in memory.
    Bytes(Vec<u8>),
}

/// A static file found for a URL, not yet read.
#[derive(Debug, Clone)]
pub struct LocatedAsset {
    pub source: AssetSource,
    pub content_type: &'static str,
    /// A hosted frontend's build file (`dist/client`).
    pub client: bool,
    /// A Vite-fingerprinted file under `/assets/`.
    pub immutable: bool,
}

/// The content type for a file name, by extension (MIME_TYPES in
/// packages/cli/src/utils/mime.js): `application/octet-stream` otherwise.
pub fn content_type_for(name: &str) -> &'static str {
    let base = name.rsplit('/').next().unwrap_or(name);
    // path.extname: from the last dot, unless the name starts with it.
    let ext = match base.rfind('.') {
        Some(0) | None => "",
        Some(at) => &base[at..],
    };
    match ext {
        ".css" => "text/css",
        ".js" | ".mjs" => "application/javascript",
        ".json" | ".map" => "application/json",
        ".webmanifest" => "application/manifest+json",
        ".html" => "text/html; charset=utf-8",
        ".txt" => "text/plain",
        ".xml" => "application/xml",
        ".pdf" => "application/pdf",
        ".png" => "image/png",
        ".jpg" | ".jpeg" => "image/jpeg",
        ".webp" => "image/webp",
        ".gif" => "image/gif",
        ".svg" => "image/svg+xml",
        ".ico" => "image/x-icon",
        ".mp4" => "video/mp4",
        ".webm" => "video/webm",
        ".woff" => "font/woff",
        ".woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}

enum Root {
    Dir(PathBuf),
    Pack(Arc<Pack>, String),
}

struct Mount {
    prefix: String,
    root: Root,
    /// A package folder: a URL under it that resolves is answered from it
    /// alone. `public/` is the last resort for everything else.
    package: bool,
}

/// The app's static files: the package folders under `/_tylix/` and
/// `public/`, served the way `tylix start` serves them.
#[derive(Default)]
pub struct Assets {
    mounts: Vec<Mount>,
}

impl std::fmt::Debug for Assets {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Assets")
            .field("mounts", &self.mounts.iter().map(|m| &m.prefix).collect::<Vec<_>>())
            .finish()
    }
}

// The decoded URL path as a relative file path inside a folder, the way
// path.join(root, decoded) + startsWith(root + sep) decides it. `None`
// for a path that leaves the folder, names a folder (trailing slash), or
// can't be a file name.
fn relative_file(decoded: &str) -> Option<String> {
    if decoded.contains('\0') || decoded.ends_with('/') {
        return None;
    }
    let mut parts: Vec<&str> = Vec::new();
    for segment in decoded.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            s => parts.push(s),
        }
    }
    if parts.is_empty() { None } else { Some(parts.join("/")) }
}

impl Assets {
    /// No static files.
    pub fn none() -> Self {
        Self::default()
    }

    /// From an app folder on disk: `node_modules/@tylix/<pkg>/src` for the
    /// packages that are installed, then `public/`.
    pub fn from_app_dir(app_dir: impl AsRef<Path>) -> Self {
        let app_dir = app_dir.as_ref();
        let mut mounts = Vec::new();
        for (prefix, package, folder) in PACKAGE_MOUNTS {
            // realpath, so a workspace symlink resolves to the real folder.
            if let Ok(dir) = fs::canonicalize(app_dir.join("node_modules").join("@tylix").join(package)) {
                mounts.push(Mount {
                    prefix: prefix.to_string(),
                    root: Root::Dir(dir.join(folder)),
                    package: true,
                });
            }
        }
        mounts.push(Mount {
            prefix: "/".into(),
            root: Root::Dir(app_dir.join("public")),
            package: false,
        });
        // What `tylix build` generates (sitemap.xml, robots.txt), after the
        // app's own files.
        mounts.push(Mount {
            prefix: "/".into(),
            root: Root::Dir(app_dir.join(".tylix").join("public")),
            package: false,
        });
        // A hosted frontend's build, after public/ (as the Node server
        // serves them), when `tylix build` prepared it for Rust.
        if app_dir.join(".tylix").join("frontend").join("manifest.json").is_file() {
            mounts.push(Mount {
                prefix: "/".into(),
                root: Root::Dir(app_dir.join("dist").join("client")),
                package: false,
            });
        }
        Self { mounts }
    }

    /// From a pack, then `public_dir` on disk for files the app writes at
    /// runtime (`public/uploads/...`) or that were added after the build.
    pub fn from_pack(pack: Arc<Pack>, public_dir: Option<PathBuf>) -> Self {
        let mut mounts: Vec<Mount> = pack
            .mounts()
            .iter()
            .map(|m| Mount {
                prefix: m.prefix.clone(),
                package: m.prefix != "/",
                root: Root::Pack(pack.clone(), m.root.clone()),
            })
            .collect();
        if let Some(dir) = public_dir {
            mounts.push(Mount {
                prefix: "/".into(),
                root: Root::Dir(dir),
                package: false,
            });
        }
        Self { mounts }
    }

    /// The file for a request path (no query string), if there is one,
    /// read into memory.
    pub fn get(&self, url_path: &str) -> Option<Asset> {
        let located = self.locate(url_path)?;
        let bytes = match located.source {
            AssetSource::Bytes(bytes) => bytes,
            AssetSource::File { path, .. } => fs::read(path).ok()?,
        };
        Some(Asset {
            bytes,
            content_type: located.content_type,
            client: located.client,
            immutable: located.immutable,
        })
    }

    /// The file for a request path (no query string), if there is one: a
    /// file on disk is found, not read.
    pub fn locate(&self, url_path: &str) -> Option<LocatedAsset> {
        for mount in &self.mounts {
            let Some(rest) = url_path.strip_prefix(mount.prefix.as_str()) else {
                continue;
            };
            let relative = if mount.package {
                // A package URL with a bad escape, or one that leaves the
                // folder, falls through to public/ (as in Node).
                match decode_uri_component(rest).ok().and_then(|d| relative_file(&d)) {
                    Some(r) => r,
                    None => continue,
                }
            } else {
                decode_uri_component(url_path).ok().and_then(|d| relative_file(&d))?
            };
            let client = match &mount.root {
                Root::Dir(dir) => dir.ends_with("dist/client"),
                Root::Pack(_, root) => root == "client/",
            };
            // index.html is the frontend's document, never a plain file.
            if client && (relative == "index.html") {
                continue;
            }
            let found = match &mount.root {
                Root::Dir(dir) => {
                    let file = dir.join(&relative);
                    match fs::metadata(&file) {
                        Ok(meta) if meta.is_file() => Some(AssetSource::File {
                            path: file,
                            size: meta.len(),
                            modified: meta.modified().ok(),
                        }),
                        _ => None,
                    }
                }
                Root::Pack(pack, root) => pack
                    .read(&format!("{root}{relative}"))
                    .ok()
                    .flatten()
                    .map(AssetSource::Bytes),
            };
            match found {
                Some(source) => {
                    return Some(LocatedAsset {
                        source,
                        content_type: content_type_for(&relative),
                        client,
                        immutable: client && url_path.starts_with("/assets/"),
                    });
                }
                // A package folder answers for its own URLs; public/ from a
                // pack falls back to public/ on disk.
                None if mount.package => return None,
                None => continue,
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relative_paths_stay_inside() {
        assert_eq!(relative_file("/a/b.txt").as_deref(), Some("a/b.txt"));
        assert_eq!(relative_file("/a/../b.txt").as_deref(), Some("b.txt"));
        assert_eq!(relative_file("//a.txt").as_deref(), Some("a.txt"));
        assert_eq!(relative_file("/../etc/passwd"), None);
        assert_eq!(relative_file("/a/"), None);
        assert_eq!(relative_file("/"), None);
        assert_eq!(relative_file("/a\0b"), None);
    }

    #[test]
    fn content_types_follow_node() {
        assert_eq!(content_type_for("tailwind.css"), "text/css");
        assert_eq!(content_type_for("a/b.WOFF2"), "application/octet-stream");
        assert_eq!(content_type_for(".htaccess"), "application/octet-stream");
        assert_eq!(content_type_for("x.html"), "text/html; charset=utf-8");
    }
}
