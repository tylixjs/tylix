//! The auth contract: contract/auth/vectors.json, generated from
//! `@tylix/auth` by scripts/auth-vectors.mjs. Every case must behave
//! exactly as it does on the Node backend.

use serde_json::Value;
use tylix_auth::cookies::{ACCESS_TOKEN_COOKIE, ACCESS_TOKEN_PATH, REFRESH_TOKEN_COOKIE, REFRESH_TOKEN_PATH};
use tylix_auth::password::verify_password;
use tylix_auth::refresh::{RefreshMatch, hash_refresh_token, match_refresh_token};
use tylix_auth::{Keyring, TokenSigner, VerifyOptions, base64url_encode};

fn vectors() -> Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../contract/auth/vectors.json");
    let text = std::fs::read_to_string(path).unwrap_or_else(|e| panic!("reading {path}: {e}"));
    serde_json::from_str(&text).expect("vectors.json is JSON")
}

fn str_list(value: &Value) -> Vec<String> {
    value
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn contract_version() {
    assert_eq!(
        vectors()["contractVersion"],
        1,
        "a new contract version needs this crate updated"
    );
}

#[test]
fn hkdf_keys() {
    for case in vectors()["hkdf"].as_array().unwrap() {
        assert_eq!(case["salt"], "tylix-auth/v2");
        let secret = case["secret"].as_str().unwrap();
        let info = case["info"].as_str().unwrap();
        let length = case["length"].as_u64().unwrap() as usize;
        let ring = Keyring::new([secret]).unwrap();
        let got = match info.strip_prefix("tylix-auth:hmac:") {
            Some(purpose) => hex::encode(ring.hmac_key(purpose, 0)),
            // The kid is the base64url of these bytes; compare the bytes.
            None => {
                assert_eq!(info, "tylix-auth:kid");
                let kid = tylix_auth::base64url_decode(ring.kid(0)).unwrap();
                assert_eq!(kid.len(), length);
                hex::encode(kid)
            }
        };
        assert_eq!(got, case["hex"].as_str().unwrap(), "HKDF {info}");
    }
}

#[test]
fn key_ids() {
    for case in vectors()["kids"].as_array().unwrap() {
        let ring = Keyring::new([case["secret"].as_str().unwrap()]).unwrap();
        assert_eq!(ring.kid(0), case["kid"].as_str().unwrap());
    }
}

#[test]
fn passwords() {
    for case in vectors()["passwords"].as_array().unwrap() {
        let password = case["password"].as_str().unwrap();
        let hash = case["hash"].as_str().unwrap();
        let expected = case["valid"].as_bool().unwrap();
        assert_eq!(
            verify_password(password, Some(hash)),
            expected,
            "password {password:?} against {hash} ({})",
            case["note"].as_str().unwrap_or("")
        );
    }
}

#[test]
fn tokens() {
    for case in vectors()["jwts"].as_array().unwrap() {
        let ring = Keyring::new(str_list(&case["secrets"])).unwrap();
        let signer = TokenSigner::new(ring);
        let token = case["token"].as_str().unwrap();
        let options = VerifyOptions::of_type(case["type"].as_str().unwrap());
        let label = case["note"].as_str().or(case["error"].as_str()).unwrap_or("valid");
        match signer.verify(token, &options) {
            Ok(payload) => {
                assert!(
                    case["valid"].as_bool().unwrap(),
                    "{label}: accepted a token Node refuses"
                );
                assert_eq!(Value::Object(payload), case["payload"], "{label}: payload");
            }
            Err(error) => {
                assert!(
                    !case["valid"].as_bool().unwrap(),
                    "{label}: refused ({error}) a token Node accepts"
                );
                assert_eq!(error.message(), case["error"].as_str().unwrap(), "{label}: error text");
            }
        }
    }
}

#[test]
fn tokens_signed_here_verify_with_the_same_keys() {
    // Node verifies these the same way, since the keys and the format are
    // what the vectors above prove.
    let secrets = str_list(&vectors()["jwts"][0]["secrets"]);
    let signer = TokenSigner::new(Keyring::new(secrets).unwrap());
    let mut claims = serde_json::Map::new();
    claims.insert("sub".into(), "42".into());
    let token = signer.sign(claims, &tylix_auth::SignOptions::access(60));
    let header: Value =
        serde_json::from_slice(&tylix_auth::base64url_decode(token.split('.').next().unwrap()).unwrap()).unwrap();
    assert_eq!(header["alg"], "HS256");
    assert_eq!(header["typ"], "access+jwt");
    assert_eq!(header["kid"], vectors()["kids"][0]["kid"]);
    assert_eq!(signer.verify(&token, &VerifyOptions::access()).unwrap()["sub"], "42");
}

#[test]
fn refresh_tokens() {
    for case in vectors()["refresh"].as_array().unwrap() {
        let ring = Keyring::new([case["secret"].as_str().unwrap()]).unwrap();
        let cookie = case["cookie"].as_str().unwrap();
        let stored = case["storedHash"].as_str().unwrap();
        assert_eq!(hash_refresh_token(&ring, cookie, 0), stored);
        assert_eq!(
            match_refresh_token(&ring, cookie, Some(stored), None),
            RefreshMatch::Current
        );
        assert_eq!(base64url_encode([0xfb, 0xff]), "-_8", "base64url alphabet");
    }
}

#[test]
fn cookies() {
    let v = vectors();
    assert_eq!(v["cookies"]["access"]["name"], ACCESS_TOKEN_COOKIE);
    assert_eq!(v["cookies"]["access"]["path"], ACCESS_TOKEN_PATH);
    assert_eq!(v["cookies"]["refresh"]["name"], REFRESH_TOKEN_COOKIE);
    assert_eq!(v["cookies"]["refresh"]["path"], REFRESH_TOKEN_PATH);
}
