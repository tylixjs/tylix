//! Where uploaded files stay (contract/http/uploads.md, "Storing"): a folder
//! the server serves (`STORAGE_DRIVER=local`) or a bucket (`s3`), with the
//! settings of the Node and Go backends.
//!
//! ```ignore
//! let url = ctx.storage()?.put("reports/2026.pdf", pdf, "application/pdf").await?;
//! ```
use std::io;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use regex::Regex;
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;

const EMPTY_HASH: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const MAX_LINK_SECONDS: u32 = 604_800;

/// A file that couldn't be stored, or settings that don't work.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StorageError(String);

impl std::fmt::Display for StorageError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for StorageError {}

impl From<io::Error> for StorageError {
    fn from(err: io::Error) -> Self {
        Self(format!("storage: {err}"))
    }
}

/// What [`Storage::put`] stores: bytes, or the file at a path.
#[derive(Debug, Clone)]
pub enum Source {
    Bytes(Vec<u8>),
    File(PathBuf),
    /// A temporary file whose SHA-256 is known: local storage moves it.
    Temporary {
        path: PathBuf,
        sha256: String,
    },
}

impl From<Vec<u8>> for Source {
    fn from(bytes: Vec<u8>) -> Self {
        Self::Bytes(bytes)
    }
}

impl From<&[u8]> for Source {
    fn from(bytes: &[u8]) -> Self {
        Self::Bytes(bytes.to_vec())
    }
}

impl From<PathBuf> for Source {
    fn from(path: PathBuf) -> Self {
        Self::File(path)
    }
}

impl From<&Path> for Source {
    fn from(path: &Path) -> Self {
        Self::File(path.to_path_buf())
    }
}

/// The app's file storage (`STORAGE_DRIVER`). Keys are `/`-separated names,
/// such as `covers/a.png`.
#[derive(Debug, Clone)]
pub struct Storage(Driver);

#[derive(Debug, Clone)]
enum Driver {
    Local { folder: PathBuf, url: String },
    S3(Box<S3>),
}

#[derive(Clone)]
struct S3 {
    bucket: String,
    region: String,
    scheme: String,
    host: String,
    prefix: String,
    path_style: bool,
    access_key_id: String,
    secret_access_key: String,
    session_token: Option<String>,
    public_url: Option<String>,
    http: reqwest::Client,
}

// Without the secrets.
impl std::fmt::Debug for S3 {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("S3")
            .field("bucket", &self.bucket)
            .field("host", &self.host)
            .finish_non_exhaustive()
    }
}

// RFC 3986: everything but letters, digits and -._~ is escaped.
fn escape(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => char::from(b).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

fn escape_path(key: &str) -> String {
    key.split('/').map(escape).collect::<Vec<_>>().join("/")
}

fn join_url(base: &str, key: &str) -> String {
    format!("{}/{}", base.strip_suffix('/').unwrap_or(base), escape_path(key))
}

fn check_key(key: &str) -> Result<(), StorageError> {
    let bad = key.chars().any(|c| c < ' ' || c == '\x7f' || c == '\\')
        || key.split('/').any(|part| matches!(part, "" | "." | ".."));
    if bad {
        return Err(StorageError(format!(
            "{key:?} can't be a storage key: use names separated by \"/\", such as \"covers/a.png\""
        )));
    }
    Ok(())
}

fn hmac(key: &[u8], data: &str) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC takes any key");
    mac.update(data.as_bytes());
    mac.finalize().into_bytes().to_vec()
}

fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

fn timestamp(now: DateTime<Utc>) -> String {
    now.format("%Y%m%dT%H%M%SZ").to_string()
}

async fn hash_file(path: &Path) -> io::Result<String> {
    let mut file = tokio::fs::File::open(path).await?;
    let (mut hash, mut buffer) = (Sha256::new(), vec![0; 64 * 1024]);
    loop {
        let n = file.read(&mut buffer).await?;
        if n == 0 {
            return Ok(hex::encode(hash.finalize()));
        }
        hash.update(&buffer[..n]);
    }
}

