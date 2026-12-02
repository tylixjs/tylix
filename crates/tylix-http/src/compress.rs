use std::io::Write;

use axum::body::{Body, to_bytes};
use axum::http::{HeaderMap, HeaderValue, header};
use axum::response::Response;

// /\bname\b/ on the Accept-Encoding header.
fn accepts(accept_encoding: &str, name: &str) -> bool {
    let word = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
    accept_encoding.match_indices(name).any(|(at, _)| {
        !word(accept_encoding[..at].chars().next_back()) && !word(accept_encoding[at + name.len()..].chars().next())
    })
}

/// Compresses a JSON response of at least `min_bytes`, as `res.json()` in
/// `@tylix/core` does: brotli (quality 4) when accepted, else gzip (level 5).
pub(crate) async fn compress_json(res: Response, request_headers: &HeaderMap, min_bytes: usize) -> Response {
    if min_bytes == 0
        || res.headers().contains_key(header::CONTENT_ENCODING)
        || res.headers().get(header::CONTENT_TYPE).map(|v| v.as_bytes()) != Some(b"application/json")
    {
        return res;
    }
    let (mut parts, body) = res.into_parts();
    let Ok(bytes) = to_bytes(body, usize::MAX).await else {
        return Response::from_parts(parts, Body::empty());
    };
    if bytes.len() < min_bytes {
        return Response::from_parts(parts, Body::from(bytes));
    }
    parts
        .headers
        .insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    let accepted = request_headers
        .get(header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let (encoding, compressed) = if accepts(accepted, "br") {
        let mut out = Vec::new();
        let params = brotli::enc::BrotliEncoderParams {
            quality: 4,
            size_hint: bytes.len(),
            ..Default::default()
        };
        if brotli::BrotliCompress(&mut &bytes[..], &mut out, &params).is_err() {
            return Response::from_parts(parts, Body::from(bytes));
        }
        ("br", out)
    } else if accepts(accepted, "gzip") {
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::new(5));
        match encoder.write_all(&bytes).and_then(|_| encoder.finish()) {
            Ok(out) => ("gzip", out),
            Err(_) => return Response::from_parts(parts, Body::from(bytes)),
        }
    } else {
        return Response::from_parts(parts, Body::from(bytes));
    };
    parts
        .headers
        .insert(header::CONTENT_ENCODING, HeaderValue::from_static(encoding));
    parts
        .headers
        .insert(header::CONTENT_LENGTH, HeaderValue::from(compressed.len()));
    Response::from_parts(parts, Body::from(compressed))
}

#[cfg(test)]
mod tests {
    use super::accepts;

    #[test]
    fn word_boundaries() {
        assert!(accepts("gzip, deflate, br", "br"));
        assert!(accepts("br;q=1", "br"));
        assert!(!accepts("brotli", "br"));
        assert!(!accepts("xgzip", "gzip"));
    }
}
