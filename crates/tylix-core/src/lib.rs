//! Tylix core: what every Tylix Rust crate shares with the Node packages.
//!
//! - [`config`]: `tylix.config` as `tylix build` resolved it.
//! - [`env`]: `.env` files, read the way `@tylix/shared`'s `loadEnv` reads
//!   them (same files, same precedence, same syntax).
//! - [`HttpError`] and [`abort!`]: an error that already knows its HTTP
//!   status, like `abort()` in `@tylix/core`.
//! - [`describe_status`]: the title and message an error page shows for a
//!   status, the same text the Node server uses.
//! - [`metrics`]: counters, gauges and histograms for `/metrics`.
//! - [`trace`]: spans for an OpenTelemetry collector.
//! - [`time`]: milliseconds and `toISOString()` text, as the ORM stores times.

pub mod config;
pub mod env;
mod error;
pub mod metrics;
mod status;
pub mod time;
pub mod trace;

pub use config::AppConfig;
pub use env::Env;
pub use error::{HttpError, OrAbort};
pub use status::{describe_status, status_message, status_text};
