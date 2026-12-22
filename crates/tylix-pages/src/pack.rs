//! A pack: the page bundle and the static files in one file, compressed,
//! for a release binary to embed.
//!
//! ```text
//! "TYLIXPK\x01"            8 bytes
//! index length             u64, little endian
//! index                    JSON (below)
//! data                     every file's bytes, back to back
//! ```
//!
//! The index lists each file by name (`pages/<bundle file>`,
//! `public/<path>`, `pkg/<package>/<path>`) with its offset into the data,
//! its stored length, its real size and its codec: `stored`, `zstd`, or
//! `dict` (zstd against the dictionary). The dictionary is the largest
//! page, itself stored as `zstd`. `mounts` says which URL prefix serves
//! which names, in lookup order.
//!
//! An app's `build.rs` writes its pack with [`build_script`] and its
//! `main.rs` embeds it with [`include_pack!`](crate::include_pack).

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use zstd::dict::{DecoderDictionary, EncoderDictionary};

use crate::manifest::{BUNDLE_VERSION, MIN_BUNDLE_VERSION, Manifest, supports_version};

const MAGIC: &[u8; 8] = b"TYLIXPK\x01";
const WINDOW_LOG: u32 = 24;

/// Package folders the browser may import from (PACKAGE_ASSET_ROUTES in
/// packages/cli/src/server/createApp.js): URL prefix, package, folder.
pub const PACKAGE_MOUNTS: &[(&str, &str, &str)] = &[
    ("/_tylix/charts/", "charts", "src"),
    ("/_tylix/pdf/", "pdf", "src"),
    ("/_tylix/excel/", "excel", "src"),
    ("/_tylix/auth/", "auth", "src/client"),
];

// Files that are already compressed: stored as they are.
const STORED_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "avif", "ico", "woff", "woff2", "mp4", "webm", "mp3", "ogg", "zip", "gz",
    "br", "zst", "pdf",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Codec {
    Stored,
    Zstd,
    Dict,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Entry {
    offset: usize,
    length: usize,
    size: usize,
    codec: Codec,
}

/// A URL prefix and the pack names under it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Mount {
    pub prefix: String,
    pub root: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Index {
    version: u32,
    dictionary: Option<Entry>,
    files: BTreeMap<String, Entry>,
    mounts: Vec<Mount>,
}

enum Data {
    Static(&'static [u8]),
    Owned(Vec<u8>),
}

impl Data {
    fn bytes(&self) -> &[u8] {
        match self {
            Data::Static(b) => b,
            Data::Owned(b) => b,
        }
    }
}

/// A pack, opened for reading.
pub struct Pack {
    data: Data,
    data_start: usize,
    index: Index,
    dictionary: Option<DecoderDictionary<'static>>,
}

impl std::fmt::Debug for Pack {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Pack").field("files", &self.index.files.len()).finish()
    }
}

fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.into())
}

impl Pack {
    /// Opens a pack embedded with [`include_pack!`](crate::include_pack).
    pub fn from_static(bytes: &'static [u8]) -> io::Result<Arc<Self>> {
        Self::open(Data::Static(bytes))
    }

    /// Opens a pack read at runtime.
    pub fn from_vec(bytes: Vec<u8>) -> io::Result<Arc<Self>> {
        Self::open(Data::Owned(bytes))
    }

    fn open(data: Data) -> io::Result<Arc<Self>> {
        let bytes = data.bytes();
        if bytes.len() < 16 || &bytes[..8] != MAGIC {
            return Err(invalid("not a Tylix pack (bad header)"));
        }
        let len = u64::from_le_bytes(bytes[8..16].try_into().unwrap_or_default()) as usize;
        let data_start = 16usize
            .checked_add(len)
            .filter(|&end| end <= bytes.len())
            .ok_or_else(|| invalid("pack index is cut off"))?;
        let index: Index =
            serde_json::from_slice(&bytes[16..data_start]).map_err(|e| invalid(format!("pack index: {e}")))?;
        if index.version != 1 {
            return Err(invalid(format!("pack version {} (this reads 1)", index.version)));
        }
        for (name, entry) in &index.files {
            if entry
                .offset
                .checked_add(entry.length)
                .is_none_or(|end| data_start + end > bytes.len())
            {
                return Err(invalid(format!("pack entry {name} is cut off")));
            }
        }
        let mut pack = Pack {
            data,
            data_start,
            index,
            dictionary: None,
        };
        if let Some(entry) = pack.index.dictionary.clone() {
            let raw = pack.decode(&entry, "the dictionary")?;
            pack.dictionary = Some(DecoderDictionary::copy(&raw));
        }
        Ok(Arc::new(pack))
    }

