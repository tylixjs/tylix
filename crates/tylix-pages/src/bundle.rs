use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::fs;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};

/// An asset's bytes and the encoding they are in (`Some("br")`, `Some("gzip")`,
/// or `None` when sent as they are).
pub type EncodedAsset = (Vec<u8>, Option<&'static str>);

use crate::manifest::{BUNDLE_VERSION, MIN_BUNDLE_VERSION, Manifest, supports_version};
use crate::pack::Pack;
use crate::props::{Props, serialize_props};
use crate::routes::{
    CompiledNotFound, CompiledRoutes, PageMatch, RouteError, compile_not_found, compile_routes, match_page,
    pick_not_found,
};
use tylix_router::{
    DEFAULT_REDIRECT_STATUS, LocaleMode, LocalePrefix, Localized, Redirect, Redirects, match_localized,
};

/// How much page HTML a bundle keeps in memory (as `tylix start` does).
const CACHE_BYTES: usize = 64 * 1024 * 1024;

/// Why a bundle can't be used.
#[derive(Debug)]
pub enum BundleError {
    Io(io::Error),
    /// The manifest isn't valid JSON or isn't a bundle manifest.
    Manifest(String),
    /// A format version this crate doesn't read.
    Version(u64),
    /// A file has no props slot where the manifest says.
    Slot {
        file: String,
        offset: usize,
    },
    /// A file the manifest names isn't in the bundle.
    Missing(String),
}

impl fmt::Display for BundleError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            BundleError::Io(e) => write!(f, "{e}"),
            BundleError::Manifest(e) => write!(f, ".tylix/pages/manifest.json: {e}. Run `tylix build` again."),
            BundleError::Version(v) => write!(
                f,
                "the page bundle is format version {v}, this server reads versions {MIN_BUNDLE_VERSION} to {BUNDLE_VERSION}"
            ),
            BundleError::Slot { file, offset } => {
                write!(
                    f,
                    ".tylix/pages/{file} has no props slot at byte {offset}. Run `tylix build` again."
                )
            }
            BundleError::Missing(file) => write!(f, ".tylix/pages/{file} is missing. Run `tylix build` again."),
        }
    }
}

impl std::error::Error for BundleError {}

impl From<io::Error> for BundleError {
    fn from(e: io::Error) -> Self {
        BundleError::Io(e)
    }
}

enum Source {
    Dir(PathBuf),
    Pack(Arc<Pack>),
}

#[derive(Default)]
struct Cache {
    pages: HashMap<String, Arc<Vec<u8>>>,
    order: VecDeque<String>,
    bytes: usize,
}

/// A page bundle, ready to serve.
pub struct Bundle {
    manifest: Manifest,
    routes: CompiledRoutes,
    redirects: Redirects,
    locales: Option<LocalePrefix>,
    not_found: Vec<CompiledNotFound>,
    source: Source,
    cache: Mutex<Cache>,
}

impl fmt::Debug for Bundle {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Bundle")
            .field("pages", &self.manifest.pages.len())
            .finish()
    }
}

fn prerendered_files(manifest: &Manifest) -> impl Iterator<Item = &String> {
    manifest
        .pages
        .iter()
        .flat_map(|p| p.prerendered.iter().map(|d| &d.file))
}

// A bundle file name from the manifest, as a path inside the bundle. Names
// that would leave it are refused.
fn safe_name(name: &str) -> Option<PathBuf> {
    let path = Path::new(name);
    path.components()
        .all(|c| matches!(c, Component::Normal(_)))
        .then(|| path.to_path_buf())
}

impl Bundle {
    /// Reads `.tylix/pages` from disk. Every file's slot is checked now, so
    /// a broken bundle fails at startup, not on some later request.
    pub fn from_dir(dir: impl AsRef<Path>) -> Result<Self, BundleError> {
        let dir = dir.as_ref().to_path_buf();
        let manifest = parse_manifest(&fs::read(dir.join("manifest.json"))?)?;
        let slot = manifest.slot.as_bytes();
        for (name, entry) in &manifest.files {
            let path = safe_name(name).ok_or_else(|| BundleError::Manifest(format!("bad file name {name:?}")))?;
            let mut file = fs::File::open(dir.join(path)).map_err(|e| match e.kind() {
                io::ErrorKind::NotFound => BundleError::Missing(name.clone()),
                _ => BundleError::Io(e),
            })?;
            let mut found = vec![0u8; slot.len()];
            let ok = file.seek(SeekFrom::Start(entry.slot as u64)).is_ok() && file.read_exact(&mut found).is_ok();
            if !ok || found != slot {
                return Err(BundleError::Slot {
                    file: name.clone(),
                    offset: entry.slot,
                });
            }
        }
        for name in manifest
            .assets
            .values()
            .flat_map(|a| a.files())
            .chain(prerendered_files(&manifest))
        {
            let path = safe_name(name).ok_or_else(|| BundleError::Manifest(format!("bad file name {name:?}")))?;
            if !dir.join(path).is_file() {
                return Err(BundleError::Missing(name.clone()));
            }
        }
        Ok(Self::new(manifest, Source::Dir(dir)))
    }

