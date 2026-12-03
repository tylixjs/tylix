use hkdf::Hkdf;
use sha2::Sha256;

use crate::encoding::base64url_encode;

/// Shorter secrets are refused in production (and warned about by the JS
/// side in development).
pub const MIN_SECRET_LENGTH: usize = 32;

const HKDF_SALT: &[u8] = b"tylix-auth/v2";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyringError {
    /// No secret at all.
    Empty,
    /// A secret shorter than [`MIN_SECRET_LENGTH`] characters.
    TooShort { length: usize },
}

impl std::fmt::Display for KeyringError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Empty => {
                f.write_str("tylix-auth needs a secret: set AUTH_SECRET. Generate one with: openssl rand -base64 48")
            }
            Self::TooShort { length } => write!(
                f,
                "An auth secret is only {length} characters; use at least {MIN_SECRET_LENGTH} random characters (openssl rand -base64 48)."
            ),
        }
    }
}

impl std::error::Error for KeyringError {}

/// The app's secrets, and every key derived from them.
///
/// One secret, or several during rotation: the first signs, all of them
/// verify. To rotate, put the new secret first and keep the old one until
/// the longest-lived token signed with it has expired.
///
/// Each purpose gets its own key (HKDF-SHA256, salt `tylix-auth/v2`, info
/// `tylix-auth:hmac:<purpose>`), so a token made for one purpose can never
/// pass as another even if a type check is forgotten.
#[derive(Clone)]
pub struct Keyring {
    secrets: Vec<String>,
    kids: Vec<String>,
}

impl std::fmt::Debug for Keyring {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never print the secrets.
        f.debug_struct("Keyring").field("kids", &self.kids).finish()
    }
}

impl Keyring {
    /// Accepts secrets of any length (development). Use [`Keyring::strict`]
    /// in production.
    pub fn new<S: Into<String>>(secrets: impl IntoIterator<Item = S>) -> Result<Self, KeyringError> {
        let secrets: Vec<String> = secrets.into_iter().map(Into::into).filter(|s| !s.is_empty()).collect();
        if secrets.is_empty() {
            return Err(KeyringError::Empty);
        }
        let kids = secrets
            .iter()
            .map(|s| base64url_encode(derive_key_bytes(s, "tylix-auth:kid", 9)))
            .collect();
        Ok(Self { secrets, kids })
    }

    /// Like [`Keyring::new`], but refuses secrets shorter than
    /// [`MIN_SECRET_LENGTH`] characters, as `@tylix/auth` does in production.
    pub fn strict<S: Into<String>>(secrets: impl IntoIterator<Item = S>) -> Result<Self, KeyringError> {
        let ring = Self::new(secrets)?;
        if let Some(short) = ring.secrets.iter().find(|s| s.chars().count() < MIN_SECRET_LENGTH) {
            return Err(KeyringError::TooShort {
                length: short.chars().count(),
            });
        }
        Ok(ring)
    }

    /// Reads `AUTH_SECRET`; several secrets are separated by commas.
    pub fn from_env() -> Result<Self, KeyringError> {
        let raw = std::env::var("AUTH_SECRET").unwrap_or_default();
        Self::new(raw.split(',').map(str::trim).map(str::to_owned))
    }

    /// How many secrets there are (1 outside rotation).
    pub fn len(&self) -> usize {
        self.secrets.len()
    }

    /// Never true: a keyring always has at least one secret.
    pub fn is_empty(&self) -> bool {
        self.secrets.is_empty()
    }

    /// The key id of secret `index`: says which secret signed a token
    /// without revealing anything about it.
    pub fn kid(&self, index: usize) -> &str {
        &self.kids[index]
    }

    /// Which secret has this key id.
    pub fn index_of_kid(&self, kid: &str) -> Option<usize> {
        self.kids.iter().position(|k| k == kid)
    }

    /// The 32-byte AES-256 key for `purpose` from secret `index` (info
    /// `tylix-auth:aes:<purpose>`, as `keyring.aes()` in `@tylix/auth`).
    pub fn aes_key(&self, purpose: &str, index: usize) -> [u8; 32] {
        let bytes = derive_key_bytes(&self.secrets[index], &format!("tylix-auth:aes:{purpose}"), 32);
        let mut key = [0u8; 32];
        key.copy_from_slice(&bytes);
        key
    }

    /// The first secret as written (legacy two-part tokens are signed with
    /// it directly).
    pub fn primary_secret(&self) -> &str {
        &self.secrets[0]
    }

    /// The 32-byte HMAC key for `purpose` from secret `index`
    /// (`jwt:access`, `jwt:email-verify`, `refresh`, ...).
    pub fn hmac_key(&self, purpose: &str, index: usize) -> [u8; 32] {
        let bytes = derive_key_bytes(&self.secrets[index], &format!("tylix-auth:hmac:{purpose}"), 32);
        let mut key = [0u8; 32];
        key.copy_from_slice(&bytes);
        key
    }
}

/// HKDF-SHA256(secret, salt `tylix-auth/v2`, info) -> `length` bytes. The
/// JS side's `deriveKeyBytes`.
pub fn derive_key_bytes(secret: &str, info: &str, length: usize) -> Vec<u8> {
    let hk = Hkdf::<Sha256>::new(Some(HKDF_SALT), secret.as_bytes());
    let mut out = vec![0u8; length];
    // Only fails for lengths over 255 * 32 bytes, which no caller asks for.
    hk.expand(info.as_bytes(), &mut out).expect("HKDF output length");
    out
}

/// `900`, `"900"`, `"15m"`, `"12h"`, `"30d"`, `"2w"` -> seconds, like the
/// JS `toSeconds`. `None` for anything else, zero included.
pub fn parse_duration(text: &str) -> Option<u64> {
    let text = text.trim();
    let split = text.find(|c: char| !c.is_ascii_digit()).unwrap_or(text.len());
    let (digits, unit) = text.split_at(split);
    let value: u64 = digits.parse().ok()?;
    let unit = match unit.trim() {
        "" | "s" => 1,
        "m" => 60,
        "h" => 3600,
        "d" => 86_400,
        "w" => 604_800,
        _ => return None,
    };
    (value > 0).then(|| value.checked_mul(unit)).flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn durations() {
        assert_eq!(parse_duration("900"), Some(900));
        assert_eq!(parse_duration("15m"), Some(900));
        assert_eq!(parse_duration(" 2 w "), Some(1_209_600));
        assert_eq!(parse_duration("0"), None);
        assert_eq!(parse_duration("1y"), None);
        assert_eq!(parse_duration("-5"), None);
    }

    #[test]
    fn secrets() {
        assert_eq!(Keyring::new(Vec::<String>::new()).unwrap_err(), KeyringError::Empty);
        assert_eq!(Keyring::new(["", ""]).unwrap_err(), KeyringError::Empty);
        assert!(Keyring::new(["short"]).is_ok());
        assert_eq!(
            Keyring::strict(["short"]).unwrap_err(),
            KeyringError::TooShort { length: 5 }
        );
        let ring = Keyring::new(["a".repeat(40), "b".repeat(40)]).unwrap();
        assert_eq!(ring.len(), 2);
        assert_eq!(ring.index_of_kid(ring.kid(1)), Some(1));
        assert!(!format!("{ring:?}").contains("aaaa"), "Debug must not print secrets");
    }
}
