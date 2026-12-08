//! Two-factor authentication with authenticator apps (TOTP, RFC 6238) and
//! one-time recovery codes, as in `@tylix/auth` (`mfa/totp.js`).
//!
//! Store the TOTP secret sealed ([`crate::Sealer`], purpose `"totp"`) and
//! keep the last accepted time step per user: [`verify_totp`] refuses a
//! code from that step or earlier, so an intercepted code can't be
//! replayed. For recovery codes, show the codes once, store only their
//! hashes, and remove a hash once its code has been used.

use hmac::{Hmac, Mac};
use sha1::Sha1;
use sha2::{Digest, Sha256, Sha512};
use subtle::ConstantTimeEq;

use crate::encoding::random_bytes;

const BASE32: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/// RFC 4648 base32 without padding, as authenticator apps expect secrets.
pub fn base32_encode(bytes: impl AsRef<[u8]>) -> String {
    let mut out = String::new();
    let (mut bits, mut value) = (0u32, 0u32);
    for &byte in bytes.as_ref() {
        value = (value << 8) | u32::from(byte);
        bits += 8;
        while bits >= 5 {
            out.push(BASE32[((value >> (bits - 5)) & 31) as usize] as char);
            bits -= 5;
        }
        value &= (1 << bits) - 1;
    }
    if bits > 0 {
        out.push(BASE32[((value << (5 - bits)) & 31) as usize] as char);
    }
    out
}

/// Reads base32 as people type it: any case, with whitespace, dashes and
/// padding ignored; leftover bits at the end are dropped. `None` for any
/// other character (`base32Decode` throws).
pub fn base32_decode(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let (mut bits, mut value) = (0u32, 0u32);
    for c in input.to_uppercase().chars() {
        if is_js_whitespace(c) || c == '=' || c == '-' {
            continue;
        }
        let index = BASE32.iter().position(|&b| char::from(b) == c)? as u32;
        value = (value << 5) | index;
        bits += 5;
        if bits >= 8 {
            out.push((value >> (bits - 8)) as u8);
            bits -= 8;
        }
        value &= (1 << bits) - 1;
    }
    Some(out)
}

/// A TOTP secret shorter than 128 bits was asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WeakSecret;

impl std::fmt::Display for WeakSecret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TOTP secrets need at least 128 bits")
    }
}

impl std::error::Error for WeakSecret {}

/// A new random TOTP secret, base32, of 20 bytes (160 bits, as RFC 4226
/// recommends).
pub fn generate_totp_secret() -> String {
    base32_encode(random_bytes(20))
}

/// A new random TOTP secret of `bytes` bytes; fewer than 16 is refused.
pub fn generate_totp_secret_of(bytes: usize) -> Result<String, WeakSecret> {
    if bytes < 16 {
        return Err(WeakSecret);
    }
    Ok(base32_encode(random_bytes(bytes)))
}

/// The HMAC behind the codes. Authenticator apps use SHA1.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum TotpAlgorithm {
    #[default]
    Sha1,
    Sha256,
    Sha512,
}

impl TotpAlgorithm {
    /// `"SHA256"` and `"SHA512"`; anything else is SHA1, as in the JS code.
    pub fn parse(name: &str) -> Self {
        match name {
            "SHA256" => Self::Sha256,
            "SHA512" => Self::Sha512,
            _ => Self::Sha1,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Sha1 => "SHA1",
            Self::Sha256 => "SHA256",
            Self::Sha512 => "SHA512",
        }
    }
}

/// Code settings. The defaults are what every authenticator app uses:
/// 6 digits, 30-second periods, SHA1, now.
#[derive(Debug, Clone, Copy)]
pub struct TotpOptions {
    /// Milliseconds since the Unix epoch; `None` is now.
    pub time_ms: Option<i64>,
    pub digits: u32,
    pub period: u32,
    pub algorithm: TotpAlgorithm,
}

impl Default for TotpOptions {
    fn default() -> Self {
        Self {
            time_ms: None,
            digits: 6,
            period: 30,
            algorithm: TotpAlgorithm::Sha1,
        }
    }
}

impl TotpOptions {
    /// The defaults at a fixed time (milliseconds since the Unix epoch).
    pub fn at(time_ms: i64) -> Self {
        Self {
            time_ms: Some(time_ms),
            ..Self::default()
        }
    }

