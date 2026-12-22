//! The auth contract: contract/auth/vectors.json, generated from
//! `@tylix/auth` by scripts/auth-vectors.mjs. Every case must behave
//! exactly as it does on the Node backend.

use serde_json::Value;
use tylix_auth::cookies::{ACCESS_TOKEN_COOKIE, ACCESS_TOKEN_PATH, REFRESH_TOKEN_COOKIE, REFRESH_TOKEN_PATH};
use tylix_auth::legacy::verify_legacy_access_token;
use tylix_auth::mfa::{
    TotpAlgorithm, TotpOptions, TotpUri, VerifyTotpOptions, base32_decode, base32_encode, generate_totp, totp_uri,
    verify_recovery_code, verify_totp,
};
use tylix_auth::password::verify_password;
use tylix_auth::refresh::{RefreshMatch, hash_refresh_token, match_refresh_token};
use tylix_auth::{Keyring, Sealer, TokenSigner, VerifyOptions, base64url_encode};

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

#[test]
fn sealed_values() {
    let v = vectors();
    let cases = v["seals"].as_array().expect("seal vectors");
    assert!(!cases.is_empty());
    for case in cases {
        let sealer = Sealer::new(Keyring::new(str_list(&case["secrets"])).unwrap());
        let label = case["note"].as_str().or(case["purpose"].as_str()).unwrap();
        let got = sealer.unseal(case["sealed"].as_str().unwrap(), case["purpose"].as_str().unwrap());
        match &case["value"] {
            Value::Null => assert_eq!(got, None, "{label}: opened a value Node refuses"),
            want => assert_eq!(got.as_ref(), Some(want), "{label}"),
        }
    }
}

#[test]
fn legacy_tokens() {
    let v = vectors();
    let cases = v["legacyTokens"].as_array().expect("legacy token vectors");
    assert!(!cases.is_empty());
    for case in cases {
        let label = case["note"].as_str().or(case["error"].as_str()).unwrap_or("valid");
        let got = verify_legacy_access_token(case["token"].as_str().unwrap(), case["secret"].as_str().unwrap());
        if case["valid"].as_bool().unwrap() {
            assert_eq!(got.map(Value::Object).as_ref(), Ok(&case["payload"]), "{label}");
        } else {
            assert_eq!(got.err(), case["error"].as_str(), "{label}");
        }
    }
}

#[test]
fn totp_codes() {
    let v = vectors();
    let cases = v["totp"].as_array().expect("TOTP vectors");
    assert!(!cases.is_empty());
    for case in cases {
        let options = TotpOptions {
            time_ms: case["time"].as_i64(),
            digits: case["digits"].as_u64().unwrap() as u32,
            period: case["period"].as_u64().unwrap() as u32,
            algorithm: TotpAlgorithm::parse(case["algorithm"].as_str().unwrap()),
        };
        let got = generate_totp(case["secret"].as_str().unwrap(), &options);
        assert_eq!(
            got.as_deref(),
            case["code"].as_str(),
            "{} at {}",
            case["algorithm"],
            case["time"]
        );
    }
}

#[test]
fn totp_verification() {
    for case in vectors()["totpVerify"].as_array().expect("TOTP verify vectors") {
        let label = case["note"].as_str().or(case["code"].as_str()).unwrap();
        let options = VerifyTotpOptions {
            totp: TotpOptions::at(case["time"].as_i64().unwrap()),
            window: case["window"].as_u64().unwrap() as u32,
            last_used_step: case["lastUsedStep"].as_i64(),
        };
        let got = verify_totp(
            case["code"].as_str().unwrap(),
            case["secret"].as_str().unwrap(),
            &options,
        );
        let want = &case["result"];
        assert_eq!(got.valid, want["valid"].as_bool().unwrap(), "{label}: valid");
        assert_eq!(got.replay, want["replay"].as_bool().unwrap_or(false), "{label}: replay");
        assert_eq!(got.step, want["step"].as_i64(), "{label}: step");
    }
}

#[test]
fn base32() {
    let v = vectors();
    for case in v["base32"].as_array().expect("base32 vectors") {
        let raw = hex::decode(case["hex"].as_str().unwrap()).unwrap();
        assert_eq!(base32_encode(&raw), case["base32"].as_str().unwrap());
    }
    for case in v["base32Decoding"].as_array().expect("base32 decoding vectors") {
        let text = case["text"].as_str().unwrap();
        assert_eq!(
            base32_decode(text).map(hex::encode).as_deref(),
            case["hex"].as_str(),
            "decode {text:?}"
        );
    }
}

