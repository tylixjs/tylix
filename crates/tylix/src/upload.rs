//! File uploads (contract/http/uploads.md): a route says what it takes with
//! `.upload(rules)`, and its handler gets an [`Upload`].
//!
//! ```ignore
//! r.post("/api/covers", store_cover)
//!     .auth()
//!     .upload(UploadRules::new().max_bytes(2 << 20).types(["image/*"]));
//!
//! async fn store_cover(ctx: Ctx, upload: Upload) -> Result<Json<StoredFile>, Error> {
//!     let cover = upload
//!         .file("cover")
//!         .ok_or_else(|| Error::validation([("cover", "Choose a picture.")]))?;
//!     Ok(Json(cover.store(&ctx, "covers").await?))
//! }
//! ```
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Once};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::{FromRequestParts, Request};
use axum::http::request::Parts;
use axum::http::{HeaderValue, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use http_body_util::BodyExt;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use tokio::time::{Instant, timeout_at};
use tylix_http::{BodyLimits, Error, JsonBody, UnreadBody};

use crate::filetype::{SNIFF_BYTES, extension_of, file_type, type_allowed};
use crate::multipart::{Event, InvalidFormData, Part, Splitter, boundary};
use crate::shared::Shared;
use crate::storage::Source;
use crate::{Ctx, random_hex};

const MB: u64 = 1 << 20;
const LEFTOVER_AGE: Duration = Duration::from_secs(24 * 60 * 60);

/// What a route with `.upload(rules)` accepts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UploadRules {
    max_bytes: u64,
    max_files: usize,
    types: Vec<String>,
}

impl Default for UploadRules {
    fn default() -> Self {
        Self {
            max_bytes: 10 * MB,
            max_files: 10,
            types: Vec::new(),
        }
    }
}

impl UploadRules {
    pub fn new() -> Self {
        Self::default()
    }

    /// Per file (default 10 MB).
    pub fn max_bytes(mut self, bytes: u64) -> Self {
        assert!(bytes > 0, "UploadRules::max_bytes is at least 1");
        self.max_bytes = bytes;
        self
    }

    /// Files in one request (default 10).
    pub fn max_files(mut self, files: usize) -> Self {
        assert!(files > 0, "UploadRules::max_files is at least 1");
        self.max_files = files;
        self
    }

    /// Types allowed, such as `image/png` or `image/*` (default any).
    pub fn types<T: AsRef<str>>(mut self, types: impl IntoIterator<Item = T>) -> Self {
        self.types = types
            .into_iter()
            .map(|t| t.as_ref().trim().to_ascii_lowercase())
            .collect();
        for t in &self.types {
            let valid = t
                .split_once('/')
                .is_some_and(|(kind, sub)| !kind.is_empty() && !sub.is_empty())
                && !t.contains(char::is_whitespace);
            assert!(
                valid,
                "UploadRules::types: {t:?} isn't a type like \"image/png\" or \"image/*\""
            );
        }
        self
    }

    pub(crate) fn describe(&self) -> Value {
        json!({ "maxBytes": self.max_bytes, "maxFiles": self.max_files, "types": self.types })
    }

    fn too_big(&self) -> String {
        format!("The file must be {} or smaller.", size_text(self.max_bytes))
    }

    fn too_many(&self) -> String {
        match self.max_files {
            1 => "Only one file can be uploaded.".into(),
            n => format!("At most {n} files can be uploaded."),
        }
    }
}

// 2097152 -> "2 MB": at most one decimal, rounded down.
fn size_text(bytes: u64) -> String {
    let (unit, name) = match bytes {
        n if n >= MB => (MB, "MB"),
        n if n >= 1024 => (1024, "KB"),
        n => return format!("{n} bytes"),
    };
    let tenths = u128::from(bytes) * 10 / u128::from(unit);
    match tenths % 10 {
        0 => format!("{} {name}", tenths / 10),
        rest => format!("{}.{rest} {name}", tenths / 10),
    }
}

// The client's name for a file, to show: no folders, no control characters.
fn clean_name(name: &str) -> String {
    let last = name.rsplit(['/', '\\']).next().unwrap_or_default();
    last.chars().filter(|c| *c >= ' ' && *c != '\x7f').take(255).collect()
}