    fn step(&self) -> i64 {
        let now = self.time_ms.unwrap_or_else(now_ms);
        // Math.floor(time / 1000 / period)
        now.div_euclid(i64::from(self.period.max(1)) * 1000)
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn hotp(key: &[u8], counter: i64, digits: u32, algorithm: TotpAlgorithm) -> String {
    let message = counter.to_be_bytes();
    let mac = match algorithm {
        TotpAlgorithm::Sha1 => hmac_bytes::<Hmac<Sha1>>(key, &message),
        TotpAlgorithm::Sha256 => hmac_bytes::<Hmac<Sha256>>(key, &message),
        TotpAlgorithm::Sha512 => hmac_bytes::<Hmac<Sha512>>(key, &message),
    };
    let offset = usize::from(mac[mac.len() - 1] & 0x0f);
    let binary = u32::from_be_bytes([mac[offset], mac[offset + 1], mac[offset + 2], mac[offset + 3]]) & 0x7fff_ffff;
    let code = match 10u64.checked_pow(digits) {
        Some(modulus) => u64::from(binary) % modulus,
        None => u64::from(binary),
    };
    format!("{code:0width$}", width = digits as usize)
}

fn hmac_bytes<M: Mac + hmac::digest::KeyInit>(key: &[u8], message: &[u8]) -> Vec<u8> {
    let mut mac = <M as hmac::digest::KeyInit>::new_from_slice(key).expect("HMAC takes any key length");
    mac.update(message);
    mac.finalize().into_bytes().to_vec()
}

/// The code for `secret` at `options.time_ms`; `None` when the secret isn't
/// base32.
pub fn generate_totp(secret: &str, options: &TotpOptions) -> Option<String> {
    let key = base32_decode(secret)?;
    Some(hotp(&key, options.step(), options.digits, options.algorithm))
}

/// [`TotpOptions`] plus the clock and replay rules of [`verify_totp`].
#[derive(Debug, Clone, Copy)]
pub struct VerifyTotpOptions {
    pub totp: TotpOptions,
    /// How many periods either side to accept: 1 (±30 s) by default, 0 for
    /// the current period only.
    pub window: u32,
    /// The step stored after the user's last accepted code; that step and
    /// earlier ones are refused.
    pub last_used_step: Option<i64>,
}

impl Default for VerifyTotpOptions {
    fn default() -> Self {
        Self {
            totp: TotpOptions::default(),
            window: 1,
            last_used_step: None,
        }
    }
}

/// The outcome of [`verify_totp`]. Store `step` as the user's last used
/// step and pass it back as `last_used_step` next time.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TotpResult {
    pub valid: bool,
    pub step: Option<i64>,
    /// The code was right, but for a step already used.
    pub replay: bool,
}

/// Checks a code (whitespace in it is ignored).
pub fn verify_totp(code: &str, secret: &str, options: &VerifyTotpOptions) -> TotpResult {
    let opts = &options.totp;
    let normalized: String = code.chars().filter(|&c| !is_js_whitespace(c)).collect();
    if normalized.len() != opts.digits as usize || !normalized.bytes().all(|b| b.is_ascii_digit()) {
        return TotpResult::default();
    }
    let Some(key) = base32_decode(secret) else {
        return TotpResult::default();
    };
    let current = opts.step();
    let window = i64::from(options.window);
    let mut matched = None;
    // Every candidate is computed and compared, so timing doesn't reveal
    // which step matched.
    for offset in -window..=window {
        let step = current + offset;
        let expected = hotp(&key, step, opts.digits, opts.algorithm);
        if bool::from(expected.as_bytes().ct_eq(normalized.as_bytes())) && matched.is_none() {
            matched = Some(step);
        }
    }
    match (matched, options.last_used_step) {
        (None, _) => TotpResult::default(),
        (Some(step), Some(last)) if step <= last => TotpResult {
            replay: true,
            ..TotpResult::default()
        },
        (Some(step), _) => TotpResult {
            valid: true,
            step: Some(step),
            replay: false,
        },
    }
}

/// What the `otpauth://` URI (the QR code) describes.
#[derive(Debug, Clone)]
pub struct TotpUri<'a> {
    pub secret: &'a str,
    pub issuer: &'a str,
    pub account: &'a str,
    pub digits: u32,
    pub period: u32,
    pub algorithm: TotpAlgorithm,
}

impl<'a> TotpUri<'a> {
    /// The defaults: 6 digits, 30 seconds, SHA1.
    pub fn new(secret: &'a str, issuer: &'a str, account: &'a str) -> Self {
        Self {
            secret,
            issuer,
            account,
            digits: 6,
            period: 30,
            algorithm: TotpAlgorithm::Sha1,
        }
    }
}

/// The `otpauth://` URI to show as a QR code, byte for byte what `totpUri`
/// makes. `None` when the secret, issuer or account is empty.
pub fn totp_uri(uri: &TotpUri<'_>) -> Option<String> {
    if uri.secret.is_empty() || uri.issuer.is_empty() || uri.account.is_empty() {
        return None;
    }
    Some(format!(
        "otpauth://totp/{}:{}?secret={}&issuer={}&algorithm={}&digits={}&period={}",
        percent_encode(uri.issuer, b"-_.!~*'()", false),
        percent_encode(uri.account, b"-_.!~*'()", false),
        percent_encode(uri.secret, b"*-._", true),
        percent_encode(uri.issuer, b"*-._", true),
        uri.algorithm.name(),
        uri.digits,
        uri.period,
    ))
}