fn stream(file: tokio::fs::File) -> impl futures_util::Stream<Item = io::Result<Vec<u8>>> {
    futures_util::stream::try_unfold(file, |mut file| async move {
        let mut chunk = vec![0; 64 * 1024];
        let n = file.read(&mut chunk).await?;
        chunk.truncate(n);
        Ok((n > 0).then_some((chunk, file)))
    })
}

impl Storage {
    /// The storage the settings name (`STORAGE_*`, `S3_*`, `AWS_*`). `dir`
    /// is the app folder, for `STORAGE_PATH`.
    pub fn new(dir: &Path, get: impl Fn(&str) -> Option<String>) -> Result<Self, StorageError> {
        let first = |names: &[&str]| {
            names
                .iter()
                .find_map(|name| get(name).map(|v| v.trim().to_owned()).filter(|v| !v.is_empty()))
        };
        let url = first(&["STORAGE_URL"]);
        match first(&["STORAGE_DRIVER"]).as_deref() {
            None | Some("local") => Ok(Self(Driver::Local {
                folder: dir.join(first(&["STORAGE_PATH"]).unwrap_or_else(|| "public/uploads".into())),
                url: url.unwrap_or_else(|| "/uploads".into()),
            })),
            Some("s3") => {
                let bucket = first(&["S3_BUCKET"]);
                let id = first(&["S3_ACCESS_KEY_ID", "AWS_ACCESS_KEY_ID"]);
                let secret = first(&["S3_SECRET_ACCESS_KEY", "AWS_SECRET_ACCESS_KEY"]);
                let (Some(bucket), Some(access_key_id), Some(secret_access_key)) = (&bucket, &id, &secret) else {
                    let missing: Vec<&str> = [
                        ("S3_BUCKET", &bucket),
                        ("S3_ACCESS_KEY_ID", &id),
                        ("S3_SECRET_ACCESS_KEY", &secret),
                    ]
                    .into_iter()
                    .filter_map(|(name, value)| value.is_none().then_some(name))
                    .collect();
                    return Err(StorageError(format!("STORAGE_DRIVER=s3 needs {}", missing.join(", "))));
                };
                let region = first(&["S3_REGION", "AWS_REGION"]).unwrap_or_else(|| "us-east-1".into());
                let endpoint = first(&["S3_ENDPOINT"]);
                let path_style = first(&["S3_PATH_STYLE"]).map_or(endpoint.is_some(), |v| v == "true");
                let endpoint = endpoint.unwrap_or_else(|| format!("https://s3.{region}.amazonaws.com"));
                let base = reqwest::Url::parse(&endpoint)
                    .ok()
                    .filter(|u| u.host_str().is_some())
                    .ok_or_else(|| StorageError(format!("S3_ENDPOINT {endpoint:?} isn't a URL")))?;
                let host = base.host_str().unwrap_or_default();
                Ok(Self(Driver::S3(Box::new(S3 {
                    bucket: bucket.clone(),
                    region,
                    scheme: base.scheme().into(),
                    host: base
                        .port()
                        .map_or_else(|| host.to_owned(), |port| format!("{host}:{port}")),
                    prefix: base.path().trim_end_matches('/').into(),
                    path_style,
                    access_key_id: access_key_id.clone(),
                    secret_access_key: secret_access_key.clone(),
                    session_token: first(&["S3_SESSION_TOKEN", "AWS_SESSION_TOKEN"]),
                    public_url: url,
                    http: reqwest::Client::builder()
                        .timeout(Duration::from_secs(600))
                        .build()
                        .map_err(|e| StorageError(e.to_string()))?,
                }))))
            }
            Some(other) => Err(StorageError(format!(
                "unknown STORAGE_DRIVER {other:?}: use local or s3"
            ))),
        }
    }