/// A file of the request. It is deleted when the request is done, unless it
/// was stored.
#[derive(Debug)]
pub struct UploadedFile {
    /// The form field it came in.
    pub field: String,
    /// What the client called it: to show, never to use as a path.
    pub name: String,
    /// What it is, by its bytes.
    pub content_type: String,
    pub size: u64,
    pub sha256: String,
    temp: TempFile,
}

/// A file in the app's storage.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize, crate::Api)]
pub struct StoredFile {
    pub key: String,
    pub url: String,
    pub size: u64,
    #[serde(rename = "type")]
    pub content_type: String,
}

impl UploadedFile {
    /// Where it is until the request is done.
    pub fn path(&self) -> &Path {
        &self.temp.0
    }

    /// Moves the file to the app's storage (`STORAGE_DRIVER`), under a
    /// random name in `folder` (`""` for none).
    pub async fn store(&self, ctx: &Ctx, folder: &str) -> Result<StoredFile, Error> {
        let slash = if folder.is_empty() { "" } else { "/" };
        let key = format!("{folder}{slash}{}{}", random_hex(16), extension_of(&self.content_type));
        let source = Source::Temporary {
            path: self.temp.0.clone(),
            sha256: self.sha256.clone(),
        };
        let url = ctx.storage()?.put(&key, source, &self.content_type).await?;
        Ok(StoredFile {
            key,
            url,
            size: self.size,
            content_type: self.content_type.clone(),
        })
    }
}

// Deleted when dropped, which a client that goes away causes too.
#[derive(Debug)]
struct TempFile(PathBuf);

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// The files of a route with `.upload(rules)`. The text fields are the
/// request's body: take them with `JsonBody`, `Body<T>` or `Valid<T>`.
#[derive(Debug, Clone, Default)]
pub struct Upload(Arc<Vec<UploadedFile>>);

impl Upload {
    pub fn files(&self) -> &[UploadedFile] {
        &self.0
    }

    /// The first file of a form field.
    pub fn file(&self, field: &str) -> Option<&UploadedFile> {
        self.0.iter().find(|f| f.field == field)
    }
}

impl<S: Send + Sync> FromRequestParts<S> for Upload {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        Ok(parts.extensions.get::<Upload>().cloned().unwrap_or_default())
    }
}

enum Refused {
    TooLarge,
    TooSlow,
    Invalid,
    Failed(io::Error),
}

impl From<InvalidFormData> for Refused {
    fn from(_: InvalidFormData) -> Self {
        Self::Invalid
    }
}

impl From<io::Error> for Refused {
    fn from(err: io::Error) -> Self {
        Self::Failed(err)
    }
}

fn answer(status: StatusCode, message: &str) -> Response {
    let mut res = (status, axum::Json(json!({ "error": message }))).into_response();
    // The rest of the body may still be on the wire.
    res.headers_mut()
        .insert(header::CONNECTION, HeaderValue::from_static("close"));
    res
}

impl IntoResponse for Refused {
    fn into_response(self) -> Response {
        match self {
            Self::TooLarge => answer(StatusCode::PAYLOAD_TOO_LARGE, "Request body too large"),
            Self::TooSlow => answer(StatusCode::REQUEST_TIMEOUT, "Request body took too long"),
            Self::Invalid => answer(StatusCode::BAD_REQUEST, "Invalid form data"),
            Self::Failed(err) => Error::from(err).into_response(),
        }
    }
}

// `.upload(rules)` on a route: runs after its guards, right before the
// handler.
pub(crate) async fn read_upload(req: Request, next: Next, rules: Arc<UploadRules>) -> Response {
    let (mut parts, body) = req.into_parts();
    let waiting = parts.extensions.get::<UnreadBody>().cloned();
    let Some((unread, body)) = waiting.and_then(|unread| unread.take().map(|b| (unread, b))) else {
        return next.run(Request::from_parts(parts, body)).await;
    };
    let folder = match parts.extensions.get::<Arc<Shared>>() {
        Some(shared) => shared.base_dir.join("storage").join("tmp"),
        None => return Error::internal("an upload route outside a tylix::App").into_response(),
    };
    let read = match read(&parts, body, unread.limits(), &rules, &folder).await {
        Ok(read) => read,
        Err(refused) => return refused.into_response(),
    };
    unread.finished();
    if !read.errors.is_empty() {
        return Error::json(422, json!({ "errors": read.errors })).into_response();
    }
    parts.extensions.insert(Upload(Arc::new(read.files)));
    parts.extensions.insert(JsonBody(Value::Object(read.fields)));
    next.run(Request::from_parts(parts, Body::empty())).await
}

