//! Messages and MIME, as `@tylix/mail`'s `mime.js` builds them: the same
//! address rules, header encoding, layout and line breaks, so a message
//! sent by either backend is the same message.

use std::sync::LazyLock;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use regex::Regex;
use serde_json::{Map, Value};

use crate::MailError;

/// `{ name, address }`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Address {
    pub name: String,
    pub address: String,
}

fn no_line_breaks<'a>(value: &'a str, label: &str) -> Result<&'a str, MailError> {
    if value.contains(['\r', '\n']) {
        return Err(MailError::Invalid(format!(
            "Invalid {label}: line breaks are not allowed"
        )));
    }
    Ok(value)
}

static NAMED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*(.*?)\s*<([^<>]+)>\s*$").expect("address"));
static EMAIL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[^\s@<>]+@[^\s@<>]+$").expect("email"));

/// `"ada@example.com"` or `"Ada Lovelace <ada@example.com>"`.
pub fn parse_address(input: &str, label: &str) -> Result<Address, MailError> {
    let (name, address) = match NAMED.captures(input) {
        Some(m) => {
            let name = m[1].to_string();
            let name = name
                .strip_prefix('"')
                .and_then(|n| n.strip_suffix('"'))
                .map(str::to_string)
                .unwrap_or(name);
            (name, m[2].to_string())
        }
        None => (String::new(), input.trim().to_string()),
    };
    no_line_breaks(&address, label)?;
    no_line_breaks(&name, &format!("{label} name"))?;
    if !EMAIL.is_match(&address) {
        return Err(MailError::Invalid(format!(
            "Invalid {label}: \"{address}\" is not an email address"
        )));
    }
    Ok(Address { name, address })
}

fn is_plain(s: &str, extra: impl Fn(char) -> bool) -> bool {
    s.chars().all(|c| c.is_ascii_alphanumeric() || c == ' ' || extra(c))
}

/// `formatAddress`.
pub fn format_address(a: &Address) -> String {
    if a.name.is_empty() {
        return a.address.clone();
    }
    if is_plain(&a.name, |_| false) {
        return format!("{} <{}>", a.name, a.address);
    }
    if a.name.chars().all(|c| (' '..='~').contains(&c)) {
        let quoted = a.name.replace('\\', "\\\\").replace('"', "\\\"");
        return format!("\"{quoted}\" <{}>", a.address);
    }
    format!("{} <{}>", encode_header_value(&a.name), a.address)
}

/// RFC 2047 encoded words for non-ASCII header text, at most 45 bytes of
/// text per word, never splitting a character.
pub fn encode_header_value(value: &str) -> String {
    if value.chars().all(|c| (' '..='~').contains(&c)) {
        return value.to_string();
    }
    let mut words = Vec::new();
    let mut chunk = String::new();
    for c in value.chars() {
        if chunk.len() + c.len_utf8() > 45 {
            words.push(std::mem::take(&mut chunk));
        }
        chunk.push(c);
    }
    if !chunk.is_empty() {
        words.push(chunk);
    }
    words
        .iter()
        .map(|w| format!("=?UTF-8?B?{}?=", STANDARD.encode(w.as_bytes())))
        .collect::<Vec<_>>()
        .join("\r\n ")
}

fn base64_lines(bytes: &[u8]) -> String {
    let encoded = STANDARD.encode(bytes);
    encoded
        .as_bytes()
        .chunks(76)
        .map(|c| String::from_utf8_lossy(c).into_owned())
        .collect::<Vec<_>>()
        .join("\r\n")
}

static STRIP_BLOCKS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)<style[\s\S]*?</style>|<script[\s\S]*?</script>|<head[\s\S]*?</head>").expect("blocks")
});
static LINKS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)</a>"#).expect("links"));
static TAGS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]+>").expect("tags"));
static LI: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<li[^>]*>").expect("li"));
static BREAKS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<br\s*/?>|</p>|</div>|</h[1-6]>|</tr>").expect("breaks"));
static TRAILING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[ \t]+\n").expect("trailing"));
static GAPS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\n{3,}").expect("gaps"));

/// `htmlToText`: a readable plain-text part for an HTML body.
pub fn html_to_text(html: &str) -> String {
    let s = STRIP_BLOCKS.replace_all(html, "");
    let s = LINKS.replace_all(&s, |c: &regex::Captures| {
        let href = &c[1];
        let label = TAGS.replace_all(&c[2], "");
        let label = label.trim();
        if !label.is_empty() && label != href {
            format!("{label} ({href})")
        } else {
            href.to_string()
        }
    });
    let s = LI.replace_all(&s, "\n- ");
    let s = BREAKS.replace_all(&s, "\n");
    let s = TAGS.replace_all(&s, "");
    let s = s
        .replace("&nbsp;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&");
    let s = TRAILING.replace_all(&s, "\n");
    let s = GAPS.replace_all(&s, "\n\n");
    s.trim().to_string()
}

