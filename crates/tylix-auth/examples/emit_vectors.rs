//! Prints password hashes, tokens, a refresh hash, sealed values, a legacy
//! token, TOTP codes, otpauth URIs and recovery codes made by this crate, as
//! JSON, for the Node side to verify (the other direction of the contract):
//!
//!   cargo run -q --example emit_vectors | node scripts/auth-vectors.mjs --verify-rust

use serde_json::{Map, json};
use tylix_auth::legacy::sign_legacy_token;
use tylix_auth::mfa::{
    TotpAlgorithm, TotpOptions, TotpUri, generate_recovery_codes, generate_totp, generate_totp_secret, totp_uri,
};
use tylix_auth::password::hash_password;
use tylix_auth::refresh::new_refresh_token;
use tylix_auth::{Keyring, Sealer, SignOptions, TokenSigner};

// The same fixed secrets as contract/auth/vectors.json.
const SECRET_A: &str = "tylix-contract-secret-A-0123456789abcdefghijklmn";
const SECRET_B: &str = "tylix-contract-secret-B-0123456789abcdefghijklmn";

fn main() {
    let ring = Keyring::new([SECRET_A]).unwrap();
    let signer = TokenSigner::new(ring.clone());
    let mut claims = Map::new();
    claims.insert("sub".into(), json!("7"));
    claims.insert("sid".into(), json!("sess_rust"));
    let access = signer.sign(claims, &SignOptions::access(3600));
    let verify = signer.sign(Map::new(), &SignOptions::of_type("email-verify", 3600));
    let rotated =
        TokenSigner::new(Keyring::new([SECRET_B, SECRET_A]).unwrap()).sign(Map::new(), &SignOptions::access(3600));
    let (cookie, stored_hash) = new_refresh_token(&ring, "rs_rust");
    let sealer = Sealer::new(ring.clone());
    let state = json!({ "next": "/dashboard?tab=1", "n": 1.5 });
    let sealed = sealer.seal(&state, "oauth-state", None);
    let sealed_expiring = sealer.seal(&json!("JBSWY3DPEHPK3PXP"), "totp", Some(3600));
    let sealed_rotated =
        Sealer::new(Keyring::new([SECRET_B, SECRET_A]).unwrap()).seal(&json!([1, "two"]), "default", None);
    let mut legacy_claims = Map::new();
    legacy_claims.insert("userId".into(), json!(7));
    let legacy = sign_legacy_token(legacy_claims, SECRET_A, Some(3600));
    let totp_secret = generate_totp_secret();
    let totp: Vec<_> = [
        (59_000, 6, 30, TotpAlgorithm::Sha1),
        (1_796_184_845_123, 6, 30, TotpAlgorithm::Sha1),
        (1_796_184_845_123, 8, 60, TotpAlgorithm::Sha256),
        (20_000_000_000_000, 8, 30, TotpAlgorithm::Sha512),
    ]
    .into_iter()
    .map(|(time_ms, digits, period, algorithm)| {
        let options = TotpOptions { time_ms: Some(time_ms), digits, period, algorithm };
        let code = generate_totp(&totp_secret, &options).unwrap();
        json!({ "secret": totp_secret, "time": time_ms, "digits": digits, "period": period, "algorithm": algorithm.name(), "code": code })
    })
    .collect();
    let plain = TotpUri::new(&totp_secret, "Acme & Co (EU)", "Ada Lovelace+1@example.test");
    let tuned = TotpUri {
        digits: 8,
        period: 60,
        algorithm: TotpAlgorithm::Sha512,
        ..TotpUri::new(&totp_secret, "it's ~*.-_!", "zo\u{eb}/\u{fc}?#=")
    };
    let uris: Vec<_> = [&plain, &tuned]
        .into_iter()
        .map(|u| json!({ "secret": u.secret, "issuer": u.issuer, "account": u.account, "digits": u.digits, "period": u.period, "algorithm": u.algorithm.name(), "uri": totp_uri(u).unwrap() }))
        .collect();
    let (codes, hashes) = generate_recovery_codes(10);

    let out = json!({
        "secretA": SECRET_A,
        "secretB": SECRET_B,
        "passwords": [
            { "password": "correct horse battery staple", "hash": hash_password("correct horse battery staple").unwrap() },
            { "password": "caf\u{e9}-p\u{e4}ssword", "hash": hash_password("cafe\u{301}-pa\u{308}ssword").unwrap(), "note": "NFD in, NFC hashed" },
        ],
        "tokens": [
            { "secrets": [SECRET_A], "type": "access", "token": access, "sub": "7" },
            { "secrets": [SECRET_A], "type": "email-verify", "token": verify },
            { "secrets": [SECRET_A, SECRET_B], "type": "access", "token": rotated },
        ],
        "refresh": { "secret": SECRET_A, "cookie": cookie, "storedHash": stored_hash },
        "seals": [
            { "secrets": [SECRET_A], "purpose": "oauth-state", "sealed": sealed, "value": state },
            { "secrets": [SECRET_A], "purpose": "totp", "sealed": sealed_expiring, "value": "JBSWY3DPEHPK3PXP" },
            { "secrets": [SECRET_A, SECRET_B], "purpose": "default", "sealed": sealed_rotated, "value": [1, "two"] },
        ],
        "legacyTokens": [{ "secret": SECRET_A, "token": legacy, "userId": 7 }],
        "totp": totp,
        "totpUris": uris,
        "recovery": { "codes": codes, "hashes": hashes },
    });
    println!("{out}");
}
