//! Tylix for Rust: what an app depends on when `tylix.config` sets
//! `backend: 'rust'` (`rfcs/0001-rust-backend.md`).
//!
//! The app keeps its `.tyx` pages, `.env`, migrations and database; this
//! crate serves them the way the Node backend does, with the app's own
//! routes written in Rust:
//!
//! ```ignore
//! use tylix::prelude::*;
//!
//! static PACK: &[u8] = tylix::include_pack!();
//!
//! async fn posts(ctx: Ctx) -> Result<Json<Vec<Row>>, Error> {
//!     Ok(Json(ctx.db()?.table("posts").order_by("id", Direction::Desc).get().await?))
//! }
//!
//! async fn mine(ctx: Ctx, user: AuthUser) -> Result<Json<Vec<Row>>, Error> {
//!     Ok(Json(ctx.db()?.table("posts").where_eq("user_id", user.user_id).get().await?))
//! }
//!
//! fn main() {
//!     App::new()
//!         .pack(PACK)
//!         .auth()
//!         .routes(|r| {
//!             r.get("/api/posts", posts);
//!             r.get("/api/posts/mine", mine);
//!         })
//!         .run();
//! }
//! ```

// derive(Api) names `::tylix::api`, which must resolve in this crate too.
extern crate self as tylix;

pub mod api;
mod app;
pub mod auth;
pub mod cache;
pub mod channels;
mod ctx;
pub mod documents;
mod download;
mod filetype;
pub mod mail;
mod multipart;
pub mod permissions;
pub mod queue;
pub mod ratelimit;
mod shared;
pub mod storage;
pub mod store;
pub mod tasks;
pub mod testing;
mod tracing_export;
mod upload;
pub mod validate;

pub use api::{Body, Router};
pub use app::App;
pub use auth::AuthUser;
pub use ctx::Ctx;
pub use download::{DownloadOptions, download};
#[doc(hidden)]
pub use serde;
pub use tylix_auth as auth_core;
pub use tylix_auth::{random_hex, random_token};
pub use tylix_core as core;
pub use tylix_core::trace;
pub use tylix_db as db;
pub use tylix_http as http;
pub use tylix_macros::{Api, Model, Validate};
pub use tylix_pages as pages;
pub use tylix_pages::include_pack;
pub use upload::{StoredFile, Upload, UploadRules, UploadedFile};
pub use validate::Valid;

/// What a route file needs.
pub mod prelude {
    pub use crate::cache::Cache;
    pub use crate::documents::{Document as _, Format, Pdf, Workbook};
    pub use crate::items;
    pub use crate::mail::{Attachment, Message};
    pub use crate::queue::{Backoff, Delay, Job, JobError};
    pub use crate::tasks::{Schedule, Seeders, TaskError};
    pub use crate::{Api, App, AuthUser, Body, Ctx, Model, Router, StoredFile, Upload, UploadRules, Valid, Validate};
    pub use axum::Json;
    pub use axum::extract::{Path, Query};
    pub use axum::http::StatusCode;
    pub use axum::response::Response;
    pub use serde::{Deserialize, Serialize};
    pub use serde_json::{Value, json};
    pub use tylix_core::{HttpError, OrAbort, abort};
    pub use tylix_db::{Db, Direction, Model as _, ModelQuery, Row, from_row, row};
    pub use tylix_http::{Error, JsonBody, RawBody, RequestInfo};
}
