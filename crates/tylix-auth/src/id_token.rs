//! ID tokens (OpenID Connect), as `oauth/idToken.js` of `@tylix/auth`
//! checks them: RS256 or ES256 with the provider's published keys, for this
//! app, this sign-in and now.

use base64::Engine;
use ring::rand::SystemRandom;
use ring::signature::{
    ECDSA_P256_SHA256_FIXED, ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, RSA_PKCS1_2048_8192_SHA256,
    RsaPublicKeyComponents, UnparsedPublicKey,
};
use serde_json::{Map, Value, json};
use subtle::ConstantTimeEq;

use crate::{base64url_decode, base64url_encode};

const CLOCK_SKEW_SECONDS: f64 = 60.0;

/// Who an ID token must be from and for; `now` in seconds.
#[derive(Debug, Clone)]
pub struct Expected<'a> {
    pub issuer: &'a str,
    pub client_id: &'a str,
    pub nonce: &'a str,
    pub now: i64,
}

fn part(encoded: &str) -> Option<Map<String, Value>> {
    match serde_json::from_slice(&base64url_decode(encoded)?).ok()? {
        Value::Object(object) => Some(object),
        _ => None,
    }
}

/// The key of a JWKS (`keys`) that a token names, or `None`.
pub fn key_for<'a>(keys: &'a [Value], token: &str) -> Option<&'a Value> {
    let header = part(token.split('.').next()?)?;
    let alg = header.get("alg")?.as_str()?;
    let kty = match alg {
        "RS256" => "RSA",
        "ES256" => "EC",
        _ => return None,
    };
    let mut usable = keys.iter().filter(|k| {
        k["kty"] == kty && k.get("use").is_none_or(|v| v == "sig") && k.get("alg").is_none_or(|v| v == alg)
    });
    match header.get("kid") {
        Some(kid) => usable.find(|k| k.get("kid") == Some(kid)),
        None => usable.next().filter(|_| usable.next().is_none()),
    }
}

fn valid_signature(alg: &str, jwk: &Value, message: &[u8], signature: &[u8]) -> bool {
    let number = |name: &str| jwk[name].as_str().and_then(base64url_decode).unwrap_or_default();
    if alg == "RS256" {
        let (n, e) = (number("n"), number("e"));
        return RsaPublicKeyComponents { n, e }
            .verify(&RSA_PKCS1_2048_8192_SHA256, message, signature)
            .is_ok();
    }
    let (x, y) = (number("x"), number("y"));
    jwk["crv"] == "P-256"
        && x.len() == 32
        && y.len() == 32
        && UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, [&[4], &x[..], &y[..]].concat())
            .verify(message, signature)
            .is_ok()
}

/// The token's claims, or why it was refused.
pub fn verify(token: &str, keys: &[Value], expected: &Expected) -> Result<Map<String, Value>, &'static str> {
    let parts: Vec<&str> = token.split('.').collect();
    let [head, body, signature] = parts[..] else {
        return Err("malformed");
    };
    if token.len() > 16384 {
        return Err("malformed");
    }
    let (Some(header), Some(claims), Some(signature)) = (part(head), part(body), base64url_decode(signature)) else {
        return Err("malformed");
    };
    // Only these two: never "none", never HS256 with a public key as secret.
    let alg = header.get("alg").and_then(Value::as_str).unwrap_or_default();
    if !matches!(alg, "RS256" | "ES256") || header.contains_key("crit") {
        return Err("unsupported_algorithm");
    }
    let jwk = key_for(keys, token).ok_or("unknown_key")?;
    if !valid_signature(alg, jwk, format!("{head}.{body}").as_bytes(), &signature) {
        return Err("bad_signature");
    }
    let text = |name: &str| claims.get(name).and_then(Value::as_str);
    if text("iss") != Some(expected.issuer) {
        return Err("wrong_issuer");
    }
    let (for_us, several) = match claims.get("aud") {
        Some(Value::Array(list)) => (list.iter().any(|a| a == expected.client_id), list.len() > 1),
        other => (other.is_some_and(|a| a == expected.client_id), false),
    };
    if !for_us || ((several || claims.contains_key("azp")) && text("azp") != Some(expected.client_id)) {
        return Err("wrong_audience");
    }
    let seconds = |name: &str| claims.get(name).and_then(Value::as_f64);
    let now = expected.now as f64;
    if seconds("exp").is_none_or(|exp| now >= exp + CLOCK_SKEW_SECONDS) {
        return Err("expired");
    }
    if seconds("iat").is_none_or(|iat| iat > now + CLOCK_SKEW_SECONDS) {
        return Err("not_yet_valid");
    }
    if !text("nonce").is_some_and(|n| bool::from(n.as_bytes().ct_eq(expected.nonce.as_bytes()))) {
        return Err("wrong_nonce");
    }
    if text("sub").is_none_or(str::is_empty) {
        return Err("malformed");
    }
    Ok(claims)
}

/// A JWT signed with a PKCS #8 P-256 key (PEM, `\n` allowed for its line
/// ends): Apple's client secret. `None` when the key can't be read.
pub fn sign_es256(claims: &Value, private_key: &str, key_id: &str) -> Option<String> {
    let base64: String = private_key
        .replace("\\n", "\n")
        .lines()
        .filter(|line| !line.starts_with("-----"))
        .flat_map(str::chars)
        .filter(|c| !c.is_whitespace())
        .collect();
    let der = base64::engine::general_purpose::STANDARD.decode(base64).ok()?;
    let random = SystemRandom::new();
    let key = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &der, &random).ok()?;
    let header = json!({ "alg": "ES256", "kid": key_id });
    let body = format!(
        "{}.{}",
        base64url_encode(header.to_string()),
        base64url_encode(claims.to_string())
    );
    let signature = key.sign(&random, body.as_bytes()).ok()?;
    Some(format!("{body}.{}", base64url_encode(signature)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::KeyPair;

    #[test]
    fn signs_what_it_verifies() {
        let random = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &random).unwrap();
        let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &random).unwrap();
        let point = pair.public_key().as_ref();
        let text = base64::engine::general_purpose::STANDARD.encode(pkcs8.as_ref());
        let pem = format!("-----BEGIN PRIVATE KEY-----\\n{text}\\n-----END PRIVATE KEY-----\\n");
        let claims = json!({ "iss": "team", "aud": "apple", "sub": "app", "iat": 100, "exp": 400, "nonce": "n" });
        let token = sign_es256(&claims, &pem, "key-1").unwrap();
        let jwk = json!({ "kty": "EC", "crv": "P-256", "kid": "key-1", "x": base64url_encode(&point[1..33]), "y": base64url_encode(&point[33..]) });
        let expected = Expected {
            issuer: "team",
            client_id: "apple",
            nonce: "n",
            now: 100,
        };
        assert_eq!(Value::Object(verify(&token, &[jwk], &expected).unwrap()), claims);
        assert!(sign_es256(&claims, "not a key", "k").is_none());
    }

    // Apple's .p8 files name the curve inside the key too (a test key).
    #[test]
    fn reads_a_key_as_apple_writes_it() {
        let pem = include_str!("../tests/apple-p8.pem");
        assert!(sign_es256(&json!({}), pem, "k").is_some());
    }
}
