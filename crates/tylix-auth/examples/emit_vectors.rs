//! Prints a password hash, tokens and a refresh hash made by this crate, as
//! JSON, for the Node side to verify (the other direction of the contract):
//!
//!   cargo run -q --example emit_vectors | node scripts/auth-vectors.mjs --verify-rust

use serde_json::{Map, json};
use tylix_auth::password::hash_password;
use tylix_auth::refresh::new_refresh_token;
use tylix_auth::{Keyring, SignOptions, TokenSigner};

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
    });
    println!("{out}");
}
