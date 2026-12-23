//! The Tylix HTTP server (`rfcs/0001-rust-backend.md`, step R2): the app's
//! routes, then its pages from the page bundle, `public/` files, and the
//! responses around them (error pages, 404s, security headers, request
//! ids, body limits, JSON compression), the way the Node server
//! (`@tylix/core`'s `Server` and `tylix start`) does them.
//!
//! Proven against Node by the HTTP conformance module, `contract/http`.
//!
//! ```ignore
//! use tylix_http::prelude::*;
//!
//! static PACK: &[u8] = tylix_pages::include_pack!();
//!
//! async fn forbidden() -> Result<(), Error> {
//!     abort!(403, "Not yours.");
//! }
//!
//! fn main() {
//!     App::new().pack(PACK).routes(|r| { r.get("/api/thing", forbidden); }).run();
//! }
//! ```

mod body;
mod compress;
pub mod config;
mod connections;
pub mod csp;
mod error;
pub mod frontend;
mod head_timeout;
pub mod logging;
pub mod maintenance;
mod maintenance_text;
mod metrics;
pub mod page_cache;
pub mod passwords;
mod permissions;
pub mod render;
mod request;
mod router;
mod rules;
mod server;
mod static_files;
mod status_page;
mod status_page_text;
mod trace;

pub use body::{BodyLimits, JsonBody, RawBody, UnreadBody};
pub use config::ServerConfig;
pub use error::Error;
pub use request::RequestInfo;
pub use router::Router;
pub use server::{App, DocumentFn, DocumentRequest};
pub use status_page::{StatusPage, Tone};

/// What a handler file needs.
pub mod prelude {
    pub use crate::{App, Error, JsonBody, RawBody, RequestInfo, Router};
    pub use axum::Json;
    pub use axum::extract::{Path, Query};
    pub use tylix_core::{HttpError, abort};
}