    /// Reads the bundle in a pack, or `None` when the pack has no pages.
    pub fn from_pack(pack: Arc<Pack>) -> Result<Option<Self>, BundleError> {
        let Some(text) = pack.read("pages/manifest.json")? else {
            return Ok(None);
        };
        let manifest = parse_manifest(&text)?;
        for name in manifest
            .files
            .keys()
            .chain(manifest.assets.values().flat_map(|a| a.files()))
            .chain(prerendered_files(&manifest))
        {
            if !pack.contains(&format!("pages/{name}")) {
                return Err(BundleError::Missing(name.clone()));
            }
        }
        Ok(Some(Self::new(manifest, Source::Pack(pack))))
    }

    fn new(manifest: Manifest, source: Source) -> Self {
        Self {
            routes: compile_routes(&manifest.pages),
            redirects: Redirects::new(
                manifest
                    .redirects
                    .iter()
                    .map(|r| Redirect {
                        from: r.from.clone(),
                        to: r.to.clone(),
                        status: r.status.unwrap_or(DEFAULT_REDIRECT_STATUS),
                    })
                    .collect(),
            ),
            locales: manifest
                .locale_prefix
                .as_ref()
                .filter(|l| !l.locales.is_empty())
                .map(|l| LocalePrefix {
                    locales: l.locales.clone(),
                    default: l.default.clone(),
                    mode: if l.mode == "all" {
                        LocaleMode::All
                    } else {
                        LocaleMode::ExceptDefault
                    },
                }),
            not_found: compile_not_found(&manifest.not_found),
            manifest,
            source,
            cache: Mutex::new(Cache::default()),
        }
    }

    pub fn manifest(&self) -> &Manifest {
        &self.manifest
    }

    /// The page for a request path (no query string): the first route that
    /// matches, with its params. `Err` when a param has a bad `%` escape.
    pub fn match_page(&self, path: &str) -> Result<Option<PageMatch>, RouteError> {
        match_page(&self.routes, path)
    }

    /// The page for a request path with `i18n.prefix` (contract/router
    /// README.md, "Locale prefixes"): the page and its locale, or a
    /// redirect (to the path without the default locale, or with it).
    /// Without locale settings it is [`Bundle::match_page`].
    pub fn locate_page(&self, path: &str, search: &str) -> Result<Option<Localized<PageMatch>>, RouteError> {
        let found = match_localized(
            self.locales.as_ref(),
            |p| match match_page(&self.routes, p) {
                Ok(Some(page)) => Some(Ok(page)),
                Ok(None) => None,
                Err(err) => Some(Err(err)),
            },
            path,
            search,
        );
        match found {
            None => Ok(None),
            Some(Localized::Redirect(status, location)) => Ok(Some(Localized::Redirect(status, location))),
            Some(Localized::Page(Ok(page), locale)) => Ok(Some(Localized::Page(page, locale))),
            Some(Localized::Page(Err(err), _)) => Err(err),
        }
    }

    /// The redirect for a GET or HEAD request no app route took, checked
    /// before pages: its status and Location (the query string kept).
    pub fn redirect_for(&self, path: &str, search: &str) -> Option<(u16, String)> {
        self.redirects.find(path, search)
    }

    /// The closest `_not-found` page for a path, if any.
    pub fn not_found_for(&self, path: &str) -> Option<&str> {
        pick_not_found(&self.not_found, path)
    }

    /// The error page for a status: `errors/<status>`, then `errors/<N>xx`.
    pub fn error_page_for(&self, status: u16) -> Option<&str> {
        let status = status.to_string();
        let family = format!("{}xx", &status[..1]);
        self.manifest
            .errors
            .get(&status)
            .or_else(|| self.manifest.errors.get(&family))
            .map(String::as_str)
    }

