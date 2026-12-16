/// A URL component `decodeURIComponent` would refuse.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UriError;

impl std::fmt::Display for UriError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("URI malformed")
    }
}

impl std::error::Error for UriError {}

/// Percent-decodes a URL component exactly as JavaScript's
/// `decodeURIComponent` does: every `%` must start a valid escape, and the
/// bytes must be valid UTF-8 (no overlong forms, no surrogates). Anything
/// else is an error, which the server answers with `400`.
pub fn decode_uri_component(input: &str) -> Result<String, UriError> {
    tylix_router::decode_uri_component(input).ok_or(UriError)
}

#[cfg(test)]
mod tests {
    use super::decode_uri_component as d;

    #[test]
    fn decodes_like_javascript() {
        assert_eq!(d("plain").unwrap(), "plain");
        assert_eq!(d("a%20b").unwrap(), "a b");
        assert_eq!(d("%2F%2f").unwrap(), "//");
        assert_eq!(d("%C3%BC").unwrap(), "ü");
        assert_eq!(d("+").unwrap(), "+");
        assert_eq!(d("%F0%9F%98%80").unwrap(), "😀");
    }

    #[test]
    fn refuses_what_javascript_refuses() {
        for bad in ["%", "%E0%A4%A", "%zz", "%C3", "%C0%AF", "%ED%A0%80", "%FF", "a%2"] {
            assert!(d(bad).is_err(), "{bad} should fail");
        }
    }
}