    fn decode(&self, entry: &Entry, name: &str) -> io::Result<Vec<u8>> {
        let start = self.data_start + entry.offset;
        let stored = &self.data.bytes()[start..start + entry.length];
        let out = match entry.codec {
            Codec::Stored => stored.to_vec(),
            Codec::Zstd => zstd::bulk::decompress(stored, entry.size)?,
            Codec::Dict => {
                let dict = self
                    .dictionary
                    .as_ref()
                    .ok_or_else(|| invalid(format!("{name} needs the pack dictionary")))?;
                zstd::bulk::Decompressor::with_prepared_dictionary(dict)?.decompress(stored, entry.size)?
            }
        };
        if out.len() != entry.size {
            return Err(invalid(format!(
                "{name}: expected {} bytes, got {}",
                entry.size,
                out.len()
            )));
        }
        Ok(out)
    }

    /// A file's bytes, or `None` when the pack has no such file.
    pub fn read(&self, name: &str) -> io::Result<Option<Vec<u8>>> {
        match self.index.files.get(name) {
            Some(entry) => self.decode(entry, name).map(Some),
            None => Ok(None),
        }
    }

    pub fn contains(&self, name: &str) -> bool {
        self.index.files.contains_key(name)
    }

    /// The URL prefixes this pack serves files under, in lookup order.
    pub fn mounts(&self) -> &[Mount] {
        &self.index.mounts
    }

    /// Every file name in the pack.
    pub fn names(&self) -> impl Iterator<Item = &str> {
        self.index.files.keys().map(String::as_str)
    }

    /// The pack's total size and the size of what it holds, in bytes.
    pub fn sizes(&self) -> (usize, usize) {
        (self.data.bytes().len(), self.index.files.values().map(|e| e.size).sum())
    }
}

/// How to write a pack.
#[derive(Debug, Clone)]
pub struct PackOptions {
    /// zstd level (default 19: pages shrink to a few KB each against the
    /// dictionary only at the high levels).
    pub level: i32,
    /// Worker threads (default: every core).
    pub threads: usize,
    /// Whether to include the page bundle and public files (an empty pack
    /// is a valid pack with nothing in it).
    pub include_pages: bool,
}

impl Default for PackOptions {
    fn default() -> Self {
        Self {
            level: 19,
            threads: std::thread::available_parallelism().map_or(2, |n| n.get()),
            include_pages: true,
        }
    }
}

/// What went into a pack.
#[derive(Debug, Clone, Default)]
pub struct PackSummary {
    pub pages: usize,
    pub files: usize,
    pub raw_bytes: usize,
    pub packed_bytes: usize,
}

fn walk(dir: &Path, out: &mut Vec<PathBuf>) -> io::Result<()> {
    let mut entries: Vec<_> = fs::read_dir(dir)?.collect::<Result<_, _>>()?;
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let path = entry.path();
        let meta = fs::metadata(&path)?; // follows symlinks, as Node's stat does
        if meta.is_dir() {
            walk(&path, out)?;
        } else if meta.is_file() {
            out.push(path);
        }
    }
    Ok(())
}

fn relative(root: &Path, file: &Path) -> String {
    file.strip_prefix(root)
        .unwrap_or(file)
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/")
}

struct Job {
    name: String,
    raw: Vec<u8>,
    codec: Codec,
}

