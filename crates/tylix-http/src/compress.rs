use std::collections::{BTreeMap, HashMap};
use std::io::Write;
use std::sync::{LazyLock, Mutex};

use axum::body::HttpBody;
use axum::body::{Body, Bytes, to_bytes};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::response::Response;
use futures_util::StreamExt;
use sha2::{Digest, Sha256};

// /\bname\b/ on the Accept-Encoding header.
fn accepts(accept_encoding: &str, name: &str) -> bool {
    let word = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
    accept_encoding.match_indices(name).any(|(at, _)| {
        !word(accept_encoding[..at].chars().next_back()) && !word(accept_encoding[at + name.len()..].chars().next())
    })
}

const BROTLI_QUALITY: u32 = 4;
const GZIP_LEVEL: u32 = 5;

fn is_html(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.len() >= 9 && v[..9].eq_ignore_ascii_case("text/html"))
}

fn is_json(headers: &HeaderMap) -> bool {
    headers.get(header::CONTENT_TYPE).map(|v| v.as_bytes()) == Some(b"application/json")
}

// The encoding for this request: br when accepted, else gzip, else none.
fn pick_encoding(request_headers: &HeaderMap) -> Option<&'static str> {
    let accepted = request_headers
        .get(header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    if accepts(accepted, "br") {
        Some("br")
    } else if accepts(accepted, "gzip") {
        Some("gzip")
    } else {
        None
    }
}

/// Bodies at least this big are compressed off the async worker threads
/// (as `@tylix/core` does on libuv's pool).
const OFF_THREAD_BYTES: usize = 64 * 1024;

/// On a page sent again and again (from the page cache, or the same for
/// everybody): its compressed copies are kept, so each is compressed once.
#[derive(Clone, Copy)]
pub(crate) struct KeepEncoded;

// The SHA-256 of such a page, from `page_etag`.
#[derive(Clone, Copy)]
struct PageDigest([u8; 32]);

type CopyKey = ([u8; 32], &'static str);

// The kept copies, by the page's SHA-256 and the encoding. The least
// recently used go when they take more than ENCODED_BYTES.
#[derive(Default)]
struct EncodedCopies {
    copies: HashMap<CopyKey, (Bytes, u64)>,
    used: BTreeMap<u64, CopyKey>,
    tick: u64,
    bytes: usize,
}

const ENCODED_BYTES: usize = 32 * 1024 * 1024;
static ENCODED: LazyLock<Mutex<EncodedCopies>> = LazyLock::new(Mutex::default);

impl EncodedCopies {
    fn get(&mut self, key: &CopyKey) -> Option<Bytes> {
        let (body, tick) = self.copies.get_mut(key)?;
        self.used.remove(tick);
        self.tick += 1;
        *tick = self.tick;
        self.used.insert(self.tick, *key);
        Some(body.clone())
    }

    fn keep(&mut self, key: CopyKey, body: Bytes) {
        if self.copies.contains_key(&key) || body.len() > ENCODED_BYTES / 8 {
            return;
        }
        self.tick += 1;
        self.bytes += body.len();
        self.used.insert(self.tick, key);
        self.copies.insert(key, (body, self.tick));
        while self.bytes > ENCODED_BYTES {
            let Some((_, oldest)) = self.used.pop_first() else {
                break;
            };
            if let Some((body, _)) = self.copies.remove(&oldest) {
                self.bytes -= body.len();
            }
        }
    }
}

/// A 200 HTML page sent in one piece gets a weak ETag from its contents
/// (the first 16 hex digits of the SHA-256, before compression), the same
/// on every server, and a request whose `If-None-Match` has it a 304. Pages
/// that must not be stored (`Cache-Control: no-store`) get none.
/// contract/pages/README.md, "Page ETags".
pub(crate) async fn page_etag(
    res: Response,
    method: &Method,
    request_headers: &HeaderMap,
    min_bytes: usize,
) -> Response {
    let headers = res.headers();
    let no_store = headers
        .get(header::CACHE_CONTROL)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.to_ascii_lowercase().contains("no-store"));
    if res.status() != StatusCode::OK
        || !matches!(*method, Method::GET | Method::HEAD)
        || !is_html(headers)
        || no_store
        || [
            header::ETAG,
            header::CONTENT_ENCODING,
            header::ACCEPT_RANGES,
            header::CONTENT_RANGE,
        ]
        .iter()
        .any(|name| headers.contains_key(name))
        // A body of unknown length is a stream.
        || res.body().size_hint().exact().is_none()
    {
        return res;
    }
    let (mut parts, body) = res.into_parts();
    let Ok(bytes) = to_bytes(body, usize::MAX).await else {
        return Response::from_parts(parts, Body::empty());
    };
    // A HEAD answer whose body is already gone: nothing to hash.
    if bytes.is_empty() && *method == Method::HEAD {
        return Response::from_parts(parts, Body::empty());
    }
    let hash = Sha256::digest(&bytes);
    if parts.extensions.get::<KeepEncoded>().is_some() {
        parts.extensions.insert(PageDigest(hash.into()));
    }
    let tag: String = hash[..8].iter().map(|b| format!("{b:02x}")).collect();
    let tag = format!("\"{tag}\"");
    if let Ok(value) = HeaderValue::from_str(&format!("W/{tag}")) {
        parts.headers.insert(header::ETAG, value);
    }
    let matches = request_headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| crate::static_files::none_match(v, &tag));
    if !matches {
        return Response::from_parts(parts, Body::from(bytes));
    }
    if min_bytes > 0 && bytes.len() >= min_bytes {
        add_vary(&mut parts.headers);
    }
    parts.status = StatusCode::NOT_MODIFIED;
    parts.headers.remove(header::CONTENT_TYPE);
    parts.headers.remove(header::CONTENT_LENGTH);
    Response::from_parts(parts, Body::empty())
}

