//! Authenticated encryption for small values handed to the browser (the
//! OAuth state cookie), as `createSealer` in `@tylix/auth` makes them:
//!
//! ```text
//! v1.<kid>.<iv>.<ciphertext>
//! ```
//!
//! AES-256-GCM with a key per purpose (`seal:<purpose>`), the purpose bound
//! in as additional data, and an optional expiry sealed inside
//! (`{"v": value, "exp": seconds}`). A value sealed by one backend opens on
//! the other.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use serde_json::{Map, Value};

use crate::encoding::{base64url_decode, base64url_encode, random_bytes};
use crate::{Keyring, now_seconds};

/// Seals and opens values with the app's keyring.
#[derive(Debug, Clone)]
pub struct Sealer {
    keyring: Keyring,
}

impl Sealer {
    pub fn new(keyring: Keyring) -> Self {
        Self { keyring }
    }

    /// Seals `value` for `purpose`, readable for `expires_in` seconds (or
    /// for good).
    pub fn seal(&self, value: &Value, purpose: &str, expires_in: Option<i64>) -> String {
        let mut body = Map::new();
        body.insert("v".into(), value.clone());
        if let Some(seconds) = expires_in {
            body.insert("exp".into(), Value::from(now_seconds() + seconds));
        }
        let iv = random_bytes(12);
        let key = self.keyring.aes_key(&format!("seal:{purpose}"), 0);
        let cipher = Aes256Gcm::new_from_slice(&key).expect("a 32-byte key");
        let plaintext = Value::Object(body).to_string();
        let ciphertext = cipher
            .encrypt(
                Nonce::from_slice(&iv),
                Payload {
                    msg: plaintext.as_bytes(),
                    aad: purpose.as_bytes(),
                },
            )
            .expect("AES-GCM encryption");
        format!(
            "v1.{}.{}.{}",
            self.keyring.kid(0),
            base64url_encode(&iv),
            base64url_encode(&ciphertext)
        )
    }

    /// The value, or `None` for anything forged, altered, expired, sealed
    /// for another purpose or with an unknown key.
    pub fn unseal(&self, sealed: &str, purpose: &str) -> Option<Value> {
        if sealed.len() > 16384 {
            return None;
        }
        let parts: Vec<&str> = sealed.split('.').collect();
        if parts.len() != 4 || parts[0] != "v1" {
            return None;
        }
        let index = self.keyring.index_of_kid(parts[1])?;
        let iv = base64url_decode(parts[2])?;
        if iv.len() != 12 {
            return None;
        }
        let ciphertext = base64url_decode(parts[3])?;
        let key = self.keyring.aes_key(&format!("seal:{purpose}"), index);
        let cipher = Aes256Gcm::new_from_slice(&key).ok()?;
        let plaintext = cipher
            .decrypt(
                Nonce::from_slice(&iv),
                Payload {
                    msg: &ciphertext,
                    aad: purpose.as_bytes(),
                },
            )
            .ok()?;
        let body: Value = serde_json::from_slice(&plaintext).ok()?;
        if let Some(exp) = body.get("exp").filter(|e| !e.is_null())
            && exp.as_f64().is_none_or(|e| now_seconds() as f64 >= e)
        {
            return None;
        }
        body.get("v").cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn round_trips_and_refuses_tampering() {
        let sealer = Sealer::new(Keyring::new(["a-test-secret-that-is-long-enough-123456"]).unwrap());
        let sealed = sealer.seal(&json!({ "s": "state" }), "oauth-state", Some(600));
        assert_eq!(sealer.unseal(&sealed, "oauth-state"), Some(json!({ "s": "state" })));
        assert_eq!(sealer.unseal(&sealed, "other"), None, "purpose is bound in");
        let mut forged = sealed.clone();
        forged.pop();
        forged.push(if sealed.ends_with('A') { 'B' } else { 'A' });
        assert_eq!(sealer.unseal(&forged, "oauth-state"), None);
        let expired = sealer.seal(&json!(1), "p", Some(-1));
        assert_eq!(sealer.unseal(&expired, "p"), None);
        let other = Sealer::new(Keyring::new(["another-secret-that-is-long-enough-xyz"]).unwrap());
        assert_eq!(other.unseal(&sealed, "oauth-state"), None);
    }
}