/// Packs `<app_dir>/.tylix/pages`, `<app_dir>/public` (except
/// `public/uploads`, which the app writes at runtime) and the package
/// folders under `/_tylix/`. Fails when the bundle is missing or broken.
pub fn pack_app(app_dir: &Path, options: &PackOptions) -> io::Result<(Vec<u8>, PackSummary)> {
    let mut jobs: Vec<Job> = Vec::new();
    let mut mounts = Vec::new();
    let mut dictionary_raw: Option<Vec<u8>> = None;
    let mut summary = PackSummary::default();

    if options.include_pages {
        let pages_dir = app_dir.join(".tylix").join("pages");
        // A hosted frontend (React, Vue, ...) has no .tyx page bundle.
        let hosted = app_dir.join(".tylix").join("frontend").join("manifest.json").is_file();
        if !hosted || pages_dir.join("manifest.json").is_file() {
            let manifest_text = fs::read(pages_dir.join("manifest.json")).map_err(|e| {
                io::Error::new(
                    e.kind(),
                    format!("{}/manifest.json: {e}. Run `tylix build` first.", pages_dir.display()),
                )
            })?;
            let manifest: Manifest =
                serde_json::from_slice(&manifest_text).map_err(|e| invalid(format!("manifest.json: {e}")))?;
            if !supports_version(manifest.version) {
                return Err(invalid(format!(
                    "the page bundle is format version {}, this reads versions {MIN_BUNDLE_VERSION} to {BUNDLE_VERSION}",
                    manifest.version
                )));
            }

            let mut files = Vec::new();
            walk(&pages_dir, &mut files)?;
            let mut largest = 0usize;
            for file in files {
                let name = relative(&pages_dir, &file);
                let raw = fs::read(&file)?;
                if let Some(entry) = manifest.files.get(&name) {
                    let slot = manifest.slot.as_bytes();
                    if raw.get(entry.slot..entry.slot + slot.len()) != Some(slot) {
                        return Err(invalid(format!(
                            ".tylix/pages/{name} has no props slot at byte {}. Run `tylix build` again.",
                            entry.slot
                        )));
                    }
                    summary.pages += 1;
                    if raw.len() > largest {
                        largest = raw.len();
                        dictionary_raw = Some(raw.clone());
                    }
                    jobs.push(Job {
                        name: format!("pages/{name}"),
                        raw,
                        codec: Codec::Dict,
                    });
                } else {
                    // The compressed copies of the shared scripts are
                    // stored as they are.
                    let name = format!("pages/{name}");
                    jobs.push(Job {
                        codec: codec_for(&name),
                        name,
                        raw,
                    });
                }
            }
            for name in manifest.files.keys() {
                if !jobs.iter().any(|j| j.name == format!("pages/{name}")) {
                    return Err(invalid(format!(
                        ".tylix/pages/{name} is missing. Run `tylix build` again."
                    )));
                }
            }
        }

        for (prefix, package, folder) in PACKAGE_MOUNTS {
            let dir = app_dir.join("node_modules").join("@tylix").join(package);
            let Ok(dir) = fs::canonicalize(&dir) else { continue };
            let root = dir.join(folder);
            if !root.is_dir() {
                continue;
            }
            let mut files = Vec::new();
            walk(&root, &mut files)?;
            for file in files {
                let name = format!("pkg/{package}/{}", relative(&root, &file));
                jobs.push(Job {
                    codec: codec_for(&name),
                    name,
                    raw: fs::read(&file)?,
                });
            }
            mounts.push(Mount {
                prefix: prefix.to_string(),
                root: format!("pkg/{package}/"),
            });
        }

        let public = app_dir.join("public");
        if public.is_dir() {
            let mut files = Vec::new();
            walk(&public, &mut files)?;
            for file in files {
                let rel = relative(&public, &file);
                if rel.starts_with("uploads/") {
                    continue;
                }
                let name = format!("public/{rel}");
                jobs.push(Job {
                    codec: codec_for(&name),
                    name,
                    raw: fs::read(&file)?,
                });
            }
        }
        mounts.push(Mount {
            prefix: "/".into(),
            root: "public/".into(),
        });

        // What `tylix build` generates (sitemap.xml, robots.txt), after the
        // app's own files.
        let generated = app_dir.join(".tylix").join("public");
        if generated.is_dir() {
            let mut files = Vec::new();
            walk(&generated, &mut files)?;
            for file in files {
                let name = format!("generated/{}", relative(&generated, &file));
                jobs.push(Job {
                    codec: codec_for(&name),
                    name,
                    raw: fs::read(&file)?,
                });
            }
            mounts.push(Mount {
                prefix: "/".into(),
                root: "generated/".into(),
            });
        }

        // A hosted frontend's build (React, Vue, ...): its files, served
        // after public/ as the Node server does, and its document.
        let frontend = app_dir.join(".tylix").join("frontend");
        let client = app_dir.join("dist").join("client");
        if frontend.join("manifest.json").is_file() && client.is_dir() {
            let mut files = Vec::new();
            walk(&frontend, &mut files)?;
            for file in files {
                let name = format!("frontend/{}", relative(&frontend, &file));
                jobs.push(Job {
                    codec: codec_for(&name),
                    name,
                    raw: fs::read(&file)?,
                });
            }
            let mut files = Vec::new();
            walk(&client, &mut files)?;
            for file in files {
                let rel = relative(&client, &file);
                // index.html is the document, never served as a file.
                if rel == "index.html" {
                    continue;
                }
                let name = format!("client/{rel}");
                jobs.push(Job {
                    codec: codec_for(&name),
                    name,
                    raw: fs::read(&file)?,
                });
            }
            mounts.push(Mount {
                prefix: "/".into(),
                root: "client/".into(),
            });
        }
    }

    // The resolved tylix.config and the mail views: read by the app, never
    // served (no mount points at them).
    let config = app_dir.join(".tylix").join("config.json");
    if options.include_pages && config.is_file() {
        jobs.push(Job {
            name: "config.json".into(),
            raw: fs::read(&config)?,
            codec: Codec::Zstd,
        });
    }
    let mail = app_dir.join("resources").join("mail");
    if options.include_pages && mail.is_dir() {
        let mut files = Vec::new();
        walk(&mail, &mut files)?;
        for file in files {
            jobs.push(Job {
                name: format!("mail/{}", relative(&mail, &file)),
                raw: fs::read(&file)?,
                codec: Codec::Zstd,
            });
        }
    }

    // Compress in parallel; every page against the dictionary.
    let encoder_dict = dictionary_raw
        .as_ref()
        .map(|d| EncoderDictionary::copy(d, options.level));
    let next = AtomicUsize::new(0);
    let results: Mutex<Vec<Option<io::Result<Vec<u8>>>>> = Mutex::new((0..jobs.len()).map(|_| None).collect());
    std::thread::scope(|scope| {
        for _ in 0..options.threads.max(1) {
            scope.spawn(|| {
                let mut plain: Option<zstd::bulk::Compressor<'_>> = None;
                let mut with_dict: Option<zstd::bulk::Compressor<'_>> = None;
                loop {
                    let i = next.fetch_add(1, Ordering::SeqCst);
                    let Some(job) = jobs.get(i) else { break };
                    let result = (|| -> io::Result<Vec<u8>> {
                        match job.codec {
                            Codec::Stored => Ok(job.raw.clone()),
                            Codec::Zstd => {
                                let c = match &mut plain {
                                    Some(c) => c,
                                    None => plain.insert(compressor(None, options.level)?),
                                };
                                c.compress(&job.raw)
                            }
                            Codec::Dict => {
                                let c = match &mut with_dict {
                                    Some(c) => c,
                                    None => with_dict.insert(compressor(encoder_dict.as_ref(), options.level)?),
                                };
                                c.compress(&job.raw)
                            }
                        }
                    })();
                    if let Ok(mut all) = results.lock() {
                        all[i] = Some(result);
                    }
                }
            });
        }
    });

    let mut index = Index {
        version: 1,
        dictionary: None,
        files: BTreeMap::new(),
        mounts,
    };
    let mut data = Vec::new();
    if let Some(raw) = &dictionary_raw {
        let packed = compressor(None, options.level)?.compress(raw)?;
        index.dictionary = Some(Entry {
            offset: 0,
            length: packed.len(),
            size: raw.len(),
            codec: Codec::Zstd,
        });
        data.extend_from_slice(&packed);
    }
    let results = results.into_inner().map_err(|_| invalid("a pack worker panicked"))?;
    for (job, result) in jobs.iter().zip(results) {
        let packed = result.ok_or_else(|| invalid("a pack worker stopped"))??;
        // Keep the smaller of the two, as long as a compressed entry is smaller.
        let (codec, bytes) = if job.codec != Codec::Stored && packed.len() < job.raw.len() {
            (job.codec, packed)
        } else {
            (Codec::Stored, job.raw.clone())
        };
        index.files.insert(
            job.name.clone(),
            Entry {
                offset: data.len(),
                length: bytes.len(),
                size: job.raw.len(),
                codec,
            },
        );
        summary.raw_bytes += job.raw.len();
        data.extend_from_slice(&bytes);
    }
    summary.files = jobs.len();

    let index_json = serde_json::to_vec(&index).map_err(|e| invalid(e.to_string()))?;
    let mut out = Vec::with_capacity(16 + index_json.len() + data.len());
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&(index_json.len() as u64).to_le_bytes());
    out.extend_from_slice(&index_json);
    out.extend_from_slice(&data);
    summary.packed_bytes = out.len();
    Ok((out, summary))
}

