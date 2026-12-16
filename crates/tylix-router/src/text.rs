//! Percent-encoding as JavaScript does it, so Rust gives the answers
//! `@tylix/router/match` gives.

const HEX: &[u8; 16] = b"0123456789ABCDEF";

fn push_escaped(out: &mut String, byte: u8) {
    out.push('%');
    out.push(HEX[(byte >> 4) as usize] as char);
    out.push(HEX[(byte & 15) as usize] as char);
}

fn hex(b: u8) -> Option<u8> {
    (b as char).to_digit(16).map(|d| d as u8)
}

/// `decodeURIComponent`: every `%` must start a valid escape and the bytes
/// must be valid UTF-8 (no overlong forms, no surrogates); `None` otherwise.
pub fn decode_uri_component(input: &str) -> Option<String> {
    if !input.contains('%') {
        return Some(input.to_string());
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
        let hi = hex(*bytes.get(i + 1)?)?;
        let lo = hex(*bytes.get(i + 2)?)?;
        out.push(hi << 4 | lo);
        i += 3;
    }
    String::from_utf8(out).ok()
}

/// `encodeURIComponent`: everything but `A-Z a-z 0-9 - _ . ! ~ * ' ( )`
/// is percent-encoded as UTF-8.
pub fn encode_uri_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')') {
            out.push(b as char);
        } else {
            push_escaped(&mut out, b);
        }
    }
    out
}

// application/x-www-form-urlencoded percent-decoding: a bad escape stays
// as written, "+" is a space, bad UTF-8 becomes U+FFFD (maximal subparts,
// as browsers and Node do).
fn form_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => out.push(b' '),
            b'%' => {
                if let (Some(hi), Some(lo)) = (
                    bytes.get(i + 1).and_then(|&b| hex(b)),
                    bytes.get(i + 2).and_then(|&b| hex(b)),
                ) {
                    out.push(hi << 4 | lo);
                    i += 3;
                    continue;
                }
                out.push(b'%');
            }
            b => out.push(b),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `?a=1&b=2&b=3` (the `?` optional) as `URLSearchParams` reads it: keys in
/// first-seen order, each with its values in order.
pub fn parse_query(search: &str) -> Vec<(String, Vec<String>)> {
    let search = search.strip_prefix('?').unwrap_or(search);
    let mut query: Vec<(String, Vec<String>)> = Vec::new();
    for part in search.split('&').filter(|p| !p.is_empty()) {
        let (key, value) = part.split_once('=').unwrap_or((part, ""));
        let (key, value) = (form_decode(key), form_decode(value));
        match query.iter_mut().find(|(k, _)| *k == key) {
            Some((_, values)) => values.push(value),
            None => query.push((key, vec![value])),
        }
    }
    query
}

fn form_encode(out: &mut String, text: &str) {
    for &b in text.as_bytes() {
        if b == b' ' {
            out.push('+');
        } else if b.is_ascii_alphanumeric() || matches!(b, b'*' | b'-' | b'.' | b'_') {
            out.push(b as char);
        } else {
            push_escaped(out, b);
        }
    }
}

/// Pairs as `URLSearchParams` writes them: `?page=2&q=a+b`, or `""` when
/// there are none.
pub fn stringify_query(pairs: &[(&str, &str)]) -> String {
    let mut out = String::new();
    for (key, value) in pairs {
        out.push(if out.is_empty() { '?' } else { '&' });
        form_encode(&mut out, key);
        out.push('=');
        form_encode(&mut out, value);
    }
    out
}

/// A redirect's Location from request text: the URL "pchar" set and `%`
/// stay (and `/`, `?` in a query string), everything else is encoded, so
/// a `\` can't turn the path into `//host`.
pub(crate) fn encode_outside(text: &str, search: bool) -> String {
    let mut out = String::with_capacity(text.len());
    for &b in text.as_bytes() {
        let safe = b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'-' | b'.'
                    | b'_'
                    | b'~'
                    | b'!'
                    | b'$'
                    | b'&'
                    | b'\''
                    | b'('
                    | b')'
                    | b'*'
                    | b'+'
                    | b','
                    | b';'
                    | b'='
                    | b':'
                    | b'@'
                    | b'%'
            )
            || (search && matches!(b, b'/' | b'?'));
        if safe {
            out.push(b as char);
        } else {
            push_escaped(&mut out, b);
        }
    }
    out
}
