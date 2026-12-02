//! Tylix core: what every Tylix Rust crate shares with the Node packages.
//!
//! - [`env`]: `.env` files, read the way `@tylix/shared`'s `loadEnv` reads
//!   them (same files, same precedence, same syntax).
//! - [`HttpError`] and [`abort!`]: an error that already knows its HTTP
//!   status, like `abort()` in `@tylix/core`.
//! - [`describe_status`]: the title and message an error page shows for a
//!   status, the same text the Node server uses.
//! - [`time`]: milliseconds and `toISOString()` text, as the ORM stores times.

pub mod env;
mod error;
mod status;
pub mod time;

pub use env::Env;
pub use error::HttpError;
pub use status::{describe_status, status_message, status_text};