    /// `local` or `s3`.
    pub fn driver(&self) -> &'static str {
        match &self.0 {
            Driver::Local { .. } => "local",
            Driver::S3(_) => "s3",
        }
    }

    /// Stores bytes, or the file at a path, under `key` and gives the URL
    /// it is served at.
    pub async fn put(&self, key: &str, source: impl Into<Source>, content_type: &str) -> Result<String, StorageError> {
        check_key(key)?;
        let source = source.into();
        match &self.0 {
            Driver::Local { folder, .. } => {
                let file = folder.join(key);
                if let Some(parent) = file.parent() {
                    tokio::fs::create_dir_all(parent).await?;
                }
                match &source {
                    Source::Bytes(bytes) => tokio::fs::write(&file, bytes).await?,
                    Source::File(path) => drop(tokio::fs::copy(path, &file).await?),
                    // Another disk can't be renamed to: copied.
                    Source::Temporary { path, .. } => {
                        if tokio::fs::rename(path, &file).await.is_err() {
                            tokio::fs::copy(path, &file).await?;
                        }
                    }
                }
                // Uploads arrive readable by this user only.
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    tokio::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).await?;
                }
            }
            Driver::S3(s3) => {
                let sha256 = match &source {
                    Source::Bytes(bytes) => sha256_hex(bytes),
                    Source::File(path) => hash_file(path).await?,
                    Source::Temporary { sha256, .. } => sha256.clone(),
                };
                let kind = if content_type.is_empty() {
                    "application/octet-stream"
                } else {
                    content_type
                };
                s3.send(reqwest::Method::PUT, key, Some((&source, kind)), &sha256)
                    .await?;
            }
        }
        self.url(key)
    }

    /// Removes a file. A missing one is fine.
    pub async fn delete(&self, key: &str) -> Result<(), StorageError> {
        check_key(key)?;
        match &self.0 {
            Driver::Local { folder, .. } => match tokio::fs::remove_file(folder.join(key)).await {
                Err(err) if err.kind() != io::ErrorKind::NotFound => Err(err.into()),
                _ => Ok(()),
            },
            Driver::S3(s3) => s3.send(reqwest::Method::DELETE, key, None, EMPTY_HASH).await,
        }
    }

    /// Where a file is served.
    pub fn url(&self, key: &str) -> Result<String, StorageError> {
        check_key(key)?;
        Ok(match &self.0 {
            Driver::Local { url, .. } => join_url(url, key),
            Driver::S3(s3) => match &s3.public_url {
                Some(url) => join_url(url, key),
                None => {
                    let (host, path) = s3.target(key);
                    format!("{}://{host}{path}", s3.scheme)
                }
            },
        })
    }

    /// A link that works for that many seconds, from 1 to 604800 (S3;
    /// `url(key)` on local storage).
    pub fn signed_url(&self, key: &str, seconds: u32) -> Result<String, StorageError> {
        check_key(key)?;
        match &self.0 {
            Driver::Local { .. } => self.url(key),
            Driver::S3(_) if !(1..=MAX_LINK_SECONDS).contains(&seconds) => Err(StorageError(format!(
                "a signed URL works for 1 to {MAX_LINK_SECONDS} seconds, not {seconds}"
            ))),
            Driver::S3(s3) => Ok(s3.signed_url(key, seconds, Utc::now())),
        }
    }
}

impl S3 {
    // The host and escaped path of a key.
    fn target(&self, key: &str) -> (String, String) {
        let key = escape_path(key);
        if self.path_style {
            (
                self.host.clone(),
                format!("{}/{}/{key}", self.prefix, escape(&self.bucket)),
            )
        } else {
            (
                format!("{}.{}", self.bucket, self.host),
                format!("{}/{key}", self.prefix),
            )
        }
    }

    fn scope(&self, amz_date: &str) -> String {
        format!("{}/{}/s3/aws4_request", &amz_date[..8], self.region)
    }