/// Adds Accept-Encoding to `Vary`, next to the names the app has set: a
/// cache that only hears about the encoding would give one visitor
/// another's answer.
fn add_vary(headers: &mut HeaderMap) {
    const NAME: &str = "Accept-Encoding";
    let set: Vec<String> = headers
        .get_all(header::VARY)
        .iter()
        .map(|v| String::from_utf8_lossy(v.as_bytes()).trim().to_string())
        .filter(|v| !v.is_empty())
        .collect();
    let set = set.join(", ");
    if set
        .split(',')
        .any(|name| name.trim() == "*" || name.trim().eq_ignore_ascii_case(NAME))
    {
        return;
    }
    let all = if set.is_empty() {
        NAME.to_string()
    } else {
        format!("{set}, {NAME}")
    };
    if let Ok(value) = HeaderValue::from_str(&all) {
        headers.insert(header::VARY, value);
    } else {
        headers.append(header::VARY, HeaderValue::from_static(NAME));
    }
}

/// Compresses a JSON or HTML response of at least `min_bytes`, as
/// `@tylix/core` does (`res.json()`, and an HTML body ended in one piece):
/// brotli (quality 4) when accepted, else gzip (level 5).
pub(crate) async fn compress_body(res: Response, request_headers: &HeaderMap, min_bytes: usize) -> Response {
    if min_bytes == 0
        || res.headers().contains_key(header::CONTENT_ENCODING)
        // A static file (static_files.rs) is compressed there, or not at all.
        || res.headers().contains_key(header::ACCEPT_RANGES)
        || res.headers().contains_key(header::CONTENT_RANGE)
        || !(is_json(res.headers()) || is_html(res.headers()))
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
    add_vary(&mut parts.headers);
    let Some(encoding) = pick_encoding(request_headers) else {
        return Response::from_parts(parts, Body::from(bytes));
    };
    let key = parts.extensions.get::<PageDigest>().map(|d| (d.0, encoding));
    let send = |mut parts: axum::http::response::Parts, body: Bytes| {
        parts
            .headers
            .insert(header::CONTENT_ENCODING, HeaderValue::from_static(encoding));
        parts
            .headers
            .insert(header::CONTENT_LENGTH, HeaderValue::from(body.len()));
        Response::from_parts(parts, Body::from(body))
    };
    let kept = key.and_then(|key| ENCODED.lock().expect("encoded copies").get(&key));
    if let Some(body) = kept {
        return send(parts, body);
    }
    // A big body is compressed on the blocking pool, so one large JSON
    // response doesn't hold up the other requests on this worker thread.
    let result = if bytes.len() >= OFF_THREAD_BYTES {
        let input = bytes.clone();
        tokio::task::spawn_blocking(move || Encoder::new(encoding, input.len()).whole(&input))
            .await
            .unwrap_or_else(|err| Err(std::io::Error::other(err)))
    } else {
        Encoder::new(encoding, bytes.len()).whole(&bytes)
    };
    let compressed = match result {
        Ok(out) => out,
        Err(_) => return Response::from_parts(parts, Body::from(bytes)),
    };
    if let Some(key) = key {
        ENCODED.lock().expect("encoded copies").keep(key, compressed.clone());
    }
    send(parts, compressed)
}

