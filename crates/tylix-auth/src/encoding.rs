use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;

/// base64url without padding, as `@tylix/auth` writes it.
pub fn base64url_encode(bytes: impl AsRef<[u8]>) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Strict base64url: no padding, no other alphabets, and canonical (the
/// unused bits of the last character must be zero), like the JS decoder.
pub fn base64url_decode(text: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(text).ok()
}

/// `bytes` random bytes from the OS, base64url encoded (`randomToken`).
pub fn random_token(bytes: usize) -> String {
    base64url_encode(random_bytes(bytes))
}

/// `bytes` random bytes as lowercase hex (`crypto.randomBytes(n).toString("hex")`).
pub fn random_hex(bytes: usize) -> String {
    hex::encode(random_bytes(bytes))
}

pub(crate) fn random_bytes(len: usize) -> Vec<u8> {
    let mut buf = vec![0u8; len];
    // The OS RNG failing is unrecoverable: there is nothing safe to fall back to.
    getrandom::fill(&mut buf).expect("the operating system's random number generator failed");
    buf
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_non_canonical_and_padded() {
        assert_eq!(base64url_decode("AQ"), Some(vec![1]));
        assert_eq!(base64url_decode("AR"), None, "non-zero unused bits");
        assert_eq!(base64url_decode("AQ=="), None, "padding");
        assert_eq!(base64url_decode("A+"), None, "standard alphabet");
        assert_eq!(base64url_decode(""), Some(vec![]));
    }
}