/// A file to attach.
#[derive(Debug, Clone)]
pub struct Attachment {
    pub filename: String,
    pub content: Vec<u8>,
    pub content_type: String,
    /// Set for an inline image (`<img src="cid:...">`).
    pub cid: Option<String>,
}

impl Attachment {
    pub fn new(filename: impl Into<String>, content: impl Into<Vec<u8>>) -> Self {
        let filename = filename.into();
        Self {
            content_type: content_type_for(&filename).into(),
            filename,
            content: content.into(),
            cid: None,
        }
    }

    pub fn inline(mut self, cid: impl Into<String>) -> Self {
        self.cid = Some(cid.into());
        self
    }
}

/// `contentTypeFor`.
pub fn content_type_for(filename: &str) -> &'static str {
    let ext = filename
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        "json" => "application/json",
        "csv" => "text/csv",
        "txt" => "text/plain",
        "html" => "text/html",
        "ics" => "text/calendar",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "doc" => "application/msword",
        "xls" => "application/vnd.ms-excel",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        _ => "application/octet-stream",
    }
}

/// A message ready to send (`normalizeMessage`'s shape).
#[derive(Debug, Clone)]
pub struct Normalized {
    pub from: Address,
    pub to: Vec<Address>,
    pub cc: Vec<Address>,
    pub bcc: Vec<Address>,
    pub reply_to: Vec<Address>,
    pub subject: String,
    pub html: String,
    pub text: String,
    pub headers: Vec<(String, String)>,
    pub attachments: Vec<Attachment>,
    pub tags: Map<String, Value>,
    /// The view it was rendered from, and its data.
    pub view: Option<String>,
    pub data: Option<Value>,
}

/// What [`Normalized::check`] needs: the caller's fields.
pub(crate) struct Parts<'a> {
    pub from: &'a str,
    pub to: &'a [String],
    pub cc: &'a [String],
    pub bcc: &'a [String],
    pub reply_to: &'a [String],
    pub subject: &'a str,
    pub html: Option<String>,
    pub text: Option<String>,
    pub headers: &'a [(String, String)],
}

fn list(items: &[String], label: &str) -> Result<Vec<Address>, MailError> {
    items.iter().map(|a| parse_address(a, label)).collect()
}

impl Normalized {
    pub(crate) fn check(p: Parts<'_>) -> Result<Self, MailError> {
        let from = parse_address(p.from, "from address")?;
        let to = list(p.to, "to address")?;
        let cc = list(p.cc, "cc address")?;
        let bcc = list(p.bcc, "bcc address")?;
        if to.len() + cc.len() + bcc.len() == 0 {
            return Err(MailError::Invalid("A message needs at least one recipient".into()));
        }
        let reply_to = list(p.reply_to, "replyTo address")?;
        let subject = no_line_breaks(p.subject, "subject")?.to_string();
        let mut headers = Vec::new();
        for (k, v) in p.headers {
            if k.is_empty() || !k.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
                return Err(MailError::Invalid(format!("Invalid header name \"{k}\"")));
            }
            headers.push((k.clone(), no_line_breaks(v, &format!("header {k}"))?.to_string()));
        }
        let html = p.html.unwrap_or_default();
        let text = p.text.unwrap_or_else(|| {
            if html.is_empty() {
                String::new()
            } else {
                html_to_text(&html)
            }
        });
        Ok(Self {
            from,
            to,
            cc,
            bcc,
            reply_to,
            subject,
            html,
            text,
            headers,
            attachments: Vec::new(),
            tags: Map::new(),
            view: None,
            data: None,
        })
    }

    /// Every recipient: to, cc and bcc.
    pub fn recipients(&self) -> impl Iterator<Item = &Address> {
        self.to.iter().chain(&self.cc).chain(&self.bcc)
    }
}

/// A built message: the raw text, its id and the SMTP envelope.
#[derive(Debug, Clone)]
pub struct Mime {
    pub raw: String,
    pub message_id: String,
    pub envelope_from: String,
    pub envelope_to: Vec<String>,
}

fn boundary() -> String {
    let mut bytes = [0u8; 12];
    let _ = getrandom::fill(&mut bytes);
    format!("tylix-{}", hex::encode(bytes))
}

fn text_part(kind: &str, body: &str) -> String {
    [
        format!("Content-Type: {kind}; charset=utf-8"),
        "Content-Transfer-Encoding: base64".into(),
        String::new(),
        base64_lines(body.as_bytes()),
    ]
    .join("\r\n")
}

fn filename_param(name: &str) -> String {
    if name.chars().all(|c| (' '..='~').contains(&c)) {
        format!("filename=\"{}\"", name.replace('\\', "\\\\").replace('"', "\\\""))
    } else {
        format!("filename*=UTF-8''{}", encode_uri_component(name))
    }
}

