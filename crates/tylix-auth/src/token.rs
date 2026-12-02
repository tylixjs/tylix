use hmac::{Hmac, Mac};
use serde_json::{Map, Value, json};
use sha2::Sha256;

use crate::encoding::{base64url_decode, base64url_encode, random_token};
use crate::keyring::Keyring;
use crate::now_seconds;

type HmacSha256 = Hmac<Sha256>;

const DEFAULT_MAX_TOKEN_LENGTH: usize = 8192;
const DEFAULT_CLOCK_TOLERANCE: i64 = 5;

/// Why a token was refused. `message()` is the same text `@tylix/auth`
/// returns in `error`, so logs and API errors read the same on both
/// backends.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TokenError {
    InvalidType,
    Malformed,
    TooLarge,
    UnsupportedAlgorithm,
    WrongType,
    UnsupportedHeader,
    UnknownKey,
    InvalidSignature,
    InvalidPayload,
    NoExpiry,
    Expired,
    NotYetValid,
    IssuedInFuture,
    TooOld,
    WrongIssuer,
    WrongAudience,
}

impl TokenError {
    pub fn message(&self) -> &'static str {
        match self {
            Self::InvalidType => "Invalid token type",
            Self::Malformed => "Malformed token",
            Self::TooLarge => "Token too large",
            Self::UnsupportedAlgorithm => "Unsupported algorithm",
            Self::WrongType => "Wrong token type",
            Self::UnsupportedHeader => "Unsupported token header",
            Self::UnknownKey => "Unknown signing key",
            Self::InvalidSignature => "Invalid signature",
            Self::InvalidPayload => "Invalid payload",
            Self::NoExpiry => "Token has no expiry",
            Self::Expired => "Token expired",
            Self::NotYetValid => "Token not yet valid",
            Self::IssuedInFuture => "Token issued in the future",
            Self::TooOld => "Token too old",
            Self::WrongIssuer => "Wrong issuer",
            Self::WrongAudience => "Wrong audience",
        }
    }
}

impl std::fmt::Display for TokenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for TokenError {}

/// What to put in a token besides its claims.
#[derive(Debug, Clone)]
pub struct SignOptions {
    /// `access`, `email-verify`, `password-reset`, ...: lowercase letters,
    /// digits and dashes. Bound into the header (`typ`) and the key.
    pub token_type: String,
    /// Required: tokens that never expire are refused.
    pub expires_in: u64,
    pub not_before: Option<u64>,
    /// Add a random `jti` (default true).
    pub jwt_id: bool,
    pub subject: Option<String>,
}

impl SignOptions {
    /// An access token that expires in `expires_in` seconds.
    pub fn access(expires_in: u64) -> Self {
        Self::of_type("access", expires_in)
    }

    pub fn of_type(token_type: &str, expires_in: u64) -> Self {
        Self {
            token_type: token_type.into(),
            expires_in,
            not_before: None,
            jwt_id: true,
            subject: None,
        }
    }
}

/// What a token must satisfy besides its signature and expiry.
#[derive(Debug, Clone)]
pub struct VerifyOptions {
    pub token_type: String,
    /// Refuse tokens issued longer ago than this many seconds.
    pub max_age: Option<u64>,
}

impl VerifyOptions {
    pub fn access() -> Self {
        Self::of_type("access")
    }

    pub fn of_type(token_type: &str) -> Self {
        Self {
            token_type: token_type.into(),
            max_age: None,
        }
    }
}

/// Signs and verifies compact HS256 JWTs exactly like `@tylix/auth`'s
/// `createTokenSigner`:
/// - the algorithm is pinned (`none`, RS/ES and alg confusion fail)
/// - each token type has its own key and `typ` (`access+jwt`), so one kind
///   never passes as another
/// - `exp` is required; `nbf`/`iat` in the future are refused, with 5 s
///   of clock tolerance; `iss`/`aud` are checked when configured
/// - the `kid` header picks the secret during rotation
/// - oversized tokens are refused before any work is done
#[derive(Debug, Clone)]
pub struct TokenSigner {
    keyring: Keyring,
    issuer: Option<String>,
    audience: Vec<String>,
    clock_tolerance: i64,
    max_token_length: usize,
}

fn check_type(token_type: &str) -> bool {
    let bytes = token_type.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 40
        && bytes[0].is_ascii_lowercase()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

fn as_number(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_f64).filter(|n| n.is_finite())
}

fn is_present(value: Option<&Value>) -> bool {
    !matches!(value, None | Some(Value::Null))
}

fn decode_object(segment: &str) -> Option<Map<String, Value>> {
    let bytes = base64url_decode(segment)?;
    match serde_json::from_slice::<Value>(&bytes).ok()? {
        Value::Object(map) => Some(map),
        _ => None,
    }
}

