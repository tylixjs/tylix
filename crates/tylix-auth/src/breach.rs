//! Have I Been Pwned's range API (k-anonymity), as `breachCount` in
//! `@tylix/auth` uses it: only the first 5 hex characters of the
//! password's SHA-1 leave the server. The request itself is made by the
//! app (crate `tylix`); this is the hashing and the reading of the answer.

use sha1::{Digest, Sha1};

/// The URL to ask: `https://api.pwnedpasswords.com/range/<prefix>`.
pub const RANGE_URL: &str = "https://api.pwnedpasswords.com/range/";

/// The uppercase SHA-1 hex of `password`, split into the 5-character
/// prefix that is sent and the 35-character suffix that is looked for.
pub fn split(password: &str) -> (String, String) {
    let hash = hex::encode_upper(Sha1::digest(password.as_bytes()));
    (hash[..5].to_string(), hash[5..].to_string())
}

/// How many times `suffix` appears in a range response (0 when it
/// doesn't).
pub fn count_in(response: &str, suffix: &str) -> u64 {
    for line in response.split('\n') {
        let mut parts = line.trim().split(':');
        if parts.next() == Some(suffix) {
            return parts.next().and_then(|n| n.trim().parse().ok()).unwrap_or(0);
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashes_and_reads_like_node() {
        // SHA-1("password") = 5BAA61E4C9B93F3F0682250B6CF8331B7EE68FD8
        let (prefix, suffix) = split("password");
        assert_eq!(prefix, "5BAA6");
        assert_eq!(suffix, "1E4C9B93F3F0682250B6CF8331B7EE68FD8");
        let body = "0018A45C4D1DEF81644B54AB7F969B88D65:1\r\n1E4C9B93F3F0682250B6CF8331B7EE68FD8:9659365\r\n";
        assert_eq!(count_in(body, &suffix), 9_659_365);
        assert_eq!(count_in(body, "NOPE"), 0);
    }
}
