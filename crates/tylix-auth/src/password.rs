//! Password hashing, compatible with `@tylix/auth`'s `hashPassword` /
//! `verifyPassword` / `needsRehash`.
//!
//! Format: `scrypt$<N>$<r>$<p>$<salt>$<key>`. The salt is 16 random bytes
//! written as hex, and scrypt is given that **hex text** as its salt (its
//! ASCII bytes), not the bytes it encodes; that is what Node does with a
//! string salt, and every stored hash depends on it. Input is NFC
//! normalized first. Hashes from before 2.0 (`salt:key`, Node's default
//! scrypt settings) still verify, and [`needs_rehash`] is true for them.
//!
//! scrypt with these settings takes ~32 MiB and tens of milliseconds:
//! call these from a blocking thread (`tokio::task::spawn_blocking`), never
//! directly on an async executor.

use std::sync::OnceLock;

use subtle::ConstantTimeEq;
use unicode_normalization::UnicodeNormalization;

use crate::encoding::random_bytes;

const KEY_LENGTH: usize = 64;
const PREFIX: &str = "scrypt";
/// N = 2^15, r = 8, p = 3: about 32 MiB per hash (OWASP).
const LOG_COST: u8 = 15;
const BLOCK_SIZE: u32 = 8;
const PARALLELISM: u32 = 3;

// Limits when reading parameters back, so a corrupted or tampered row
// can't make a login allocate gigabytes.
const MAX_LOG_COST: u8 = 20;
const MAX_BLOCK_SIZE: u32 = 32;
const MAX_PARALLELISM: u32 = 16;
const MAX_KEY_LENGTH: usize = 128;

/// Longer passwords are refused: hashing megabytes is a cheap way to burn
/// CPU, and no real password is this long.
pub const MAX_PASSWORD_BYTES: usize = 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PasswordError {
    Empty,
    TooLong,
}

impl std::fmt::Display for PasswordError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Empty => f.write_str("hash_password needs a non-empty password."),
            Self::TooLong => write!(f, "Passwords are limited to {MAX_PASSWORD_BYTES} bytes."),
        }
    }
}

impl std::error::Error for PasswordError {}

struct Parsed {
    log_n: u8,
    r: u32,
    p: u32,
    salt: String,
    key: Vec<u8>,
}

fn derive(password: &str, salt: &str, log_n: u8, r: u32, p: u32, len: usize) -> Option<Vec<u8>> {
    // Params' own length only matters for PHC strings; the output buffer
    // decides how much is derived, so clamp it into the accepted range.
    let params = scrypt::Params::new(log_n, r, p, len.clamp(10, 64)).ok()?;
    let mut out = vec![0u8; len];
    scrypt::scrypt(password.as_bytes(), salt.as_bytes(), &params, &mut out).ok()?;
    Some(out)
}

/// Hashes a password for storage.
pub fn hash_password(password: &str) -> Result<String, PasswordError> {
    if password.is_empty() {
        return Err(PasswordError::Empty);
    }
    if password.len() > MAX_PASSWORD_BYTES {
        return Err(PasswordError::TooLong);
    }
    let salt = hex::encode(random_bytes(16));
    let normalized: String = password.nfc().collect();
    let key = derive(&normalized, &salt, LOG_COST, BLOCK_SIZE, PARALLELISM, KEY_LENGTH)
        .expect("fixed scrypt parameters are valid");
    Ok(format!(
        "{PREFIX}${}${BLOCK_SIZE}${PARALLELISM}${salt}${}",
        1u32 << LOG_COST,
        hex::encode(key)
    ))
}

fn is_hex(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_hexdigit())
}

fn parse_current(stored: &str) -> Option<Parsed> {
    let parts: Vec<&str> = stored.split('$').collect();
    let [_, n, r, p, salt, key] = parts[..] else {
        return None;
    };
    // JS Number() accepts things like "32768.0"; real hashes only ever have
    // plain integers, and refusing the rest is the safer side.
    let n: u64 = n.parse().ok()?;
    let r: u32 = r.parse().ok()?;
    let p: u32 = p.parse().ok()?;
    if !(16..=128).contains(&salt.len()) || !is_hex(salt) || !is_hex(key) {
        return None;
    }
    if n < 2 || !n.is_power_of_two() || n > 1 << MAX_LOG_COST {
        return None;
    }
    if !(1..=MAX_BLOCK_SIZE).contains(&r) || !(1..=MAX_PARALLELISM).contains(&p) {
        return None;
    }
    // Node's Buffer.from(hex) stops at the first odd nibble; real keys are even length.
    let key = hex::decode(key).ok()?;
    if !(16..=MAX_KEY_LENGTH).contains(&key.len()) {
        return None;
    }
    Some(Parsed {
        log_n: n.trailing_zeros() as u8,
        r,
        p,
        salt: salt.to_owned(),
        key,
    })
}