#[derive(Default)]
struct Read {
    files: Vec<UploadedFile>,
    fields: Map<String, Value>,
    errors: Map<String, Value>,
}

enum Current {
    Field(String, Vec<u8>),
    File(Box<Incoming>),
}

async fn read(
    parts: &Parts,
    mut body: Body,
    limits: BodyLimits,
    rules: &UploadRules,
    folder: &Path,
) -> Result<Read, Refused> {
    let header = |name| parts.headers.get(name).and_then(|v| v.to_str().ok());
    let field_limit = limits.max_body_bytes;
    let limit = limits
        .rule
        .unwrap_or_else(|| (rules.max_files as u64).saturating_mul(rules.max_bytes) + field_limit as u64);
    let declared = header(header::CONTENT_LENGTH).and_then(|v| v.trim().parse::<u64>().ok());
    if declared.is_some_and(|n| n > limit) {
        return Err(Refused::TooLarge);
    }
    let content_type = header(header::CONTENT_TYPE).unwrap_or_default();
    let mut splitter = Splitter::new(&boundary(content_type).unwrap_or_default())?;
    let mut out = Read::default();
    let mut current: Option<Current> = None;
    let (mut count, mut field_bytes, mut received, mut window) = (0, 0, 0u64, MB);
    // Every megabyte has the timeout to arrive.
    let mut deadline = Instant::now() + limits.timeout;
    while let Some(frame) = timeout_at(deadline, body.frame()).await.map_err(|_| Refused::TooSlow)? {
        let chunk: Bytes = match frame.map_err(|_| Refused::Invalid)?.into_data() {
            Ok(chunk) => chunk,
            Err(_) => continue, // trailers
        };
        received += chunk.len() as u64;
        if received > limit {
            return Err(Refused::TooLarge);
        }
        if received >= window {
            window = received + MB;
            deadline = Instant::now() + limits.timeout;
        }
        for event in splitter.push(&chunk)? {
            match (event, &mut current) {
                (Event::Part(part), _) => {
                    current = Some(match part.filename {
                        None => Current::Field(part.name, Vec::new()),
                        Some(_) => Current::File(Box::new(Incoming::new(part))),
                    });
                }
                (Event::Data(data), Some(Current::Field(_, value))) => {
                    field_bytes += data.len();
                    if field_bytes > field_limit {
                        return Err(Refused::TooLarge);
                    }
                    value.extend_from_slice(&data);
                }
                (Event::Data(data), Some(Current::File(file))) => file.write(&data, rules, folder).await?,
                (Event::End, _) => match current.take() {
                    Some(Current::Field(name, value)) => {
                        let text = String::from_utf8_lossy(&value).into_owned();
                        out.fields.insert(name, Value::String(text));
                    }
                    // An input nobody chose a file for.
                    Some(Current::File(file)) if file.name.is_empty() && file.size == 0 => {}
                    Some(Current::File(mut file)) => {
                        count += 1;
                        if count > rules.max_files {
                            file.refuse(rules.too_many());
                        }
                        let field = file.field.clone();
                        match file.finish(rules, folder).await? {
                            Ok(done) => out.files.push(done),
                            Err(problem) => {
                                out.errors.entry(field).or_insert_with(|| json!([problem]));
                            }
                        }
                    }
                    None => {}
                },
                (Event::Data(_), None) => {}
            }
        }
    }
    splitter.finish()?;
    Ok(out)
}

// One file on its way to disk. Its first bytes wait for its type.
struct Incoming {
    field: String,
    name: String,
    claimed: String,
    size: u64,
    head: Vec<u8>,
    hash: Sha256,
    open: Option<(tokio::fs::File, TempFile, String)>,
    problem: Option<String>,
}