    /// Any file in the bundle as it is (the PWA files, say).
    pub fn read_file(&self, name: &str) -> Result<Option<Vec<u8>>, BundleError> {
        match &self.source {
            Source::Dir(dir) => {
                let Some(path) = safe_name(name) else { return Ok(None) };
                match fs::read(dir.join(path)) {
                    Ok(bytes) => Ok(Some(bytes)),
                    Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
                    Err(e) => Err(e.into()),
                }
            }
            Source::Pack(pack) => Ok(pack.read(&format!("pages/{name}"))?),
        }
    }

    /// A shared script file by its URL path (`/_tylix/assets/...`), with
    /// the encoding it is in: brotli when `accept_encoding` names `br` and
    /// the build made that copy, else gzip likewise, else as it is (`None`).
    /// `Ok(None)` when the bundle has no such file.
    pub fn asset(&self, url_path: &str, accept_encoding: &str) -> Result<Option<EncodedAsset>, BundleError> {
        let Some(entry) = self.manifest.assets.get(url_path) else {
            return Ok(None);
        };
        let (name, encoding) = match (&entry.br, &entry.gzip) {
            (Some(br), _) if accepts_encoding(accept_encoding, "br") => (br, Some("br")),
            (_, Some(gz)) if accepts_encoding(accept_encoding, "gzip") => (gz, Some("gzip")),
            _ => (&entry.file, None),
        };
        Ok(self.read_file(name)?.map(|bytes| (bytes, encoding)))
    }

    fn page_html(&self, name: &str) -> Result<Arc<Vec<u8>>, BundleError> {
        if let Ok(mut cache) = self.cache.lock()
            && let Some(html) = cache.pages.get(name).cloned()
        {
            if let Some(at) = cache.order.iter().position(|n| n == name) {
                let n = cache.order.remove(at).unwrap_or_default();
                cache.order.push_back(n);
            }
            return Ok(html);
        }
        // A prerendered page has no slot.
        let entry = self.manifest.files.get(name);
        if entry.is_none() && !name.starts_with("_prerendered/") {
            return Err(BundleError::Missing(name.to_string()));
        }
        let html = self
            .read_file(name)?
            .ok_or_else(|| BundleError::Missing(name.to_string()))?;
        let slot = self.manifest.slot.as_bytes();
        if let Some(entry) = entry
            && html.get(entry.slot..entry.slot + slot.len()) != Some(slot)
        {
            return Err(BundleError::Slot {
                file: name.to_string(),
                offset: entry.slot,
            });
        }
        let html = Arc::new(html);
        if let Ok(mut cache) = self.cache.lock() {
            cache.bytes += html.len();
            cache.pages.insert(name.to_string(), html.clone());
            cache.order.push_back(name.to_string());
            // The least recently used pages go first; the newest one stays.
            while cache.bytes > CACHE_BYTES && cache.order.len() > 1 {
                if let Some(old) = cache.order.pop_front()
                    && let Some(gone) = cache.pages.remove(&old)
                {
                    cache.bytes -= gone.len();
                }
            }
        }
        Ok(html)
    }

    /// A prerendered page (`PageMatch::prerendered`), as the build wrote it.
    pub fn prerendered(&self, file: &str) -> Result<Vec<u8>, BundleError> {
        Ok(self.page_html(file)?.to_vec())
    }

    /// The page `file` with `props` in its slot: byte for byte the page the
    /// compiler makes for those props.
    pub fn render(&self, file: &str, props: &Props) -> Result<Vec<u8>, BundleError> {
        let html = self.page_html(file)?;
        let at = self.manifest.files[file].slot;
        let serialized = serialize_props(props);
        let mut out = Vec::with_capacity(html.len() + serialized.len());
        out.extend_from_slice(&html[..at]);
        out.extend_from_slice(serialized.as_bytes());
        out.extend_from_slice(&html[at + self.manifest.slot.len()..]);
        Ok(out)
    }
}

/// `/\bname\b/` on an Accept-Encoding header, the rule `@tylix/core` uses.
pub fn accepts_encoding(accept_encoding: &str, name: &str) -> bool {
    let word = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
    accept_encoding.match_indices(name).any(|(at, _)| {
        !word(accept_encoding[..at].chars().next_back()) && !word(accept_encoding[at + name.len()..].chars().next())
    })
}

fn parse_manifest(bytes: &[u8]) -> Result<Manifest, BundleError> {
    #[derive(serde::Deserialize)]
    struct Version {
        version: u64,
    }
    let version: Version = serde_json::from_slice(bytes).map_err(|e| BundleError::Manifest(e.to_string()))?;
    if !supports_version(version.version) {
        return Err(BundleError::Version(version.version));
    }
    serde_json::from_slice(bytes).map_err(|e| BundleError::Manifest(e.to_string()))
}
