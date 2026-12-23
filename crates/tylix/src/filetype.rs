//! What an uploaded file is, from its first bytes (contract/http/uploads.md,
//! "The type of a file"). The Node and Go servers have the same table.
use std::sync::LazyLock;

use regex::Regex;

pub(crate) const SNIFF_BYTES: usize = 512;
const UNKNOWN: &str = "application/octet-stream";

// The extension a stored file gets, by type.
const EXTENSIONS: [(&str, &str); 30] = [
    ("image/png", ".png"),
    ("image/jpeg", ".jpg"),
    ("image/gif", ".gif"),
    ("image/webp", ".webp"),
    ("image/avif", ".avif"),
    ("image/heic", ".heic"),
    ("image/bmp", ".bmp"),
    ("image/tiff", ".tiff"),
    ("image/x-icon", ".ico"),
    ("application/pdf", ".pdf"),
    ("application/zip", ".zip"),
    ("application/gzip", ".gz"),
    ("video/mp4", ".mp4"),
    ("video/quicktime", ".mov"),
    ("video/webm", ".webm"),
    ("audio/mpeg", ".mp3"),
    ("audio/wav", ".wav"),
    ("audio/ogg", ".ogg"),
    ("audio/flac", ".flac"),
    ("text/plain", ".txt"),
    ("text/csv", ".csv"),
    ("text/markdown", ".md"),
    ("application/json", ".json"),
    ("application/epub+zip", ".epub"),
    (
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ".docx",
    ),
    (
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ".xlsx",
    ),
    (
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        ".pptx",
    ),
    ("application/vnd.oasis.opendocument.text", ".odt"),
    ("application/vnd.oasis.opendocument.spreadsheet", ".ods"),
    ("application/vnd.oasis.opendocument.presentation", ".odp"),
];

// Types known by their bytes: a file that claims one without having them
// isn't one.
const SIGNED: [&str; 21] = [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/avif",
    "image/heic",
    "image/bmp",
    "image/tiff",
    "image/x-icon",
    "application/pdf",
    "application/zip",
    "application/gzip",
    "video/mp4",
    "video/quicktime",
    "video/webm",
    "audio/mpeg",
    "audio/wav",
    "audio/ogg",
    "audio/flac",
    "text/html",
    "image/svg+xml",
];

fn re(source: &str) -> Regex {
    Regex::new(source).expect("a valid pattern")
}

static ZIPPED: LazyLock<Regex> = LazyLock::new(|| {
    re(r"^application/(?:vnd\.openxmlformats-officedocument\.|vnd\.oasis\.opendocument\.|epub\+zip$)")
});
static MIME: LazyLock<Regex> = LazyLock::new(|| re(r"^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$"));
// Before a document's first tag: comments, an XML declaration.
static BEFORE_MARKUP: LazyLock<Regex> =
    LazyLock::new(|| re(r"^(?:<\?xml[^>]*>|<!--(?s:.*?)-->|<!doctype svg[^>]*>)[ \t\r\n]*"));
static SVG: LazyLock<Regex> = LazyLock::new(|| re(r"^<svg[ \t\r\n>/]"));
static HTML: LazyLock<Regex> =
    LazyLock::new(|| re(r"^<(?:!doctype html|html|head|body|script|iframe|style|title)[ \t\r\n>/]"));

fn signature(head: &[u8]) -> Option<&'static str> {
    let at = |offset: usize, text: &[u8]| head.get(offset..offset + text.len()) == Some(text);
    Some(match () {
        () if at(0, b"\x89PNG\r\n\x1a\n") => "image/png",
        () if at(0, b"\xff\xd8\xff") => "image/jpeg",
        () if at(0, b"GIF87a") || at(0, b"GIF89a") => "image/gif",
        () if at(0, b"RIFF") && at(8, b"WEBP") => "image/webp",
        () if at(0, b"RIFF") && at(8, b"WAVE") => "audio/wav",
        () if at(4, b"ftyp") => match head.get(8..12).unwrap_or_default() {
            b"avif" | b"avis" => "image/avif",
            b"heic" | b"heix" | b"heim" | b"heis" | b"mif1" | b"msf1" => "image/heic",
            b"qt  " => "video/quicktime",
            _ => "video/mp4",
        },
        () if at(0, b"BM") && at(6, &[0; 4]) => "image/bmp",
        () if at(0, b"II*\0") || at(0, b"MM\0*") => "image/tiff",
        () if at(0, &[0, 0, 1, 0]) => "image/x-icon",
        () if at(0, b"%PDF-") => "application/pdf",
        () if at(0, b"PK\x03\x04") || at(0, b"PK\x05\x06") => "application/zip",
        () if at(0, b"\x1f\x8b") => "application/gzip",
        () if at(0, b"\x1aE\xdf\xa3") => "video/webm",
        () if at(0, b"ID3") || at(0, b"\xff\xfb") || at(0, b"\xff\xf3") || at(0, b"\xff\xf2") => "audio/mpeg",
        () if at(0, b"OggS") => "audio/ogg",
        () if at(0, b"fLaC") => "audio/flac",
        () => return markup(head),
    })
}

// Markup, by its first tag: past a byte order mark, spaces, comments and an
// XML declaration.
fn markup(head: &[u8]) -> Option<&'static str> {
    let head = head.strip_prefix(b"\xef\xbb\xbf").unwrap_or(head);
    let text = String::from_utf8_lossy(head).to_ascii_lowercase();
    let mut text = text.trim_start_matches([' ', '\t', '\r', '\n']);
    while let Some(skipped) = BEFORE_MARKUP.find(text) {
        text = &text[skipped.end()..];
    }
    if SVG.is_match(text) {
        Some("image/svg+xml")
    } else if HTML.is_match(text) {
        Some("text/html")
    } else {
        None
    }
}

pub(crate) fn file_type(head: &[u8], claimed: &str) -> String {
    let said = claimed
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let zipped = ZIPPED.is_match(&said);
    match signature(head) {
        Some("application/zip") if zipped => said,
        Some(found) => found.into(),
        None if MIME.is_match(&said) && !SIGNED.contains(&said.as_str()) && !zipped => said,
        None => UNKNOWN.into(),
    }
}

pub(crate) fn type_allowed(kind: &str, types: &[String]) -> bool {
    types.is_empty()
        || types.iter().any(|t| {
            t == kind
                || t == "*/*"
                || t.strip_suffix('*')
                    .is_some_and(|p| p.ends_with('/') && kind.starts_with(p))
        })
}

pub(crate) fn extension_of(kind: &str) -> &'static str {
    EXTENSIONS.iter().find(|(t, _)| *t == kind).map_or(".bin", |(_, e)| e)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_is_what_its_bytes_say() {
        let docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
        for (bytes, claimed, expected) in [
            (&b"\x89PNG\r\n\x1a\nxx"[..], "text/plain", "image/png"),
            (b"hello", "image/png", UNKNOWN),
            (b"a,b", "text/csv; charset=utf-8", "text/csv"),
            (b"PK\x03\x04", docx, docx),
            (b"nope", docx, UNKNOWN),
            (b" <!-- x --><SVG onload=1>", "image/png", "image/svg+xml"),
            (b"\n<script>", "text/plain", "text/html"),
            (b"", "", UNKNOWN),
        ] {
            assert_eq!(file_type(bytes, claimed), expected, "{claimed}");
        }
        assert!(type_allowed("image/png", &["image/*".into()]));
        assert!(!type_allowed("imagex/png", &["image/*".into()]));
        assert_eq!(
            (extension_of("text/csv"), extension_of("image/svg+xml")),
            (".csv", ".bin")
        );
    }
}