impl Incoming {
    fn new(part: Part) -> Self {
        Self {
            name: clean_name(part.filename.as_deref().unwrap_or_default()),
            field: part.name,
            claimed: part.content_type,
            size: 0,
            head: Vec::new(),
            hash: Sha256::new(),
            open: None,
            problem: None,
        }
    }

    fn refuse(&mut self, problem: String) {
        self.problem = Some(problem);
        self.open = None;
        self.head = Vec::new();
    }

    async fn write(&mut self, mut data: &[u8], rules: &UploadRules, folder: &Path) -> io::Result<()> {
        self.size += data.len() as u64;
        if self.problem.is_some() {
            return Ok(());
        }
        if self.open.is_none() {
            let missing = (SNIFF_BYTES - self.head.len()).min(data.len());
            self.head.extend_from_slice(&data[..missing]);
            if self.head.len() < SNIFF_BYTES {
                return Ok(());
            }
            self.start(rules, folder).await?;
            data = &data[missing..];
        }
        if data.is_empty() || self.problem.is_some() {
            return Ok(());
        }
        if self.size > rules.max_bytes {
            self.refuse(rules.too_big());
            return Ok(());
        }
        self.hash.update(data);
        if let Some((file, ..)) = &mut self.open {
            file.write_all(data).await?;
        }
        Ok(())
    }

    async fn start(&mut self, rules: &UploadRules, folder: &Path) -> io::Result<()> {
        let head = std::mem::take(&mut self.head);
        let content_type = file_type(&head, &self.claimed);
        if head.len() as u64 > rules.max_bytes {
            self.refuse(rules.too_big());
        } else if !type_allowed(&content_type, &rules.types) {
            self.refuse("This type of file isn't allowed.".into());
        } else {
            prepare(folder).await?;
            let path = folder.join(format!("upload-{}", random_hex(16)));
            let mut options = tokio::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            options.mode(0o600);
            let mut file = options.open(&path).await?;
            let temp = TempFile(path);
            self.hash.update(&head);
            file.write_all(&head).await?;
            self.open = Some((file, temp, content_type));
        }
        Ok(())
    }

    async fn finish(mut self, rules: &UploadRules, folder: &Path) -> io::Result<Result<UploadedFile, String>> {
        if self.open.is_none() && self.problem.is_none() {
            self.start(rules, folder).await?;
        }
        match (self.open, self.problem) {
            (Some((mut file, temp, content_type)), None) => {
                file.flush().await?;
                Ok(Ok(UploadedFile {
                    field: self.field,
                    name: self.name,
                    content_type,
                    size: self.size,
                    sha256: hex::encode(self.hash.finalize()),
                    temp,
                }))
            }
            (_, problem) => Ok(Err(problem.unwrap_or_default())),
        }
    }
}

// The folder of the files on their way. The first upload deletes what a
// crash left there.
async fn prepare(folder: &Path) -> io::Result<()> {
    static SWEPT: Once = Once::new();
    tokio::fs::create_dir_all(folder).await?;
    SWEPT.call_once(|| {
        for entry in std::fs::read_dir(folder).into_iter().flatten().flatten() {
            let old = entry
                .metadata()
                .and_then(|m| m.modified())
                .is_ok_and(|t| t.elapsed().is_ok_and(|age| age > LEFTOVER_AGE));
            if old && entry.file_name().to_string_lossy().starts_with("upload-") {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_and_sizes() {
        assert_eq!(clean_name("C:\\fakepath\\..\\my\0 file.png"), "my file.png");
        assert_eq!(clean_name(&"é".repeat(300)).chars().count(), 255);
        let texts = [100, 512 * 1024, 1_572_864, 2 * MB, 2_200_000].map(size_text);
        assert_eq!(texts, ["100 bytes", "512 KB", "1.5 MB", "2 MB", "2 MB"]);
        assert_eq!(
            UploadRules::new().max_files(1).too_many(),
            "Only one file can be uploaded."
        );
    }

    #[test]
    #[should_panic(expected = "isn't a type")]
    fn a_type_needs_a_slash() {
        let _ = UploadRules::new().types(["png"]);
    }
}
