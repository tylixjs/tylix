//! Sends static files (`public/`, the package folders, a hosted frontend's
//! build) by the rules of `staticFiles.js` in `@tylix/cli` (the
//! `http.static.*` cases in contract/http):
//!
//! - A strong ETag from the contents: the first 16 hex digits of the
//!   SHA-256. A `?v=` equal to the first 10 (the version pages link
//!   stylesheets with) makes a cacheable file immutable.
//! - `If-None-Match` (a list, `W/` ignored, or `*`) answers 304.
//! - One `bytes=` range (`If-Range` with the ETag) answers 206, an
//!   unsatisfiable one 416; several or a malformed one, the whole file.
//! - Text files from `min_bytes` to 8 MiB are compressed when accepted,
//!   once per version, with a weak ETag and `Vary`; never for a range.
//! - Files up to 1 MiB are kept in memory (64 MiB in all); bigger files on
//!   disk are streamed.

use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::response::Response;
use sha2::{Digest, Sha256};
use tokio::sync::OnceCell;
use tylix_pages::{AssetSource, Assets, LocatedAsset};

use crate::request::RequestInfo;

const KEEP_FILE_MAX: u64 = 1024 * 1024;
const KEEP_TOTAL_MAX: usize = 64 * 1024 * 1024;
const COMPRESS_MAX: u64 = 8 * 1024 * 1024;
const IMMUTABLE: &str = "public, max-age=31536000, immutable";
const AN_HOUR: &str = "public, max-age=3600";
const CHUNK: usize = 64 * 1024;
// A streamed file is read in pieces this big on the blocking pool, one
// ahead of the socket: fewer hops between threads than tokio::fs's reads
// (a quarter of them), and at most about 768 KB per response in memory.
const STREAM_CHUNK: usize = 256 * 1024;
const STREAM_AHEAD: usize = 1;

struct Entry {
    // Size and modification time of a file on disk (None: from a pack).
    stamp: Option<(u64, Option<SystemTime>)>,
    size: u64,
    hash: String,
    // Shared, so a response (or a range of it) is a view, not a copy.
    bytes: Option<Bytes>,
    br: OnceCell<Bytes>,
    gzip: OnceCell<Bytes>,
}

#[derive(Default)]
pub(crate) struct StaticFiles {
    files: Mutex<HashMap<String, Arc<Entry>>>,
}

fn compressible(content_type: &str) -> bool {
    content_type.starts_with("text/")
        || [
            "application/javascript",
            "application/json",
            "application/xml",
            "application/manifest+json",
            "image/svg+xml",
        ]
        .iter()
        .any(|t| content_type.starts_with(t))
}

fn accepts(accept_encoding: &str, name: &str) -> bool {
    let word = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
    accept_encoding.match_indices(name).any(|(at, _)| {
        !word(accept_encoding[..at].chars().next_back()) && !word(accept_encoding[at + name.len()..].chars().next())
    })
}

pub(crate) fn none_match(header: &str, tag: &str) -> bool {
    header.trim() == "*" || header.split(',').any(|t| t.trim().trim_start_matches("W/") == tag)
}

#[derive(Debug, PartialEq)]
pub(crate) enum Range {
    Bytes(u64, u64),
    Unsatisfiable,
}

/// The one range of a `Range` header, or None to send the whole file.
pub(crate) fn parse_range(header: &str, size: u64) -> Option<Range> {
    let spec = header.trim().strip_prefix("bytes=")?;
    let (first, last) = spec.split_once('-')?;
    let digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    if !digits(first) || !digits(last) || (first.is_empty() && last.is_empty()) {
        return None;
    }
    if first.is_empty() {
        let suffix: u64 = last.parse().ok()?;
        if suffix == 0 || size == 0 {
            return Some(Range::Unsatisfiable);
        }
        return Some(Range::Bytes(size.saturating_sub(suffix), size - 1));
    }
    let start: u64 = first.parse().ok()?;
    if start >= size {
        return Some(Range::Unsatisfiable);
    }
    let end = if last.is_empty() {
        size - 1
    } else {
        last.parse::<u64>().ok()?.min(size - 1)
    };
    if end < start {
        None
    } else {
        Some(Range::Bytes(start, end))
    }
}

fn query_param<'a>(url: &'a str, name: &str) -> Option<&'a str> {
    let query = &url[url.find('?')? + 1..];
    query.split('&').find_map(|pair| {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        (key == name).then_some(value)
    })
}

fn sha256_file(path: &std::path::Path) -> std::io::Result<String> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; CHUNK];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn encode(encoding: &str, bytes: &[u8]) -> std::io::Result<Vec<u8>> {
    use std::io::Write;
    if encoding == "br" {
        let mut out = Vec::new();
        let params = brotli::enc::BrotliEncoderParams {
            quality: 9,
            size_hint: bytes.len(),
            ..Default::default()
        };
        brotli::BrotliCompress(&mut &bytes[..], &mut out, &params)?;
        Ok(out)
    } else {
        let mut w = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::new(9));
        w.write_all(bytes)?;
        w.finish()
    }
}