/// `encodeURIComponent`.
pub fn encode_uri_component(value: &str) -> String {
    let mut out = String::new();
    for b in value.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn attachment_part(a: &Attachment, inline: bool) -> String {
    let safe: String = a
        .filename
        .chars()
        .map(|c| {
            if (' '..='~').contains(&c) && c != '"' && c != '\\' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let mut lines = vec![
        format!("Content-Type: {}; name=\"{safe}\"", a.content_type),
        "Content-Transfer-Encoding: base64".into(),
        format!(
            "Content-Disposition: {}; {}",
            if inline { "inline" } else { "attachment" },
            filename_param(&a.filename)
        ),
    ];
    if inline {
        lines.push(format!("Content-ID: <{}>", a.cid.as_deref().unwrap_or_default()));
    }
    lines.push(String::new());
    lines.push(base64_lines(&a.content));
    lines.join("\r\n")
}

fn multipart(kind: &str, parts: Vec<String>) -> String {
    let b = boundary();
    let mut lines = vec![
        format!("Content-Type: multipart/{kind}; boundary=\"{b}\""),
        String::new(),
    ];
    for p in parts {
        lines.push(format!("--{b}"));
        lines.push(p);
    }
    lines.push(format!("--{b}--"));
    lines.join("\r\n")
}

// Date.prototype.toUTCString() with "+0000" for "GMT".
fn rfc5322_date(ms: i64) -> String {
    const DAYS: [&str; 7] = ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"];
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let iso = tylix_core::time::iso_from_ms(ms);
    let day = DAYS[(ms.div_euclid(86_400_000).rem_euclid(7)) as usize];
    let month: usize = iso[5..7].parse().unwrap_or(1);
    format!(
        "{day}, {} {} {} {} +0000",
        &iso[8..10],
        MONTHS[month - 1],
        &iso[0..4],
        &iso[11..19]
    )
}

/// `buildMime`: the raw RFC 5322 message.
pub fn build_mime(msg: &Normalized) -> Mime {
    let domain = msg.from.address.split('@').nth(1).unwrap_or("localhost");
    let id = format!("<{}@{domain}>", uuid::Uuid::new_v4());
    let join = |list: &[Address]| list.iter().map(format_address).collect::<Vec<_>>().join(", ");
    let mut headers = vec![format!("From: {}", format_address(&msg.from))];
    if !msg.to.is_empty() {
        headers.push(format!("To: {}", join(&msg.to)));
    }
    if !msg.cc.is_empty() {
        headers.push(format!("Cc: {}", join(&msg.cc)));
    }
    // Bcc recipients are only in the envelope, never in the headers.
    if !msg.reply_to.is_empty() {
        headers.push(format!("Reply-To: {}", join(&msg.reply_to)));
    }
    headers.push(format!("Subject: {}", encode_header_value(&msg.subject)));
    headers.push(format!("Date: {}", rfc5322_date(tylix_core::time::now_ms())));
    headers.push(format!("Message-ID: {id}"));
    headers.push("MIME-Version: 1.0".into());
    for (k, v) in &msg.headers {
        headers.push(format!("{k}: {}", encode_header_value(v)));
    }

    let inline: Vec<&Attachment> = msg.attachments.iter().filter(|a| a.cid.is_some()).collect();
    let regular: Vec<&Attachment> = msg.attachments.iter().filter(|a| a.cid.is_none()).collect();
    let mut body = if msg.html.is_empty() {
        text_part("text/plain", &msg.text)
    } else {
        multipart(
            "alternative",
            vec![text_part("text/plain", &msg.text), text_part("text/html", &msg.html)],
        )
    };
    if !inline.is_empty() {
        let mut parts = vec![body];
        parts.extend(inline.iter().map(|a| attachment_part(a, true)));
        body = multipart("related", parts);
    }
    if !regular.is_empty() {
        let mut parts = vec![body];
        parts.extend(regular.iter().map(|a| attachment_part(a, false)));
        body = multipart("mixed", parts);
    }
    Mime {
        raw: format!("{}\r\n{body}\r\n", headers.join("\r\n")),
        message_id: id,
        envelope_from: msg.from.address.clone(),
        envelope_to: msg.recipients().map(|a| a.address.clone()).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_like_node() {
        let a = parse_address("\"Ada L.\" <ada@example.com>", "to").unwrap();
        assert_eq!(a.name, "Ada L.");
        assert_eq!(format_address(&a), "\"Ada L.\" <ada@example.com>");
        assert_eq!(
            format_address(&parse_address("Ada Lovelace <ada@example.com>", "to").unwrap()),
            "Ada Lovelace <ada@example.com>"
        );
        assert!(parse_address("not an address", "to").is_err());
        assert!(parse_address("a@b.c\r\nBcc: x@y.z", "to").is_err());
        assert_eq!(encode_header_value("Café"), "=?UTF-8?B?Q2Fmw6k=?=");
        assert_eq!(rfc5322_date(0), "Thu, 01 Jan 1970 00:00:00 +0000");
        assert_eq!(rfc5322_date(1_795_000_000_000), "Wed, 18 Nov 2026 11:06:40 +0000");
    }

    #[test]
    fn text_from_html() {
        assert_eq!(
            html_to_text("<style>x</style><p>Hi &amp; bye</p><a href=\"https://x.io\">Go</a><ul><li>one</li></ul>"),
            "Hi & bye\nGo (https://x.io)\n- one"
        );
    }
}