// encodeURIComponent (safe "-_.!~*'()") or URLSearchParams (safe "*-._",
// space as "+"): everything else is percent-encoded as UTF-8.
fn percent_encode(s: &str, safe: &[u8], space_as_plus: bool) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(s.len());
    for &b in s.as_bytes() {
        if b.is_ascii_alphanumeric() || safe.contains(&b) {
            out.push(b as char);
        } else if b == b' ' && space_as_plus {
            out.push('+');
        } else {
            out.push('%');
            out.push(HEX[usize::from(b >> 4)] as char);
            out.push(HEX[usize::from(b & 15)] as char);
        }
    }
    out
}

/// JavaScript's `\s`.
fn is_js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0b}' | '\u{0c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

// --- recovery codes ----------------------------------------------------

// No 0/O/1/I/L: codes are read off paper and typed by hand.
const RECOVERY_ALPHABET: &[u8; 31] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";

fn normalize_recovery_code(code: &str) -> String {
    code.to_uppercase()
        .chars()
        .filter(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
        .collect()
}

fn recovery_hash(normalized: &str) -> String {
    hex::encode(Sha256::digest(format!("tylix-recovery:{normalized}")))
}

/// Fresh recovery codes ("ABCDE-FGHJK", about 50 bits each) and the hashes
/// to store. Show the codes to the user once; store only the hashes.
pub fn generate_recovery_codes(count: usize) -> (Vec<String>, Vec<String>) {
    // Rejection sampling: bytes >= 248 (31 * 8) are skipped, so every
    // character is exactly equally likely.
    let limit = RECOVERY_ALPHABET.len() * (256 / RECOVERY_ALPHABET.len());
    let mut codes = Vec::with_capacity(count);
    for _ in 0..count {
        let mut raw = Vec::with_capacity(10);
        while raw.len() < 10 {
            for b in random_bytes(16) {
                if usize::from(b) < limit && raw.len() < 10 {
                    raw.push(RECOVERY_ALPHABET[usize::from(b) % RECOVERY_ALPHABET.len()]);
                }
            }
        }
        let raw = String::from_utf8(raw).expect("ASCII alphabet");
        codes.push(format!("{}-{}", &raw[..5], &raw[5..]));
    }
    let hashes = codes
        .iter()
        .map(|c| recovery_hash(&normalize_recovery_code(c)))
        .collect();
    (codes, hashes)
}

/// The index of the stored hash this code matches, or `None`. Remove that
/// hash afterwards: every recovery code works once. Case, spaces and
/// dashes in the typed code don't matter.
pub fn verify_recovery_code<S: AsRef<str>>(code: &str, hashes: &[S]) -> Option<usize> {
    let normalized = normalize_recovery_code(code);
    if normalized.len() != 10 {
        return None;
    }
    let hash = recovery_hash(&normalized);
    let mut found = None;
    for (index, stored) in hashes.iter().enumerate() {
        if bool::from(stored.as_ref().as_bytes().ct_eq(hash.as_bytes())) && found.is_none() {
            found = Some(index);
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets_are_base32_of_the_requested_length() {
        let secret = generate_totp_secret();
        assert_eq!(secret.len(), 32);
        assert_eq!(base32_decode(&secret).unwrap().len(), 20);
        assert_eq!(generate_totp_secret_of(15), Err(WeakSecret));
        assert_eq!(base32_decode(&generate_totp_secret_of(32).unwrap()).unwrap().len(), 32);
    }

    #[test]
    fn a_fresh_code_verifies_once() {
        let secret = generate_totp_secret();
        let at = TotpOptions::at(1_796_184_845_123);
        let code = generate_totp(&secret, &at).unwrap();
        let verify = VerifyTotpOptions {
            totp: at,
            ..VerifyTotpOptions::default()
        };
        let first = verify_totp(&code, &secret, &verify);
        assert!(first.valid);
        let again = verify_totp(
            &code,
            &secret,
            &VerifyTotpOptions {
                last_used_step: first.step,
                ..verify
            },
        );
        assert_eq!(
            again,
            TotpResult {
                valid: false,
                step: None,
                replay: true
            }
        );
    }

    #[test]
    fn generated_recovery_codes_verify() {
        let (codes, hashes) = generate_recovery_codes(10);
        assert_eq!(codes.len(), 10);
        for (index, code) in codes.iter().enumerate() {
            assert_eq!(code.len(), 11);
            assert!(code.bytes().all(|b| b == b'-' || RECOVERY_ALPHABET.contains(&b)));
            assert_eq!(verify_recovery_code(&code.to_lowercase(), &hashes), Some(index));
        }
    }
}
