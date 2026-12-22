//! Passkeys (WebAuthn), as `mfa/passkeys.js` of `@tylix/auth` checks them:
//! ES256 and RS256, no attestation, the same refusals. A passkey added on
//! one backend signs in on every other.

use ring::signature::{ECDSA_P256_SHA256_ASN1, RSA_PKCS1_2048_8192_SHA256, RsaPublicKeyComponents, UnparsedPublicKey};
use serde_json::Value;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::cbor::{self, Cbor};
use crate::{base64url_decode, base64url_encode};

const ES256: i64 = -7;
const RS256: i64 = -257;

const PRESENT: u8 = 0x01;
const VERIFIED: u8 = 0x04;
const BACKED_UP: u8 = 0x10;
const CREDENTIAL: u8 = 0x40;
const EXTENSIONS: u8 = 0x80;

const KNOWN_TRANSPORTS: [&str; 7] = ["ble", "cable", "hybrid", "internal", "nfc", "smart-card", "usb"];

/// What an answer must be for.
#[derive(Debug, Clone)]
pub struct Expected<'a> {
    pub challenge: &'a str,
    pub rp_id: &'a str,
    pub origins: &'a [String],
}

/// What to store of a new passkey.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Credential {
    pub id: String,
    /// The COSE public key, base64url.
    pub public_key: String,
    pub sign_count: u32,
    pub transports: Vec<&'static str>,
    pub backed_up: bool,
}

/// Why an answer was refused: a short code for the log.
pub type Refusal = &'static str;

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn decoded(value: &Value, key: &str) -> Result<Vec<u8>, Refusal> {
    text(value, key).and_then(base64url_decode).ok_or("malformed")
}

fn check_client_data(response: &Value, kind: &str, expected: &Expected) -> Result<Vec<u8>, Refusal> {
    let raw = decoded(response, "clientDataJSON")?;
    let data: Value = serde_json::from_slice(&raw).map_err(|_| "malformed")?;
    if text(&data, "type") != Some(kind) {
        return Err("wrong_type");
    }
    let same = |given: &str| bool::from(given.as_bytes().ct_eq(expected.challenge.as_bytes()));
    if !text(&data, "challenge").is_some_and(same) {
        return Err("challenge_mismatch");
    }
    let known = text(&data, "origin").is_some_and(|o| expected.origins.iter().any(|e| e == o));
    if !known || data.get("crossOrigin") == Some(&Value::Bool(true)) {
        return Err("origin_mismatch");
    }
    Ok(raw)
}

fn check_authenticator_data(data: &[u8], rp_id: &str) -> Result<(u8, u32), Refusal> {
    if data.len() < 37 {
        return Err("malformed");
    }
    if data[..32] != Sha256::digest(rp_id.as_bytes())[..] {
        return Err("rp_mismatch");
    }
    let flags = data[32];
    if flags & PRESENT == 0 {
        return Err("user_not_present");
    }
    if flags & VERIFIED == 0 {
        return Err("user_not_verified");
    }
    Ok((flags, u32::from_be_bytes([data[33], data[34], data[35], data[36]])))
}

enum Key {
    /// An uncompressed point: 4, x, y.
    P256(Vec<u8>),
    Rsa {
        n: Vec<u8>,
        e: Vec<u8>,
    },
}

impl Key {
    fn from_cose(raw: &[u8]) -> Result<Self, Refusal> {
        const NO: Refusal = "unsupported_key";
        let (cose, end) = cbor::decode(raw, 0).ok_or(NO)?;
        if end != raw.len() {
            return Err(NO);
        }
        match (cose.int_at(1), cose.int_at(3)) {
            (Some(2), Some(ES256)) if cose.int_at(-1) == Some(1) => match (cose.bytes_at(-2), cose.bytes_at(-3)) {
                (Some(x), Some(y)) if x.len() == 32 && y.len() == 32 => Ok(Key::P256([&[4], x, y].concat())),
                _ => Err(NO),
            },
            (Some(3), Some(RS256)) => match (cose.bytes_at(-1), cose.bytes_at(-2)) {
                (Some(n), Some(e)) if (256..=1024).contains(&n.len()) => Ok(Key::Rsa {
                    n: n.to_vec(),
                    e: e.to_vec(),
                }),
                _ => Err(NO),
            },
            _ => Err(NO),
        }
    }