fn set(res: &mut Response, name: header::HeaderName, value: &str) {
    if let Ok(value) = HeaderValue::from_str(value) {
        res.headers_mut().insert(name, value);
    }
}

impl StaticFiles {
    async fn describe(&self, key: &str, located: &LocatedAsset) -> Option<Arc<Entry>> {
        let stamp = match &located.source {
            AssetSource::File { size, modified, .. } => Some((*size, *modified)),
            AssetSource::Bytes(_) => None,
        };
        if let Some(entry) = self.files.lock().ok()?.get(key)
            && entry.stamp == stamp
        {
            return Some(entry.clone());
        }
        let entry = match &located.source {
            AssetSource::Bytes(bytes) => Entry {
                stamp,
                size: bytes.len() as u64,
                hash: hex::encode(Sha256::digest(bytes)),
                bytes: Some(Bytes::copy_from_slice(bytes)),
                br: OnceCell::new(),
                gzip: OnceCell::new(),
            },
            AssetSource::File { path, size, .. } if *size <= KEEP_FILE_MAX => {
                let bytes = tokio::fs::read(path).await.ok()?;
                Entry {
                    stamp,
                    size: bytes.len() as u64,
                    hash: hex::encode(Sha256::digest(&bytes)),
                    bytes: Some(Bytes::from(bytes)),
                    br: OnceCell::new(),
                    gzip: OnceCell::new(),
                }
            }
            AssetSource::File { path, size, .. } => {
                let path = path.clone();
                let hash = tokio::task::spawn_blocking(move || sha256_file(&path))
                    .await
                    .ok()?
                    .ok()?;
                Entry {
                    stamp,
                    size: *size,
                    hash,
                    bytes: None,
                    br: OnceCell::new(),
                    gzip: OnceCell::new(),
                }
            }
        };
        let entry = Arc::new(entry);
        if let Ok(mut files) = self.files.lock() {
            // Over budget: start again (rare: 64 MiB of small files).
            let kept: usize = files
                .values()
                .filter_map(|e| e.bytes.as_ref().map(|b| b.len() * 2))
                .sum();
            if kept > KEEP_TOTAL_MAX {
                files.clear();
            }
            files.insert(key.to_string(), entry.clone());
        }
        Some(entry)
    }

    async fn encoded(entry: &Entry, located: &LocatedAsset, encoding: &'static str) -> Option<Bytes> {
        let cell = if encoding == "br" { &entry.br } else { &entry.gzip };
        cell.get_or_try_init(|| async {
            let bytes: Bytes = match (&entry.bytes, &located.source) {
                (Some(bytes), _) => bytes.clone(),
                (None, AssetSource::File { path, .. }) => Bytes::from(tokio::fs::read(path).await.map_err(|_| ())?),
                (None, AssetSource::Bytes(bytes)) => Bytes::copy_from_slice(bytes),
            };
            tokio::task::spawn_blocking(move || encode(encoding, &bytes))
                .await
                .map_err(|_| ())?
                .map(Bytes::from)
                .map_err(|_| ())
        })
        .await
        .ok()
        .cloned()
    }

