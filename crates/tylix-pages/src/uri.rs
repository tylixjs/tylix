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
    if !input.contains('%') {
        return Ok(input.to_string());
    }
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'%' {
            out.push(bytes[i]);
            i += 1;
            continue;
        }
        let hex = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
        let (Some(hi), Some(lo)) = (
            bytes.get(i + 1).and_then(|&b| hex(b)),
            bytes.get(i + 2).and_then(|&b| hex(b)),
        ) else {
            return Err(UriError);
        };
        out.push(hi << 4 | lo);
        i += 3;
    }
    // Rust's UTF-8 check refuses overlong forms and surrogates, as
    // decodeURIComponent does.
    String::from_utf8(out).map_err(|_| UriError)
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
