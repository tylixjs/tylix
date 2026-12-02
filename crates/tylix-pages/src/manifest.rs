use std::collections::BTreeMap;

use serde::Deserialize;

/// The bundle format version this crate reads.
pub const BUNDLE_VERSION: u64 = 1;

/// `.tylix/pages/manifest.json` (`contract/pages/README.md`). Fields only a
/// server next to the sources needs (`fingerprint`, `inputs`) are ignored.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub version: u64,
    pub slot: String,
    #[serde(default)]
    pub stylesheets: Vec<String>,
    pub pages: Vec<PageEntry>,
    #[serde(default)]
    pub not_found: Vec<NotFoundEntry>,
    #[serde(default)]
    pub errors: BTreeMap<String, String>,
    pub files: BTreeMap<String, FileEntry>,
    /// The PWA files (`pwa` in tylix.config), when the app has them.
    #[serde(default)]
    pub pwa: Option<PwaFiles>,
}

/// A page route, in priority order.
#[derive(Debug, Clone, Deserialize)]
pub struct PageEntry {
    pub route: String,
    pub file: String,
    #[serde(default)]
    pub params: Vec<String>,
}

/// A `_not-found` page and the folder it covers.
#[derive(Debug, Clone, Deserialize)]
pub struct NotFoundEntry {
    pub prefix: String,
    pub file: String,
}

/// A compiled HTML file: the byte offset of its props slot.
#[derive(Debug, Clone, Deserialize)]
pub struct FileEntry {
    pub slot: usize,
    #[serde(default)]
    pub source: Option<String>,
}

/// The installable-app files `tylix build` wrote next to the pages.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PwaFiles {
    /// Bundle file served at `/manifest.webmanifest`.
    pub manifest: String,
    /// Bundle file served at `worker_url`.
    pub worker: String,
    pub worker_url: String,
    pub scope: String,
    /// The built-in offline page served at `/_tylix/offline`, when the
    /// app has no `public/offline.html` of its own.
    #[serde(default)]
    pub offline: Option<String>,
}