    /// The response for a static file at `info.path`, if there is one.
    pub(crate) async fn respond(
        &self,
        assets: &Assets,
        info: &RequestInfo,
        headers: &HeaderMap,
        min_bytes: usize,
        production: bool,
    ) -> Option<Response> {
        let located = assets.locate(&info.path)?;
        let key = match &located.source {
            AssetSource::File { path, .. } => path.to_string_lossy().into_owned(),
            AssetSource::Bytes(_) => format!("\0pack{}", info.path),
        };
        let entry = self.describe(&key, &located).await?;
        let size = entry.size;
        let tag = format!("\"{}\"", &entry.hash[..16]);
        let base = if located.immutable {
            Some(IMMUTABLE)
        } else if production || located.client {
            Some(AN_HOUR)
        } else {
            None
        };
        let cache = match base {
            Some(_) if query_param(&info.url, "v") == Some(&entry.hash[..10]) => Some(IMMUTABLE),
            other => other,
        };
        let compress =
            min_bytes > 0 && compressible(located.content_type) && size >= min_bytes as u64 && size <= COMPRESS_MAX;
        let header_str = |name: header::HeaderName| headers.get(name).and_then(|v| v.to_str().ok());

        let mut range = None;
        if info.method == Method::GET
            && let Some(value) = header_str(header::RANGE)
            && header_str(header::IF_RANGE).is_none_or(|if_range| if_range == tag)
        {
            range = parse_range(value, size);
        }
        let accepted = header_str(header::ACCEPT_ENCODING).unwrap_or_default();
        let encoding = if compress && range.is_none() {
            if accepts(accepted, "br") {
                Some("br")
            } else if accepts(accepted, "gzip") {
                Some("gzip")
            } else {
                None
            }
        } else {
            None
        };

        let mut res = Response::new(Body::empty());
        if range == Some(Range::Unsatisfiable) {
            *res.status_mut() = StatusCode::RANGE_NOT_SATISFIABLE;
            set(&mut res, header::CONTENT_RANGE, &format!("bytes */{size}"));
            set(&mut res, header::CONTENT_LENGTH, "0");
            return Some(res);
        }
        if compress {
            set(&mut res, header::VARY, "Accept-Encoding");
        }
        if let Some(cache) = cache {
            set(&mut res, header::CACHE_CONTROL, cache);
        }
        let etag = if encoding.is_some() {
            format!("W/{tag}")
        } else {
            tag.clone()
        };
        set(&mut res, header::ETAG, &etag);
        if header_str(header::IF_NONE_MATCH).is_some_and(|v| none_match(v, &tag)) {
            *res.status_mut() = StatusCode::NOT_MODIFIED;
            return Some(res);
        }
        set(&mut res, header::CONTENT_TYPE, located.content_type);
        set(&mut res, header::ACCEPT_RANGES, "bytes");
        let head = info.method == Method::HEAD;

        if let Some(encoding) = encoding
            && let Some(body) = Self::encoded(&entry, &located, encoding).await
        {
            set(&mut res, header::CONTENT_ENCODING, encoding);
            set(&mut res, header::CONTENT_LENGTH, &body.len().to_string());
            if !head {
                *res.body_mut() = Body::from(body);
            }
            return Some(res);
        }
        // Compression failed: the file as it is, with a strong ETag.
        set(&mut res, header::ETAG, &tag);

        let (start, end) = match range {
            Some(Range::Bytes(start, end)) => (start, end),
            _ => (0, size.saturating_sub(1)),
        };
        if range.is_some() {
            *res.status_mut() = StatusCode::PARTIAL_CONTENT;
            set(&mut res, header::CONTENT_RANGE, &format!("bytes {start}-{end}/{size}"));
        }
        let length = if size == 0 { 0 } else { end - start + 1 };
        set(&mut res, header::CONTENT_LENGTH, &length.to_string());
        if head || size == 0 {
            return Some(res);
        }
        *res.body_mut() = match (&entry.bytes, &located.source) {
            (Some(bytes), _) => Body::from(bytes.slice(start as usize..=end as usize)),
            (None, AssetSource::File { path, .. }) => {
                let mut file = std::fs::File::open(path).ok()?;
                let (tx, rx) = tokio::sync::mpsc::channel::<std::io::Result<Bytes>>(STREAM_AHEAD);
                tokio::task::spawn_blocking(move || {
                    if let Err(err) = file.seek(SeekFrom::Start(start)) {
                        let _ = tx.blocking_send(Err(err));
                        return;
                    }
                    let mut left = length;
                    while left > 0 {
                        let mut buf = vec![0u8; STREAM_CHUNK.min(left as usize)];
                        match file.read(&mut buf) {
                            Ok(0) => break,
                            Ok(n) => {
                                buf.truncate(n);
                                left -= n as u64;
                                // The client went away: stop reading.
                                if tx.blocking_send(Ok(Bytes::from(buf))).is_err() {
                                    break;
                                }
                            }
                            Err(err) => {
                                let _ = tx.blocking_send(Err(err));
                                break;
                            }
                        }
                    }
                });
                Body::from_stream(futures_util::stream::unfold(rx, |mut rx| async move {
                    rx.recv().await.map(|item| (item, rx))
                }))
            }
            (None, AssetSource::Bytes(bytes)) => {
                Body::from(Bytes::copy_from_slice(&bytes[start as usize..=end as usize]))
            }
        };
        Some(res)
    }
}

#[cfg(test)]
mod tests {
    use super::{Range, none_match, parse_range, query_param};

    #[test]
    fn ranges() {
        assert_eq!(parse_range("bytes=0-99", 1000), Some(Range::Bytes(0, 99)));
        assert_eq!(parse_range("bytes=900-", 1000), Some(Range::Bytes(900, 999)));
        assert_eq!(parse_range("bytes=-50", 1000), Some(Range::Bytes(950, 999)));
        assert_eq!(parse_range("bytes=-5000", 1000), Some(Range::Bytes(0, 999)));
        assert_eq!(parse_range("bytes=990-5000", 1000), Some(Range::Bytes(990, 999)));
        assert_eq!(parse_range("bytes=1000-", 1000), Some(Range::Unsatisfiable));
        assert_eq!(parse_range("bytes=-0", 1000), Some(Range::Unsatisfiable));
        assert_eq!(parse_range("bytes=5-1", 1000), None);
        assert_eq!(parse_range("bytes=0-1,5-6", 1000), None);
        assert_eq!(parse_range("bytes=abc", 1000), None);
        assert_eq!(parse_range("items=0-1", 1000), None);
        assert_eq!(parse_range("bytes=-", 1000), None);
    }

    #[test]
    fn conditions_and_versions() {
        assert!(none_match("*", "\"a\""));
        assert!(none_match("\"x\", W/\"a\"", "\"a\""));
        assert!(!none_match("\"b\"", "\"a\""));
        assert_eq!(query_param("/s.css?x=1&v=abc", "v"), Some("abc"));
        assert_eq!(query_param("/s.css", "v"), None);
    }
}
