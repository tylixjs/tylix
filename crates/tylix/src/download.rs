//! Files to download, with `res.download()`'s headers.

use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};

/// How a download is sent.
#[derive(Debug, Clone, Default)]
pub struct DownloadOptions {
    /// Shows the file in the browser instead of saving it.
    pub inline: bool,
    /// Replaces the type the filename gives.
    pub content_type: Option<String>,
}

// The content types res.download() picks from the filename.
fn content_type_for(ext: &str) -> Option<&'static str> {
    Some(match ext {
        "pdf" => "application/pdf",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "csv" => "text/csv; charset=utf-8",
        "json" => "application/json",
        "txt" => "text/plain; charset=utf-8",
        "zip" => "application/zip",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "svg" => "image/svg+xml",
        "html" => "text/html; charset=utf-8",
        "ics" => "text/calendar; charset=utf-8",
        _ => return None,
    })
}

/// `data` as a file to download, with `res.download()`'s headers:
/// `Content-Type` from the filename, `Content-Disposition` with an ASCII
/// filename and the UTF-8 one, `X-Content-Type-Options: nosniff`.
pub fn download(data: Vec<u8>, filename: &str, options: DownloadOptions) -> Response {
    let filename = if filename.is_empty() { "download" } else { filename };
    let name: String = filename
        .chars()
        .map(|c| if matches!(c, '"' | '\\' | '\r' | '\n') { '_' } else { c })
        .collect();
    // Every character outside printable ASCII becomes "_", one per UTF-16
    // unit, as the JS replace does.
    let mut ascii = String::with_capacity(name.len());
    for c in name.chars() {
        if (' '..='~').contains(&c) {
            ascii.push(c);
        } else {
            ascii.extend(std::iter::repeat_n('_', c.len_utf16()));
        }
    }
    let kind = options.content_type.unwrap_or_else(|| {
        let ext = name
            .rsplit_once('.')
            .map_or(name.as_str(), |(_, ext)| ext)
            .to_ascii_lowercase();
        content_type_for(&ext).unwrap_or("application/octet-stream").to_string()
    });
    let disposition = format!(
        "{}; filename=\"{ascii}\"; filename*=UTF-8''{}",
        if options.inline { "inline" } else { "attachment" },
        tylix_mail::mime::encode_uri_component(&name)
    );
    let mut res = (StatusCode::OK, data).into_response();
    let headers = res.headers_mut();
    if let Ok(v) = HeaderValue::from_str(&kind) {
        headers.insert(header::CONTENT_TYPE, v);
    }
    if let Ok(v) = HeaderValue::from_str(&disposition) {
        headers.insert(header::CONTENT_DISPOSITION, v);
    }
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn headers_as_res_download_sets_them() {
        let res = download(b"%PDF".to_vec(), "Rapport “été” 2026.pdf", DownloadOptions::default());
        let h = res.headers();
        assert_eq!(h["content-type"], "application/pdf");
        assert_eq!(h["x-content-type-options"], "nosniff");
        assert_eq!(
            h["content-disposition"],
            "attachment; filename=\"Rapport _\u{e9}t\u{e9}_ 2026.pdf\"; filename*=UTF-8''Rapport%20%E2%80%9C%C3%A9t%C3%A9%E2%80%9D%202026.pdf"
                .replace('\u{e9}', "_")
        );
        let inline = download(
            Vec::new(),
            "",
            DownloadOptions {
                inline: true,
                content_type: None,
            },
        );
        assert_eq!(inline.headers()["content-type"], "application/octet-stream");
        assert!(
            inline.headers()["content-disposition"]
                .to_str()
                .unwrap()
                .starts_with("inline; filename=\"download\"")
        );
    }
}