    fn verify(&self, message: &[u8], signature: &[u8]) -> bool {
        match self {
            Key::P256(point) => UnparsedPublicKey::new(&ECDSA_P256_SHA256_ASN1, point)
                .verify(message, signature)
                .is_ok(),
            Key::Rsa { n, e } => RsaPublicKeyComponents { n, e }
                .verify(&RSA_PKCS1_2048_8192_SHA256, message, signature)
                .is_ok(),
        }
    }
}

fn answer(credential: &Value) -> Result<&Value, Refusal> {
    if text(credential, "type") != Some("public-key") {
        return Err("malformed");
    }
    credential.get("response").filter(|r| r.is_object()).ok_or("malformed")
}

/// Checks what a device answered to `navigator.credentials.create()` (its
/// `toJSON()`).
pub fn verify_registration(credential: &Value, expected: &Expected) -> Result<Credential, Refusal> {
    let response = answer(credential)?;
    check_client_data(response, "webauthn.create", expected)?;
    let raw = decoded(response, "attestationObject")?;
    let (attestation, end) = cbor::decode(&raw, 0).ok_or("malformed")?;
    let Some(Cbor::Bytes(data)) = attestation.text("authData").filter(|_| end == raw.len()) else {
        return Err("malformed");
    };
    let (flags, sign_count) = check_authenticator_data(data, expected.rp_id)?;
    // aaguid (16), the credential id's length (2), the id, the public key.
    if flags & CREDENTIAL == 0 || data.len() < 55 {
        return Err("malformed");
    }
    let key_at = 55 + usize::from(u16::from_be_bytes([data[53], data[54]]));
    if key_at == 55 || key_at > 55 + 1023 || key_at >= data.len() {
        return Err("malformed");
    }
    let id = base64url_encode(&data[55..key_at]);
    if text(credential, "id") != Some(id.as_str()) {
        return Err("malformed");
    }
    let (_, end) = cbor::decode(data, key_at).ok_or("malformed")?;
    if end != data.len() && flags & EXTENSIONS == 0 {
        return Err("malformed");
    }
    let public_key = &data[key_at..end];
    Key::from_cose(public_key)?;
    let named = |t: &&str| {
        response
            .get("transports")
            .and_then(Value::as_array)
            .is_some_and(|list| list.iter().any(|v| v == t))
    };
    Ok(Credential {
        id,
        public_key: base64url_encode(public_key),
        sign_count,
        transports: KNOWN_TRANSPORTS.into_iter().filter(named).collect(),
        backed_up: flags & BACKED_UP != 0,
    })
}

/// Checks what a device answered to `navigator.credentials.get()` against
/// the stored credential, and gives the count to store.
pub fn verify_login(
    credential: &Value,
    expected: &Expected,
    public_key: &str,
    sign_count: u32,
) -> Result<u32, Refusal> {
    let response = answer(credential)?;
    let client = check_client_data(response, "webauthn.get", expected)?;
    let data = decoded(response, "authenticatorData")?;
    let (_, count) = check_authenticator_data(&data, expected.rp_id)?;
    let key = Key::from_cose(&base64url_decode(public_key).ok_or("malformed")?)?;
    let signature = decoded(response, "signature")?;
    let signed = [&data[..], &Sha256::digest(&client)[..]].concat();
    if !key.verify(&signed, &signature) {
        return Err("bad_signature");
    }
    // Devices that count never repeat a number; two that do share one key,
    // so one is a copy. Synced passkeys always say 0.
    if (count > 0 || sign_count > 0) && count <= sign_count {
        return Err("counter");
    }
    Ok(count)
}
