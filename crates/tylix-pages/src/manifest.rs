use std::collections::BTreeMap;

use serde::Deserialize;

/// The newest bundle format version this crate reads.
pub const BUNDLE_VERSION: u64 = 2;
/// The oldest one it still reads. Version 2 added `assets`.
pub const MIN_BUNDLE_VERSION: u64 = 1;

/// Whether this crate reads bundles of format `version`.
pub fn supports_version(version: u64) -> bool {
    (MIN_BUNDLE_VERSION..=BUNDLE_VERSION).contains(&version)
}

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
    /// The shared script files every page loads (format 2), by the URL
    /// path they are served at (`/_tylix/assets/runtime.<hash>.js`).
    #[serde(default)]
    pub assets: BTreeMap<String, AssetEntry>,
    /// The PWA files (`pwa` in tylix.config), when the app has them.
    #[serde(default)]
    pub pwa: Option<PwaFiles>,
    /// Pages are rendered on the server too (`ssr` in tylix.config), by
    /// render workers (`contract/pages/render.md`).
    #[serde(default)]
    pub ssr: bool,
    /// The versions the bundle was built with: a page render worker must
    /// run the same `compiler`.
    #[serde(default)]
    pub built_with: BuiltWith,
    /// `router.redirects` from tylix.config, route IDs already turned into
    /// paths (contract/router/README.md, "Redirects"). Bundles built after
    /// 2.6.0.
    #[serde(default)]
    pub redirects: Vec<RedirectEntry>,
    /// The app has roles and permissions (app/permissions): a page's
    /// `permissions` block is checked on client navigation
    /// (contract/pages/guards.md). Bundles built after 2.6.0.
    #[serde(default)]
    pub permissions_enforced: bool,
    /// `i18n.prefix`: page URLs may start with a locale (contract/router
    /// README.md, "Locale prefixes"). Bundles built after 2.6.0.
    #[serde(default)]
    pub locale_prefix: Option<LocalePrefixEntry>,
    /// `csp.scriptHashes`: the inline scripts the pages have, for a
    /// Content-Security-Policy without 'unsafe-inline'. Bundles built
    /// after 3.1; `None` before, when the pages still have an inline page
    /// script the strict policy would block.
    #[serde(default)]
    pub csp: Option<CspEntry>,
}

/// `csp`: `scriptHashes`, sorted `'sha256-…'` sources.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CspEntry {
    #[serde(default)]
    pub script_hashes: Vec<String>,
}

/// `localePrefix`: the locales, the default one, and `mode`
/// (`except-default` or `all`).
#[derive(Debug, Clone, Deserialize)]
pub struct LocalePrefixEntry {
    pub locales: Vec<String>,
    pub default: String,
    #[serde(default)]
    pub mode: String,
}

/// A redirect: `to` uses `from`'s params; `status` is 302 when absent.
#[derive(Debug, Clone, Deserialize)]
pub struct RedirectEntry {
    pub from: String,
    pub to: String,
    #[serde(default)]
    pub status: Option<u16>,
}

/// `builtWith`: the package versions that built the bundle.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct BuiltWith {
    #[serde(default)]
    pub compiler: Option<String>,
    #[serde(default)]
    pub cli: Option<String>,
}

/// A page route, in priority order.
#[derive(Debug, Clone, Deserialize)]
pub struct PageEntry {
    pub route: String,
    pub file: String,
    #[serde(default)]
    pub params: Vec<String>,
    /// The page's `permissions` block (contract/router/manifest.md).
    #[serde(default)]
    pub permissions: Vec<String>,
    /// The page as `tylix build` rendered it, when it is the same for every
    /// visitor: a document per locale, the default first (one with an empty
    /// locale without translations).
    #[serde(default)]
    pub prerendered: Vec<Prerendered>,
}

/// A document `tylix build` rendered.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Prerendered {
    pub locale: String,
    pub file: String,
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

/// A shared script file: the bundle file, and copies compressed with
/// brotli and gzip when the build made them.
#[derive(Debug, Clone, Deserialize)]
pub struct AssetEntry {
    pub file: String,
    #[serde(default)]
    pub br: Option<String>,
    #[serde(default)]
    pub gzip: Option<String>,
}

impl AssetEntry {
    /// Every bundle file of this asset.
    pub fn files(&self) -> impl Iterator<Item = &String> {
        std::iter::once(&self.file)
            .chain(self.br.iter())
            .chain(self.gzip.iter())
    }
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
