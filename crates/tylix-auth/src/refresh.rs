//! Refresh tokens, as `@tylix/auth`'s `createAuth` issues them.
//!
//! The cookie holds `"<sessionId>.<secret>"`. The database never sees the
//! secret: it keeps base64url(HMAC-SHA256(key `refresh`, cookie value)) in
//! `auth_sessions.token_hash`, and the previous one in `prev_token_hash`
//! for the 30-second grace a second tab gets during rotation.

use hmac::{Hmac, Mac};
use sha2::Sha256;
use subtle::ConstantTimeEq;

use crate::encoding::{base64url_encode, random_token};
use crate::keyring::Keyring;

/// How long a just-rotated refresh token still works (a parallel refresh
/// from another tab), as on the Node side.
pub const ROTATION_GRACE_SECONDS: u64 = 30;

/// Which stored hash a presented refresh token matches.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefreshMatch {
    /// The live token: rotate it.
    Current,
    /// The one before the last rotation: fine within the grace period,
    /// token theft after it (revoke the session).
    Previous,
    None,
}

/// The hash stored for a refresh cookie value, with secret `index`.
pub fn hash_refresh_token(keyring: &Keyring, cookie_value: &str, index: usize) -> String {
    let key = keyring.hmac_key("refresh", index);
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(&key).expect("HMAC key");
    mac.update(cookie_value.as_bytes());
    base64url_encode(mac.finalize().into_bytes())
}

/// Splits a cookie value into (session id, secret).
pub fn parse_refresh_cookie(value: &str) -> Option<(&str, &str)> {
    let (id, secret) = value.split_once('.')?;
    (!id.is_empty() && !secret.is_empty()).then_some((id, secret))
}

/// A new cookie value for `session_id` and the hash to store for it.
pub fn new_refresh_token(keyring: &Keyring, session_id: &str) -> (String, String) {
    let value = format!("{session_id}.{}", random_token(32));
    let hash = hash_refresh_token(keyring, &value, 0);
    (value, hash)
}

/// Compares a presented cookie value with a session's stored hashes, in
/// constant time, trying every secret so rotating `AUTH_SECRET` keeps
/// sessions alive.
pub fn match_refresh_token(
    keyring: &Keyring,
    cookie_value: &str,
    token_hash: Option<&str>,
    prev_token_hash: Option<&str>,
) -> RefreshMatch {
    let eq = |a: &str, b: Option<&str>| b.is_some_and(|b| bool::from(a.as_bytes().ct_eq(b.as_bytes())));
    for index in 0..keyring.len() {
        let hash = hash_refresh_token(keyring, cookie_value, index);
        if eq(&hash, token_hash) {
            return RefreshMatch::Current;
        }
        if eq(&hash, prev_token_hash) {
            return RefreshMatch::Previous;
        }
    }
    RefreshMatch::None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn issue_and_match() {
        let ring = Keyring::new(["k".repeat(40)]).unwrap();
        let (value, hash) = new_refresh_token(&ring, "rs_1");
        assert_eq!(parse_refresh_cookie(&value).map(|(id, _)| id), Some("rs_1"));
        assert_eq!(
            match_refresh_token(&ring, &value, Some(&hash), None),
            RefreshMatch::Current
        );
        assert_eq!(
            match_refresh_token(&ring, &value, Some("x"), Some(&hash)),
            RefreshMatch::Previous
        );
        assert_eq!(
            match_refresh_token(&ring, "rs_1.nope", Some(&hash), None),
            RefreshMatch::None
        );
        assert_eq!(parse_refresh_cookie("nodot"), None);

        // Rotating AUTH_SECRET keeps the session.
        let rotated = Keyring::new(["n".repeat(40), "k".repeat(40)]).unwrap();
        assert_eq!(
            match_refresh_token(&rotated, &value, Some(&hash), None),
            RefreshMatch::Current
        );
    }
}