/// Compresses a streamed HTML page (a server render sent in pieces) when
/// the request accepts it, whatever its size, as `streamPart()` in
/// `@tylix/cli` does: each piece is flushed, so it arrives when it would
/// uncompressed.
pub(crate) fn compress_stream(res: Response, request_headers: &HeaderMap, min_bytes: usize) -> Response {
    if min_bytes == 0 || res.headers().contains_key(header::CONTENT_ENCODING) || !is_html(res.headers()) {
        return res;
    }
    let (mut parts, body) = res.into_parts();
    add_vary(&mut parts.headers);
    let Some(encoding) = pick_encoding(request_headers) else {
        return Response::from_parts(parts, body);
    };
    parts
        .headers
        .insert(header::CONTENT_ENCODING, HeaderValue::from_static(encoding));
    parts.headers.remove(header::CONTENT_LENGTH);
    let pieces = body.into_data_stream();
    let encoded = futures_util::stream::unfold(Some((pieces, Encoder::new(encoding, 0))), |state| async move {
        let (mut pieces, mut encoder) = state?;
        loop {
            match pieces.next().await {
                Some(Ok(piece)) => match encoder.piece(&piece) {
                    Ok(out) if out.is_empty() => continue,
                    Ok(out) => return Some((Ok(out), Some((pieces, encoder)))),
                    Err(err) => return Some((Err(err), None)),
                },
                Some(Err(err)) => return Some((Err(std::io::Error::other(err)), None)),
                None => return Some((encoder.finish(), None)),
            }
        }
    });
    Response::from_parts(parts, Body::from_stream(encoded))
}

// A brotli or gzip stream: piece() compresses and flushes what it is
// given, finish() ends the stream.
enum Encoder {
    Br(Box<brotli::CompressorWriter<Vec<u8>>>),
    Gzip(flate2::write::GzEncoder<Vec<u8>>),
}

impl Encoder {
    fn new(encoding: &str, size_hint: usize) -> Self {
        if encoding == "br" {
            let mut params = brotli::enc::BrotliEncoderParams {
                quality: BROTLI_QUALITY as i32,
                ..Default::default()
            };
            if size_hint > 0 {
                params.size_hint = size_hint;
            }
            Encoder::Br(Box::new(brotli::CompressorWriter::with_params(
                Vec::new(),
                4096,
                &params,
            )))
        } else {
            Encoder::Gzip(flate2::write::GzEncoder::new(
                Vec::new(),
                flate2::Compression::new(GZIP_LEVEL),
            ))
        }
    }

    fn piece(&mut self, bytes: &[u8]) -> std::io::Result<Bytes> {
        match self {
            Encoder::Br(w) => {
                w.write_all(bytes)?;
                w.flush()?;
                Ok(Bytes::from(std::mem::take(w.get_mut())))
            }
            Encoder::Gzip(w) => {
                w.write_all(bytes)?;
                w.flush()?;
                Ok(Bytes::from(std::mem::take(w.get_mut())))
            }
        }
    }

    // The whole body at once: no flush in between.
    fn whole(mut self, bytes: &[u8]) -> std::io::Result<Bytes> {
        match &mut self {
            Encoder::Br(w) => w.write_all(bytes)?,
            Encoder::Gzip(w) => w.write_all(bytes)?,
        }
        self.finish()
    }