    // The signature and the names of the headers it covers.
    fn sign(
        &self,
        method: &str,
        (path, query): (&str, &str),
        headers: &[(&str, &str)],
        payload: &str,
        amz_date: &str,
    ) -> (String, String) {
        let mut headers = headers.to_vec();
        headers.sort_unstable();
        let signed = headers.iter().map(|(n, _)| *n).collect::<Vec<_>>().join(";");
        let listed: String = headers.iter().map(|(n, v)| format!("{n}:{v}\n")).collect();
        let canonical = [method, path, query, &listed, &signed, payload].join("\n");
        let to_sign = [
            "AWS4-HMAC-SHA256",
            amz_date,
            &self.scope(amz_date),
            &sha256_hex(canonical.as_bytes()),
        ]
        .join("\n");
        let key = hmac(format!("AWS4{}", self.secret_access_key).as_bytes(), &amz_date[..8]);
        let key = hmac(&hmac(&hmac(&key, &self.region), "s3"), "aws4_request");
        (hex::encode(hmac(&key, &to_sign)), signed)
    }

    fn signed_url(&self, key: &str, seconds: u32, now: DateTime<Utc>) -> String {
        let (host, path) = self.target(key);
        let amz_date = timestamp(now);
        let mut params = vec![
            ("X-Amz-Algorithm", "AWS4-HMAC-SHA256".to_owned()),
            (
                "X-Amz-Credential",
                format!("{}/{}", self.access_key_id, self.scope(&amz_date)),
            ),
            ("X-Amz-Date", amz_date.clone()),
            ("X-Amz-Expires", seconds.to_string()),
        ];
        if let Some(token) = &self.session_token {
            params.push(("X-Amz-Security-Token", token.clone()));
        }
        params.push(("X-Amz-SignedHeaders", "host".into()));
        let query: Vec<String> = params
            .iter()
            .map(|(n, v)| format!("{}={}", escape(n), escape(v)))
            .collect();
        let query = query.join("&");
        let (signature, _) = self.sign(
            "GET",
            (&path, &query),
            &[("host", &host)],
            "UNSIGNED-PAYLOAD",
            &amz_date,
        );
        format!("{}://{host}{path}?{query}&X-Amz-Signature={signature}", self.scheme)
    }

    async fn request(
        &self,
        method: &reqwest::Method,
        key: &str,
        source: Option<(&Source, &str)>,
        payload: &str,
    ) -> Result<reqwest::RequestBuilder, StorageError> {
        let (host, path) = self.target(key);
        let amz_date = timestamp(Utc::now());
        let mut headers = vec![
            ("host", host.as_str()),
            ("x-amz-content-sha256", payload),
            ("x-amz-date", &amz_date),
        ];
        if let Some((_, kind)) = source {
            headers.push(("content-type", kind));
        }
        if let Some(token) = &self.session_token {
            headers.push(("x-amz-security-token", token));
        }
        let (signature, signed) = self.sign(method.as_str(), (&path, ""), &headers, payload, &amz_date);
        let mut request = self
            .http
            .request(method.clone(), format!("{}://{host}{path}", self.scheme));
        for (name, value) in headers.iter().filter(|(n, _)| *n != "host") {
            request = request.header(*name, *value);
        }
        request = request.header(
            "authorization",
            format!(
                "AWS4-HMAC-SHA256 Credential={}/{}, SignedHeaders={signed}, Signature={signature}",
                self.access_key_id,
                self.scope(&amz_date)
            ),
        );
        Ok(match source {
            None => request,
            Some((Source::Bytes(bytes), _)) => request.body(bytes.clone()),
            Some((Source::File(path) | Source::Temporary { path, .. }, _)) => {
                let file = tokio::fs::File::open(path).await?;
                let size = file.metadata().await?.len();
                request
                    .header("content-length", size)
                    .body(reqwest::Body::wrap_stream(stream(file)))
            }
        })
    }