impl TokenSigner {
    pub fn new(keyring: Keyring) -> Self {
        Self {
            keyring,
            issuer: None,
            audience: Vec::new(),
            clock_tolerance: DEFAULT_CLOCK_TOLERANCE,
            max_token_length: DEFAULT_MAX_TOKEN_LENGTH,
        }
    }

    /// Set `iss` on signed tokens and require it on verified ones.
    pub fn issuer(mut self, issuer: impl Into<String>) -> Self {
        self.issuer = Some(issuer.into());
        self
    }

    /// Accept tokens for any of these audiences; the first is set on signed tokens.
    pub fn audience<S: Into<String>>(mut self, audience: impl IntoIterator<Item = S>) -> Self {
        self.audience = audience.into_iter().map(Into::into).collect();
        self
    }

    pub fn clock_tolerance(mut self, seconds: i64) -> Self {
        self.clock_tolerance = seconds;
        self
    }

    pub fn keyring(&self) -> &Keyring {
        &self.keyring
    }

    fn mac(&self, token_type: &str, index: usize) -> HmacSha256 {
        let key = self.keyring.hmac_key(&format!("jwt:{token_type}"), index);
        // HMAC accepts keys of any length.
        <HmacSha256 as Mac>::new_from_slice(&key).expect("HMAC key")
    }

    /// Signs `claims` (a JSON object) into a token.
    ///
    /// # Panics
    /// When `options.token_type` isn't lowercase letters, digits and dashes,
    /// or `expires_in` is 0. Both are programming errors.
    pub fn sign(&self, claims: Map<String, Value>, options: &SignOptions) -> String {
        assert!(
            check_type(&options.token_type),
            "Invalid token type {:?}: use lowercase letters, digits and dashes.",
            options.token_type
        );
        assert!(
            options.expires_in > 0,
            "sign() needs expires_in: tokens that never expire are refused."
        );

        let now = now_seconds();
        let mut payload = claims;
        payload.insert("iat".into(), json!(now));
        payload.insert("exp".into(), json!(now + options.expires_in as i64));
        if let Some(subject) = &options.subject {
            payload.insert("sub".into(), json!(subject));
        }
        if let Some(nbf) = options.not_before {
            payload.insert("nbf".into(), json!(now + nbf as i64));
        }
        if options.jwt_id && !is_present(payload.get("jti")) {
            payload.insert("jti".into(), json!(random_token(16)));
        }
        if let Some(issuer) = &self.issuer
            && !is_present(payload.get("iss"))
        {
            payload.insert("iss".into(), json!(issuer));
        }
        if let Some(audience) = self.audience.first()
            && !is_present(payload.get("aud"))
        {
            payload.insert("aud".into(), json!(audience));
        }

        let header =
            json!({ "alg": "HS256", "typ": format!("{}+jwt", options.token_type), "kid": self.keyring.kid(0) });
        let signing_input = format!(
            "{}.{}",
            base64url_encode(header.to_string()),
            base64url_encode(Value::Object(payload).to_string())
        );
        let mut mac = self.mac(&options.token_type, 0);
        mac.update(signing_input.as_bytes());
        format!("{signing_input}.{}", base64url_encode(mac.finalize().into_bytes()))
    }

    /// Checks a token and returns its claims.
    pub fn verify(&self, token: &str, options: &VerifyOptions) -> Result<Map<String, Value>, TokenError> {
        self.verify_at(token, options, now_seconds())
    }

