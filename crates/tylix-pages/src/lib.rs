//! Serves a Tylix page bundle: the pages `tylix build` compiled into
//! `.tylix/pages` (format: `contract/pages/README.md`), and the app's
//! `public/` files.
//!
//! - [`Bundle`]: the manifest, page routes, not-found and error pages, and
//!   the pages themselves with their props written into the slot.
//! - [`Assets`]: `public/` and the package folders under `/_tylix/`.
//! - [`pack`]: one file holding both, compressed, for a release binary to
//!   embed (`include_bytes!`). Pages are much alike (a format 1 page
//!   carries the runtime and every component; a format 2 page loads them
//!   from `_assets/`), so each is compressed against the largest one as a
//!   zstd dictionary: a 285 MB format 1 bundle packs into ~0.8 MB and a
//!   page is still read on its own.
//!
//! A bundle is read from a folder ([`Bundle::from_dir`]) or from a pack
//! ([`Bundle::from_pack`]); both give the same bytes.

mod assets;
mod bundle;
pub mod guard;
mod manifest;
pub mod pack;
mod props;
mod routes;
mod uri;

pub use assets::{Asset, AssetSource, Assets, LocatedAsset, content_type_for};
pub use bundle::{Bundle, BundleError, accepts_encoding};
pub use manifest::{
    AssetEntry, BUNDLE_VERSION, BuiltWith, MIN_BUNDLE_VERSION, Manifest, NotFoundEntry, PageEntry, PwaFiles,
    supports_version,
};
pub use pack::Pack;
pub use props::{PROPS_SLOT, Props, serialize_props};
pub use routes::{PageMatch, RouteError};
pub use uri::{UriError, decode_uri_component};

/// The pack a build script wrote with [`pack::build_script`], as bytes
/// embedded in the binary.
///
/// ```ignore
/// static PACK: &[u8] = tylix_pages::include_pack!();
/// ```
#[macro_export]
macro_rules! include_pack {
    () => {
        include_bytes!(concat!(env!("OUT_DIR"), "/tylix.pack"))
    };
}