    fn finish(self) -> std::io::Result<Bytes> {
        match self {
            Encoder::Br(w) => Ok(Bytes::from(w.into_inner())),
            Encoder::Gzip(w) => w.finish().map(Bytes::from),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::accepts;

    use super::{Encoder, compress_body, compress_stream};
    use axum::body::{Body, to_bytes};
    use axum::http::{HeaderMap, HeaderValue, header};
    use axum::response::Response;
    use std::io::Read;

    const PAGE: &str = "<!DOCTYPE html><p>Tylix</p><p>Tylix</p><p>Tylix</p><p>Tylix</p><p>Tylix</p>";

    fn page(body: Body) -> Response {
        let mut res = Response::new(body);
        res.headers_mut()
            .insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html"));
        res
    }

    fn accepting(encoding: &'static str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(header::ACCEPT_ENCODING, HeaderValue::from_static(encoding));
        headers
    }

    fn decode(encoding: &str, bytes: &[u8]) -> String {
        let mut out = String::new();
        if encoding == "br" {
            brotli::Decompressor::new(bytes, 4096).read_to_string(&mut out).unwrap();
        } else {
            flate2::read::GzDecoder::new(bytes).read_to_string(&mut out).unwrap();
        }
        out
    }

    #[tokio::test]
    async fn html_bodies_are_compressed_like_json() {
        for encoding in ["br", "gzip"] {
            let res = compress_body(page(Body::from(PAGE)), &accepting(encoding), 16).await;
            assert_eq!(res.headers()[header::CONTENT_ENCODING], encoding);
            assert_eq!(res.headers()[header::VARY], "Accept-Encoding");
            let bytes = to_bytes(res.into_body(), usize::MAX).await.unwrap();
            assert_eq!(decode(encoding, &bytes), PAGE);
        }
        // What the app has in Vary stays there.
        for (set, want) in [
            ("Cookie", "Cookie, Accept-Encoding"),
            ("accept-encoding, Origin", "accept-encoding, Origin"),
            ("*", "*"),
        ] {
            let mut res = page(Body::from(PAGE));
            res.headers_mut().insert(header::VARY, HeaderValue::from_static(set));
            let res = compress_body(res, &accepting("br"), 16).await;
            assert_eq!(res.headers()[header::VARY], want);
            assert_eq!(res.headers().get_all(header::VARY).iter().count(), 1);
        }
        // Too small, or compression off: as it is.
        let small = compress_body(page(Body::from(PAGE)), &accepting("br"), 4096).await;
        assert!(small.headers().get(header::CONTENT_ENCODING).is_none());
        assert!(small.headers().get(header::VARY).is_none());
        let off = compress_body(page(Body::from(PAGE)), &accepting("br"), 0).await;
        assert!(off.headers().get(header::CONTENT_ENCODING).is_none());
        // Plain text isn't compressed.
        let mut text = Response::new(Body::from(PAGE));
        text.headers_mut()
            .insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain"));
        let text = compress_body(text, &accepting("br"), 16).await;
        assert!(text.headers().get(header::CONTENT_ENCODING).is_none());
    }

    #[test]
    fn each_piece_decodes_as_it_arrives() {
        for encoding in ["br", "gzip"] {
            let mut encoder = Encoder::new(encoding, 0);
            let head = encoder.piece(b"<!DOCTYPE html><head>").unwrap();
            // The head alone decodes, before the stream ends.
            let mut partial = String::new();
            if encoding == "br" {
                let _ = brotli::Decompressor::new(&head[..], 4096).read_to_string(&mut partial);
            } else {
                let _ = flate2::read::GzDecoder::new(&head[..]).read_to_string(&mut partial);
            }
            assert_eq!(partial, "<!DOCTYPE html><head>", "{encoding}");
            let rest = encoder.piece(b"<body>done</body>").unwrap();
            let end = encoder.finish().unwrap();
            let all = [&head[..], &rest[..], &end[..]].concat();
            assert_eq!(decode(encoding, &all), "<!DOCTYPE html><head><body>done</body>");
        }
    }

    #[tokio::test]
    async fn streamed_pages_are_compressed_whatever_their_size() {
        let pieces = futures_util::stream::iter([Ok::<_, std::io::Error>("<head>"), Ok("<body>")]);
        let res = compress_stream(page(Body::from_stream(pieces)), &accepting("gzip, br"), 1024);
        assert_eq!(res.headers()[header::CONTENT_ENCODING], "br");
        let bytes = to_bytes(res.into_body(), usize::MAX).await.unwrap();
        assert_eq!(decode("br", &bytes), "<head><body>");
        let plain = compress_stream(page(Body::from("<head>")), &accepting("identity"), 1024);
        assert!(plain.headers().get(header::CONTENT_ENCODING).is_none());
        assert_eq!(plain.headers()[header::VARY], "Accept-Encoding");
    }

    #[tokio::test]
    async fn big_bodies_are_compressed_off_thread_the_same_way() {
        let big = "{\"rows\":[".to_string() + &"{\"id\":1,\"name\":\"row\"},".repeat(8000) + "{}]}";
        assert!(big.len() >= super::OFF_THREAD_BYTES);
        for encoding in ["br", "gzip"] {
            let res = Response::builder()
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(big.clone()))
                .unwrap();
            let res = compress_body(res, &accepting(encoding), 1024).await;
            assert_eq!(res.headers()[header::CONTENT_ENCODING], encoding);
            let bytes = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
            assert_eq!(decode(encoding, &bytes), big);
        }
    }

    #[test]
    fn word_boundaries() {
        assert!(accepts("gzip, deflate, br", "br"));
        assert!(accepts("br;q=1", "br"));
        assert!(!accepts("brotli", "br"));
        assert!(!accepts("xgzip", "gzip"));
    }
}