    /// [`TokenSigner::verify`] as if the time were `now` (seconds).
    pub fn verify_at(&self, token: &str, options: &VerifyOptions, now: i64) -> Result<Map<String, Value>, TokenError> {
        if !check_type(&options.token_type) {
            return Err(TokenError::InvalidType);
        }
        if token.is_empty() {
            return Err(TokenError::Malformed);
        }
        // JS measures UTF-16 code units; a real token is ASCII, where both agree.
        if token.encode_utf16().count() > self.max_token_length {
            return Err(TokenError::TooLarge);
        }

        let parts: Vec<&str> = token.split('.').collect();
        let [header_b64, payload_b64, signature_b64] = parts[..] else {
            return Err(TokenError::Malformed);
        };

        let header = decode_object(header_b64).ok_or(TokenError::Malformed)?;
        let signature = base64url_decode(signature_b64).ok_or(TokenError::Malformed)?;

        if header.get("alg") != Some(&json!("HS256")) {
            return Err(TokenError::UnsupportedAlgorithm);
        }
        if header.get("typ") != Some(&json!(format!("{}+jwt", options.token_type))) {
            return Err(TokenError::WrongType);
        }
        if header.contains_key("crit") {
            return Err(TokenError::UnsupportedHeader);
        }

        // With a key id, only that secret is tried; an unknown id is refused
        // rather than tried against every key.
        let indexes: Vec<usize> = match header.get("kid") {
            None => (0..self.keyring.len()).collect(),
            Some(Value::String(kid)) => vec![self.keyring.index_of_kid(kid).ok_or(TokenError::UnknownKey)?],
            Some(_) => return Err(TokenError::UnknownKey),
        };

        let signing_input = format!("{header_b64}.{payload_b64}");
        let verified = indexes.into_iter().any(|index| {
            let mut mac = self.mac(&options.token_type, index);
            mac.update(signing_input.as_bytes());
            mac.verify_slice(&signature).is_ok() // constant time
        });
        if !verified {
            return Err(TokenError::InvalidSignature);
        }

        let payload = decode_object(payload_b64).ok_or(TokenError::InvalidPayload)?;

        let now = now as f64;
        let tolerance = self.clock_tolerance as f64;
        let exp = as_number(payload.get("exp")).ok_or(TokenError::NoExpiry)?;
        if now - tolerance >= exp {
            return Err(TokenError::Expired);
        }
        if is_present(payload.get("nbf")) && as_number(payload.get("nbf")).is_none_or(|nbf| nbf > now + tolerance) {
            return Err(TokenError::NotYetValid);
        }
        if is_present(payload.get("iat")) && as_number(payload.get("iat")).is_none_or(|iat| iat > now + tolerance) {
            return Err(TokenError::IssuedInFuture);
        }
        if let Some(max_age) = options.max_age
            && as_number(payload.get("iat")).is_none_or(|iat| now - iat > max_age as f64)
        {
            return Err(TokenError::TooOld);
        }
        if let Some(issuer) = &self.issuer
            && payload.get("iss").and_then(Value::as_str) != Some(issuer.as_str())
        {
            return Err(TokenError::WrongIssuer);
        }
        if !self.audience.is_empty() {
            let got: Vec<&Value> = match payload.get("aud") {
                Some(Value::Array(list)) => list.iter().collect(),
                Some(one) => vec![one],
                None => vec![],
            };
            let ok = got
                .iter()
                .any(|a| a.as_str().is_some_and(|a| self.audience.iter().any(|w| w == a)));
            if !ok {
                return Err(TokenError::WrongAudience);
            }
        }

        Ok(payload)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn signer() -> TokenSigner {
        TokenSigner::new(Keyring::new(["x".repeat(48)]).unwrap())
    }

    fn claims(value: Value) -> Map<String, Value> {
        value.as_object().unwrap().clone()
    }

    #[test]
    fn round_trip_and_type_binding() {
        let s = signer();
        let token = s.sign(claims(json!({ "sub": "1", "sid": "s" })), &SignOptions::access(60));
        let payload = s.verify(&token, &VerifyOptions::access()).unwrap();
        assert_eq!(payload["sid"], "s");
        assert!(payload["jti"].is_string());
        assert_eq!(
            s.verify(&token, &VerifyOptions::of_type("email-verify")),
            Err(TokenError::WrongType)
        );
    }

    #[test]
    fn expiry_and_clock() {
        let s = signer();
        let token = s.sign(Map::new(), &SignOptions::access(60));
        let now = now_seconds();
        assert!(
            s.verify_at(&token, &VerifyOptions::access(), now + 60).is_ok(),
            "within tolerance"
        );
        assert_eq!(
            s.verify_at(&token, &VerifyOptions::access(), now + 65),
            Err(TokenError::Expired)
        );
        assert_eq!(
            s.verify_at(&token, &VerifyOptions::access(), now - 10),
            Err(TokenError::IssuedInFuture)
        );
        let mut aged = VerifyOptions::access();
        aged.max_age = Some(10);
        assert_eq!(s.verify_at(&token, &aged, now + 30), Err(TokenError::TooOld));
    }

    #[test]
    fn issuer_and_audience() {
        let ring = Keyring::new(["x".repeat(48)]).unwrap();
        let a = TokenSigner::new(ring.clone()).issuer("flux").audience(["web", "cli"]);
        let token = a.sign(Map::new(), &SignOptions::access(60));
        assert!(a.verify(&token, &VerifyOptions::access()).is_ok());
        let b = TokenSigner::new(ring.clone()).issuer("other");
        assert_eq!(b.verify(&token, &VerifyOptions::access()), Err(TokenError::WrongIssuer));
        let c = TokenSigner::new(ring).audience(["cli"]);
        assert_eq!(
            c.verify(&token, &VerifyOptions::access()),
            Err(TokenError::WrongAudience)
        );
    }

    #[test]
    fn refuses_bad_input_cheaply() {
        let s = signer();
        assert_eq!(s.verify("", &VerifyOptions::access()), Err(TokenError::Malformed));
        assert_eq!(s.verify("a.b", &VerifyOptions::access()), Err(TokenError::Malformed));
        assert_eq!(
            s.verify(&"a".repeat(9000), &VerifyOptions::access()),
            Err(TokenError::TooLarge)
        );
        assert_eq!(
            s.verify("x.y.z", &VerifyOptions::of_type("Access")),
            Err(TokenError::InvalidType)
        );
    }
}