    // Sends a request, once more after a 5xx or a broken connection.
    async fn send(
        &self,
        method: reqwest::Method,
        key: &str,
        source: Option<(&Source, &str)>,
        payload: &str,
    ) -> Result<(), StorageError> {
        static CODE: LazyLock<Regex> = LazyLock::new(|| Regex::new("<Code>([^<]*)</Code>").expect("a valid pattern"));
        static MESSAGE: LazyLock<Regex> =
            LazyLock::new(|| Regex::new("<Message>([^<]*)</Message>").expect("a valid pattern"));
        let mut again = true;
        loop {
            let res = match self.request(&method, key, source, payload).await?.send().await {
                Ok(res) => res,
                Err(_) if std::mem::take(&mut again) => continue,
                Err(err) => {
                    return Err(StorageError(format!(
                        "storage: S3 can't be reached ({})",
                        err.without_url()
                    )));
                }
            };
            let status = res.status();
            if status.is_success() || (method == reqwest::Method::DELETE && status.as_u16() == 404) {
                return Ok(());
            }
            if status.is_server_error() && std::mem::take(&mut again) {
                continue;
            }
            let text = res.text().await.unwrap_or_default();
            let found = |re: &Regex| re.captures(&text).map(|c| format!(" {}", &c[1])).unwrap_or_default();
            return Err(StorageError(format!(
                "storage: S3 answered {}{}{}",
                status.as_u16(),
                found(&CODE),
                found(&MESSAGE)
            )));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(pairs: &'static [(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        move |name| pairs.iter().find(|(n, _)| *n == name).map(|(_, v)| (*v).to_owned())
    }

    // The example in the AWS documentation (sigv4-query-string-auth).
    #[test]
    fn signed_urls() {
        let storage = Storage::new(
            Path::new("."),
            settings(&[
                ("STORAGE_DRIVER", "s3"),
                ("S3_BUCKET", "examplebucket"),
                ("S3_ENDPOINT", "https://s3.amazonaws.com"),
                ("S3_PATH_STYLE", "false"),
                ("S3_ACCESS_KEY_ID", "AKIAIOSFODNN7EXAMPLE"),
                ("S3_SECRET_ACCESS_KEY", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"),
            ]),
        )
        .unwrap();
        let Driver::S3(s3) = &storage.0 else { panic!("s3") };
        let now = DateTime::parse_from_rfc3339("2013-05-24T00:00:00Z").unwrap().to_utc();
        let link = s3.signed_url("test.txt", 86400, now);
        assert!(
            link.starts_with("https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&"),
            "{link}"
        );
        assert!(
            link.ends_with("&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404"),
            "{link}"
        );
        assert!(storage.signed_url("test.txt", MAX_LINK_SECONDS + 1).is_err());
        assert!(!format!("{storage:?}").contains("wJalr"));
    }

    #[tokio::test]
    async fn local_files() {
        let dir = std::env::temp_dir().join(format!("tylix-storage-{}", crate::random_hex(6)));
        let storage = Storage::new(&dir, settings(&[])).unwrap();
        assert_eq!(
            storage.put("a b/c.txt", b"hi".to_vec(), "text/plain").await.as_deref(),
            Ok("/uploads/a%20b/c.txt")
        );
        assert_eq!(std::fs::read(dir.join("public/uploads/a b/c.txt")).unwrap(), b"hi");
        // A missing file is fine.
        assert_eq!(storage.delete("a b/c.txt").await, Ok(()));
        assert_eq!(storage.delete("a b/c.txt").await, Ok(()));
        for key in ["", "/a", "a//b", "../a", "a/..", "a\\b", "a\n"] {
            assert!(storage.url(key).is_err(), "{key:?}");
        }
        let err = Storage::new(&dir, settings(&[("STORAGE_DRIVER", "s3")])).unwrap_err();
        assert!(
            err.to_string()
                .contains("S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY"),
            "{err}"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