fn compressor<'a>(dict: Option<&'a EncoderDictionary<'static>>, level: i32) -> io::Result<zstd::bulk::Compressor<'a>> {
    let mut c = match dict {
        Some(d) => zstd::bulk::Compressor::with_prepared_dictionary(d)?,
        None => zstd::bulk::Compressor::new(level)?,
    };
    c.set_parameter(zstd::zstd_safe::CParameter::WindowLog(WINDOW_LOG))?;
    Ok(c)
}

fn codec_for(name: &str) -> Codec {
    let ext = name
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    if STORED_EXTENSIONS.contains(&ext.as_str()) {
        Codec::Stored
    } else {
        Codec::Zstd
    }
}

/// Writes a pack to `out`.
pub fn write_pack(app_dir: &Path, out: &Path, options: &PackOptions) -> io::Result<PackSummary> {
    let (bytes, summary) = pack_app(app_dir, options)?;
    fs::write(out, bytes)?;
    Ok(summary)
}

/// For an app's `build.rs`: packs the app into `$OUT_DIR/tylix.pack` for
/// [`include_pack!`](crate::include_pack).
///
/// The app folder is `TYLIX_APP_DIR`, else the folder above the crate
/// (`server/`'s parent). Release builds pack the page bundle and
/// `public/`; debug builds write an empty pack (`tylix dev` serves pages
/// from Node), unless `TYLIX_EMBED=1`.
pub fn build_script() {
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| ".".into()));
    let app_dir = std::env::var("TYLIX_APP_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| manifest_dir.join(".."));
    let out = PathBuf::from(std::env::var("OUT_DIR").expect("build_script() runs from build.rs")).join("tylix.pack");
    println!("cargo:rerun-if-env-changed=TYLIX_APP_DIR");
    println!("cargo:rerun-if-env-changed=TYLIX_EMBED");
    println!("cargo:rerun-if-env-changed=TYLIX_PACK_LEVEL");
    let release = std::env::var("PROFILE").as_deref() == Ok("release");
    let embed = release || std::env::var("TYLIX_EMBED").as_deref() == Ok("1");
    let mut options = PackOptions {
        include_pages: embed,
        ..PackOptions::default()
    };
    if let Some(level) = std::env::var("TYLIX_PACK_LEVEL").ok().and_then(|l| l.parse().ok()) {
        options.level = level;
    }
    if embed {
        println!(
            "cargo:rerun-if-changed={}",
            app_dir.join(".tylix").join("pages").display()
        );
        println!("cargo:rerun-if-changed={}", app_dir.join("public").display());
        for watched in [
            ".tylix/config.json",
            ".tylix/frontend",
            ".tylix/public",
            "dist/client",
            "resources/mail",
        ] {
            println!("cargo:rerun-if-changed={}", app_dir.join(watched).display());
        }
    }
    match write_pack(&app_dir, &out, &options) {
        Ok(summary) if embed => println!(
            "cargo:warning=Embedded {} page(s) and {} file(s): {} KB packed from {} KB",
            summary.pages,
            summary.files - summary.pages,
            summary.packed_bytes / 1024,
            summary.raw_bytes / 1024
        ),
        Ok(_) => {}
        Err(err) => panic!("Could not pack the app in {}: {err}", app_dir.display()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_pack_round_trips() {
        let dir = std::env::temp_dir().join(format!("tylix-pack-empty-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let (bytes, summary) = pack_app(
            &dir,
            &PackOptions {
                include_pages: false,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(summary.files, 0);
        let pack = Pack::from_vec(bytes).unwrap();
        assert_eq!(pack.names().count(), 0);
        assert!(pack.mounts().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_garbage() {
        assert!(Pack::from_vec(b"not a pack at all".to_vec()).is_err());
        let mut bytes = MAGIC.to_vec();
        bytes.extend_from_slice(&1000u64.to_le_bytes());
        assert!(Pack::from_vec(bytes).is_err());
    }
}