fn matches(password: &str, parsed: &Parsed) -> bool {
    derive(
        password,
        &parsed.salt,
        parsed.log_n,
        parsed.r,
        parsed.p,
        parsed.key.len(),
    )
    .is_some_and(|derived| bool::from(derived.ct_eq(&parsed.key)))
}

fn verify_current(password: &str, stored: &str) -> bool {
    let Some(parsed) = parse_current(stored) else {
        return false;
    };
    let normalized: String = password.nfc().collect();
    if matches(&normalized, &parsed) {
        return true;
    }
    // Hashes made before normalization was added used the raw input.
    normalized != password && matches(password, &parsed)
}

fn verify_legacy(password: &str, stored: &str) -> bool {
    let mut parts = stored.split(':');
    let (Some(salt), Some(key), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    if salt.is_empty() || !is_hex(key) {
        return false;
    }
    let Ok(key) = hex::decode(key) else { return false };
    if key.len() != KEY_LENGTH {
        return false;
    }
    // Node's scrypt defaults: N = 16384, r = 8, p = 1.
    derive(password, salt, 14, 8, 1, KEY_LENGTH).is_some_and(|derived| bool::from(derived.ct_eq(&key)))
}

/// A real hash of a random password, made once: verifying against it
/// costs what a real verification costs.
fn dummy_hash() -> &'static str {
    static DUMMY: OnceLock<String> = OnceLock::new();
    DUMMY.get_or_init(|| hash_password(&hex::encode(random_bytes(24))).expect("dummy hash"))
}

/// Checks a password against a stored hash.
///
/// Pass `None` when the account doesn't exist: the same scrypt work is
/// still done, against a dummy hash, so response times don't reveal which
/// emails are registered.
pub fn verify_password(password: &str, stored: Option<&str>) -> bool {
    let stored = stored.filter(|s| !s.is_empty());
    let Some(stored) = stored.filter(|_| !password.is_empty() && password.len() <= MAX_PASSWORD_BYTES) else {
        verify_current(&hex::encode(random_bytes(12)), dummy_hash());
        return false;
    };
    if stored.starts_with("scrypt$") {
        verify_current(password, stored)
    } else {
        verify_legacy(password, stored)
    }
}

/// True when a stored hash uses an old format or weaker settings than
/// [`hash_password`] does now. Check it after a successful login and store
/// a fresh hash when it says so.
pub fn needs_rehash(stored: &str) -> bool {
    if !stored.starts_with("scrypt$") {
        return true;
    }
    let Some(parsed) = parse_current(stored) else {
        return true;
    };
    parsed.log_n < LOG_COST || parsed.r < BLOCK_SIZE || parsed.p < PARALLELISM || parsed.key.len() < KEY_LENGTH
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_then_verify() {
        let hash = hash_password("correct horse").unwrap();
        assert!(hash.starts_with("scrypt$32768$8$3$"));
        assert!(verify_password("correct horse", Some(&hash)));
        assert!(!verify_password("wrong horse", Some(&hash)));
        assert!(!needs_rehash(&hash));
    }

    #[test]
    fn refuses_bad_input() {
        assert_eq!(hash_password(""), Err(PasswordError::Empty));
        assert_eq!(hash_password(&"x".repeat(1025)), Err(PasswordError::TooLong));
        assert!(!verify_password("x", None));
        assert!(!verify_password("x", Some("")));
        assert!(!verify_password("x", Some("scrypt$3$8$3$00$00")), "tampered parameters");
        assert!(
            !verify_password(
                "x",
                Some(&format!(
                    "scrypt${}$8$3${}${}",
                    1u64 << 30,
                    "a".repeat(32),
                    "b".repeat(128)
                ))
            ),
            "too costly"
        );
        assert!(needs_rehash("salt:key"));
    }
}
