//! Tylix authentication for the Rust backend.
//!
//! Byte-compatible with `@tylix/auth` (the Node backend): a password hashed
//! by one verifies in the other, a token signed by one verifies in the
//! other, and a refresh cookie issued by one is recognised by the other. So
//! an app can move between backends without signing anyone out or locking
//! anyone out. `contract/auth/vectors.json` (generated from the JS code) is
//! the proof; `tests/contract.rs` runs it.
//!
//! - [`password`]: scrypt hashes (`scrypt$N$r$p$salt$key`, and legacy `salt:key`)
//! - [`Keyring`]: per-purpose keys derived from `AUTH_SECRET` (several during rotation)
//! - [`TokenSigner`]: HS256 JWTs with a type bound into header and key
//! - [`refresh`]: refresh cookie values and the hashes stored for them
//! - [`cookies`]: cookie names and paths shared with the Node backend
//! - [`Sealer`]: AES-256-GCM sealed values (the OAuth state cookie)
//! - [`legacy`]: two-part tokens of controllers made before 1.5
//! - [`breach`]: the Have I Been Pwned range check's hash split
//! - [`mfa`]: TOTP codes for authenticator apps, and one-time recovery codes
//! - [`passkey`]: WebAuthn registrations and logins (ES256, RS256)
//! - [`id_token`]: OpenID Connect ID tokens, and Apple's client secret

pub mod breach;
mod cbor;
pub mod cookies;
mod encoding;
pub mod id_token;
mod keyring;
pub mod legacy;
pub mod mfa;
pub mod passkey;
pub mod password;
pub mod refresh;
mod seal;
mod token;

pub use encoding::{base64url_decode, base64url_encode, random_hex, random_token};
pub use keyring::{Keyring, KeyringError, MIN_SECRET_LENGTH, derive_key_bytes, parse_duration};
pub use seal::Sealer;
pub use token::{SignOptions, TokenError, TokenSigner, VerifyOptions};

/// Seconds since the Unix epoch, as the JS side counts them.
pub fn now_seconds() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}
