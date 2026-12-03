//! The original Tylix token format, `"<base64url payload>.<HMAC-SHA256>"`,
//! signed with `AUTH_SECRET` itself: what controllers generated before
//! 1.5 (and the test helper) issue. `requireAuth` still accepts them, as
//! `verifyAccessToken` in `@tylix/auth` does, but only real access tokens:
//! anything carrying a purpose or type, or without an expiry, is refused.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, Mac};
use serde_json::{Map, Value};
use sha2::Sha256;

use crate::encoding::base64url_encode;
use crate::now_seconds;

const MAX_TOKEN_LENGTH: usize = 8192;

fn is_base64url(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

// Buffer.from(text, 'base64url'): lenient about trailing bits.
fn lenient_decode(text: &str) -> Vec<u8> {
    let usable = if text.len() % 4 == 1 {
        &text[..text.len() - 1]
    } else {
        text
    };
    let engine = base64::engine::GeneralPurpose::new(
        &base64::alphabet::URL_SAFE,
        base64::engine::GeneralPurposeConfig::new()
            .with_decode_allow_trailing_bits(true)
            .with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent),
    );
    engine.decode(usable).unwrap_or_default()
}

fn sign(payload: &str, secret: &str) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("any key length");
    mac.update(payload.as_bytes());
    mac.finalize().into_bytes().to_vec()
}

/// `signToken(payload, secret, { expiresInSeconds })` (for tests and
/// tools; new code uses [`crate::TokenSigner`]).
pub fn sign_legacy_token(mut payload: Map<String, Value>, secret: &str, expires_in: Option<i64>) -> String {
    if let Some(seconds) = expires_in {
        payload.insert("exp".into(), Value::from(now_seconds() + seconds));
    }
    let body = base64url_encode(Value::Object(payload).to_string());
    let signature = base64url_encode(sign(&body, secret));
    format!("{body}.{signature}")
}

/// `verifyToken` + the access-token checks of `verifyAccessToken`. The
/// error is the message `requireAuth` answers with.
pub fn verify_legacy_access_token(token: &str, secret: &str) -> Result<Map<String, Value>, &'static str> {
    if token.len() > MAX_TOKEN_LENGTH {
        return Err("Malformed token");
    }
    let parts: Vec<&str> = token.split('.').collect();
    let [payload, signature] = parts[..] else {
        return Err("Malformed token");
    };
    if !is_base64url(payload) || !is_base64url(signature) {
        return Err("Malformed token");
    }
    let given = lenient_decode(signature);
    if URL_SAFE_NO_PAD.encode(&given) != signature {
        return Err("Malformed token");
    }
    let expected = sign(payload, secret);
    if given.len() != expected.len()
        || !bool::from(subtle::ConstantTimeEq::ct_eq(given.as_slice(), expected.as_slice()))
    {
        return Err("Invalid signature");
    }
    let text = String::from_utf8_lossy(&lenient_decode(payload)).into_owned();
    let Ok(Value::Object(claims)) = serde_json::from_str::<Value>(&text) else {
        return Err("Invalid payload");
    };
    match claims.get("exp") {
        None | Some(Value::Null) => {}
        Some(exp) => match exp.as_f64() {
            Some(e) if (now_seconds() as f64) < e => {}
            _ => return Err("Token expired"),
        },
    }
    let set = |k: &str| claims.get(k).is_some_and(|v| !v.is_null());
    if set("purpose") || set("typ") {
        return Err("Wrong token type");
    }
    if !claims.get("exp").and_then(Value::as_f64).is_some_and(f64::is_finite) {
        return Err("Token has no expiry");
    }
    Ok(claims)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SECRET: &str = "legacy-secret-for-tests-0123456789abcdef";

    fn claims(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn accepts_access_tokens_only() {
        let ok = sign_legacy_token(claims(json!({ "userId": 7 })), SECRET, Some(60));
        assert_eq!(verify_legacy_access_token(&ok, SECRET).unwrap()["userId"], json!(7));
        assert_eq!(
            verify_legacy_access_token(&ok, "another-secret"),
            Err("Invalid signature")
        );
        let forever = sign_legacy_token(claims(json!({ "userId": 7 })), SECRET, None);
        assert_eq!(verify_legacy_access_token(&forever, SECRET), Err("Token has no expiry"));
        let purpose = sign_legacy_token(claims(json!({ "userId": 7, "purpose": "verify" })), SECRET, Some(60));
        assert_eq!(verify_legacy_access_token(&purpose, SECRET), Err("Wrong token type"));
        let old = sign_legacy_token(claims(json!({ "userId": 7, "exp": 1 })), SECRET, None);
        assert_eq!(verify_legacy_access_token(&old, SECRET), Err("Token expired"));
        assert_eq!(verify_legacy_access_token("a.b.c", SECRET), Err("Malformed token"));
        assert_eq!(verify_legacy_access_token("a+b.c", SECRET), Err("Malformed token"));
    }
}