#[test]
fn totp_uris() {
    for case in vectors()["totpUris"].as_array().expect("otpauth URI vectors") {
        let mut uri = TotpUri::new(
            case["secret"].as_str().unwrap(),
            case["issuer"].as_str().unwrap(),
            case["account"].as_str().unwrap(),
        );
        if let Some(digits) = case["digits"].as_u64() {
            uri.digits = digits as u32;
        }
        if let Some(period) = case["period"].as_u64() {
            uri.period = period as u32;
        }
        if let Some(algorithm) = case["algorithm"].as_str() {
            uri.algorithm = TotpAlgorithm::parse(algorithm);
        }
        assert_eq!(totp_uri(&uri).as_deref(), case["uri"].as_str());
    }
}

#[test]
fn recovery_codes() {
    let v = vectors();
    let cases = v["recovery"].as_array().expect("recovery code vectors");
    assert!(!cases.is_empty());
    for case in cases {
        let code = case["code"].as_str().unwrap();
        let want = usize::try_from(case["index"].as_i64().unwrap()).ok();
        assert_eq!(verify_recovery_code(code, &str_list(&case["hashes"])), want, "{code:?}");
    }
}

#[test]
fn passkeys() {
    use tylix_auth::passkey::{Expected, verify_login, verify_registration};
    let vectors = vectors();
    let passkeys = &vectors["passkeys"];
    for case in passkeys["registrations"].as_array().unwrap() {
        let origins = str_list(&case["expected"]["origins"]);
        let expected = Expected {
            challenge: case["expected"]["challenge"].as_str().unwrap(),
            rp_id: case["expected"]["rpId"].as_str().unwrap(),
            origins: &origins,
        };
        let got = verify_registration(&case["response"], &expected);
        match case["error"].as_str() {
            Some(error) => assert_eq!(got, Err(error), "{}", case["name"]),
            None => {
                let got = got.unwrap_or_else(|e| panic!("{}: {e}", case["name"]));
                let want = &case["credential"];
                assert_eq!(want["id"], got.id);
                assert_eq!(want["publicKey"], got.public_key);
                assert_eq!(want["signCount"], got.sign_count);
                assert_eq!(str_list(&want["transports"]), got.transports);
                assert_eq!(want["backedUp"], got.backed_up);
            }
        }
    }
    for case in passkeys["logins"].as_array().unwrap() {
        let origins = str_list(&case["expected"]["origins"]);
        let expected = Expected {
            challenge: case["expected"]["challenge"].as_str().unwrap(),
            rp_id: case["expected"]["rpId"].as_str().unwrap(),
            origins: &origins,
        };
        let stored = &case["stored"];
        let count = stored["signCount"].as_u64().unwrap() as u32;
        let got = verify_login(
            &case["response"],
            &expected,
            stored["publicKey"].as_str().unwrap(),
            count,
        );
        match case["error"].as_str() {
            Some(error) => assert_eq!(got, Err(error), "{}", case["name"]),
            None => assert_eq!(
                got.map(u64::from),
                Ok(case["signCount"].as_u64().unwrap()),
                "{}",
                case["name"]
            ),
        }
    }
}

#[test]
fn id_tokens() {
    use tylix_auth::id_token::{Expected, verify};
    let vectors = vectors();
    let section = &vectors["idTokens"];
    let expected = Expected {
        issuer: section["expected"]["issuer"].as_str().unwrap(),
        client_id: section["expected"]["clientId"].as_str().unwrap(),
        nonce: section["expected"]["nonce"].as_str().unwrap(),
        now: section["expected"]["now"].as_i64().unwrap(),
    };
    let keys = section["keys"].as_array().unwrap();
    for case in section["cases"].as_array().unwrap() {
        let got = verify(case["token"].as_str().unwrap(), keys, &expected);
        match case["error"].as_str() {
            Some(error) => assert_eq!(got, Err(error), "{}", case["name"]),
            None => assert_eq!(got.map(Value::Object).as_ref(), Ok(&case["claims"]), "{}", case["name"]),
        }
    }
}
