//! PDFs and Excel workbooks for a Rust app, made by the same renderer as
//! Node (`@tylix/pdf`, `@tylix/excel`), so a document comes out byte for
//! byte the same whichever backend asks (`docs/roadmap/BACKENDS.md` §3,
//! D1 and D2; `contract/documents`).
//!
//! A document is described as data: the definition `renderPdf` takes, or
//! the workbook description `renderXlsx` takes. The builders ([`Pdf`],
//! [`Workbook`]) write those descriptions; [`Renderer`] sends them to a
//! Node worker (`renderer/worker.mjs` in `@tylix/cli`), which it starts the
//! first time something is rendered and keeps for the next documents: no
//! port, no service to deploy, nothing running in an app that never
//! renders.
//!
//! ```ignore
//! use tylix::documents::{Pdf, table, column, Format};
//!
//! async fn invoice(ctx: Ctx) -> Result<Response, Error> {
//!     let pdf = Pdf::new().title("Invoice #1042").page_numbers()
//!         .h1("Invoice #1042")
//!         .add(table(&items).col("Item", "name").add(column("Price", "price").format(Format::Currency)).zebra());
//!     ctx.download(&pdf, "invoice.pdf").await
//! }
//! ```
//!
//! Fonts and images go in the description as bytes ([`data_url`]), not
//! paths: the worker reads no files.

mod build;

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Semaphore;

pub use build::*;

/// The request and reply format this module speaks.
pub const VERSION: u64 = 1;

/// Where `@tylix/cli` keeps the worker, under `node_modules`.
pub const WORKER_PATH: &str = "@tylix/cli/renderer/worker.mjs";

const MAX_HEADER: usize = 64 << 20;
const MAX_BODY: usize = 256 << 20;

/// Why a document wasn't made.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocumentError {
    /// The renderer refused the description (a missing sheet, a file path
    /// instead of bytes, an unknown node...). Sending it again gives the
    /// same error.
    Render(String),
    /// Node or the worker can't be found or started.
    Setup(String),
    /// The worker stopped, or answered something unreadable.
    Worker(String),
    /// The document took longer than [`Options::timeout`].
    Timeout,
    /// [`Renderer::close`] was called.
    Closed,
}

impl std::fmt::Display for DocumentError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            DocumentError::Render(m) | DocumentError::Setup(m) | DocumentError::Worker(m) => {
                write!(f, "documents: {m}")
            }
            DocumentError::Timeout => f.write_str("documents: the document took too long to render"),
            DocumentError::Closed => f.write_str("documents: the renderer is closed"),
        }
    }
}

impl std::error::Error for DocumentError {}

/// How a [`Renderer`] runs. The default works in an app folder with
/// `node_modules` and Node on `PATH`.
#[derive(Debug, Clone)]
pub struct Options {
    /// The app's folder: the worker is looked for in its `node_modules`
    /// (and its parents'), and runs there. Default: `.`.
    pub dir: PathBuf,
    /// The node command. Default: `$TYLIX_NODE`, else `node`.
    pub node: Option<PathBuf>,
    /// The path of `worker.mjs`. Default: `$TYLIX_RENDERER`, else
    /// [`find_worker`] from `dir`.
    pub worker: Option<PathBuf>,
    /// How many documents render at once, one Node process each.
    pub workers: usize,
    /// Bounds one document.
    pub timeout: Duration,
    /// Ends a worker unused this long.
    pub idle_timeout: Duration,
    /// Added to the worker's environment.
    pub env: Vec<(String, String)>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            dir: PathBuf::from("."),
            node: None,
            worker: None,
            workers: 2,
            timeout: Duration::from_secs(60),
            idle_timeout: Duration::from_secs(300),
            env: Vec::new(),
        }
    }
}

/// One sheet of a workbook read by [`Renderer::read_xlsx`]: rows of cell
/// values (strings, numbers, booleans or null; dates as ISO 8601 text).
#[derive(Debug, Clone, PartialEq, serde::Deserialize, serde::Serialize)]
pub struct Sheet {
    pub name: String,
    pub rows: Vec<Vec<Value>>,
}

/// Renders documents through a small pool of Node workers. Cheap to
/// clone; every clone shares the pool.
#[derive(Clone)]
pub struct Renderer {
    inner: Arc<Inner>,
}

impl std::fmt::Debug for Renderer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Renderer").field("options", &self.inner.opts).finish()
    }
}

struct Inner {
    opts: Options,
    slots: Semaphore,
    idle: Mutex<VecDeque<Worker>>,
    closed: std::sync::atomic::AtomicBool,
    // Node and the worker, found once (or why they weren't).
    located: OnceLock<Result<(PathBuf, PathBuf), String>>,
}

impl Renderer {
    /// A renderer; nothing starts until the first document.
    pub fn new(mut opts: Options) -> Self {
        opts.workers = opts.workers.max(1);
        if opts.timeout.is_zero() {
            opts.timeout = Duration::from_secs(60);
        }
        if opts.idle_timeout.is_zero() {
            opts.idle_timeout = Duration::from_secs(300);
        }
        Self {
            inner: Arc::new(Inner {
                slots: Semaphore::new(opts.workers),
                opts,
                idle: Mutex::new(VecDeque::new()),
                closed: Default::default(),
                located: OnceLock::new(),
            }),
        }
    }

    /// Renders a [`Pdf`] or a [`Workbook`].
    pub async fn render(&self, doc: &impl Document) -> Result<Vec<u8>, DocumentError> {
        self.render_value(doc.kind(), doc.description()).await
    }

    /// Renders a PDF from a definition (`renderPdf`'s).
    pub async fn pdf(&self, doc: &impl serde::Serialize) -> Result<Vec<u8>, DocumentError> {
        self.render_value(Kind::Pdf, serialize(doc)?).await
    }

    /// Renders a workbook from a description (`renderXlsx`'s: options plus
    /// `"sheets": [{ "name", "columns", "rows" }]`).
    pub async fn xlsx(&self, doc: &impl serde::Serialize) -> Result<Vec<u8>, DocumentError> {
        self.render_value(Kind::Xlsx, serialize(doc)?).await
    }

    async fn render_value(&self, kind: Kind, doc: Value) -> Result<Vec<u8>, DocumentError> {
        let (reply, body) = self
            .exchange(json!({ "render": kind.as_str(), "doc": doc }), &[])
            .await?;
        if reply.get("ok").and_then(Value::as_bool) != Some(true) {
            return Err(DocumentError::Render(error_text(&reply)));
        }
        Ok(body)
    }

    /// Reads a workbook's sheets (`sheet`: one by name, or `None` for all).
    pub async fn read_xlsx(&self, data: &[u8], sheet: Option<&str>) -> Result<Vec<Sheet>, DocumentError> {
        let mut request = json!({ "read": "xlsx" });
        if let Some(sheet) = sheet {
            request["sheet"] = Value::from(sheet);
        }
        let (reply, _) = self.exchange(request, data).await?;
        if reply.get("ok").and_then(Value::as_bool) != Some(true) {
            return Err(DocumentError::Render(error_text(&reply)));
        }
        serde_json::from_value(reply.get("sheets").cloned().unwrap_or(Value::Array(Vec::new())))
            .map_err(|e| DocumentError::Worker(format!("the sheets the worker sent: {e}")))
    }

    /// Ends every idle worker; workers in use end when their document is
    /// done. Rendering after this fails with [`DocumentError::Closed`].
    pub fn close(&self) {
        self.inner.closed.store(true, std::sync::atomic::Ordering::SeqCst);
        let idle: Vec<Worker> = self
            .inner
            .idle
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .drain(..)
            .collect();
        for worker in idle {
            worker.stop();
        }
    }

    async fn exchange(&self, request: Value, body: &[u8]) -> Result<(Value, Vec<u8>), DocumentError> {
        if body.len() > MAX_BODY {
            return Err(DocumentError::Worker(format!(
                "{} bytes is more than the worker takes ({MAX_BODY})",
                body.len()
            )));
        }
        let deadline = Instant::now() + self.inner.opts.timeout;
        let _slot = tokio::time::timeout_at(deadline.into(), self.inner.slots.acquire())
            .await
            .map_err(|_| DocumentError::Timeout)?
            .map_err(|_| DocumentError::Closed)?;
        let mut attempt = 0;
        loop {
            let (mut worker, reused) = self.acquire(deadline).await?;
            match tokio::time::timeout_at(deadline.into(), worker.exchange(request.clone(), body)).await {
                Ok(Ok(answer)) => {
                    self.release(worker);
                    return Ok(answer);
                }
                Ok(Err(err)) => {
                    worker.stop();
                    // A worker kept idle may have died meanwhile: one more
                    // try on a fresh one. A fresh worker failing is the
                    // answer.
                    if reused && attempt == 0 && Instant::now() < deadline {
                        attempt += 1;
                        continue;
                    }
                    return Err(err);
                }
                Err(_) => {
                    worker.stop();
                    return Err(DocumentError::Timeout);
                }
            }
        }
    }

    async fn acquire(&self, deadline: Instant) -> Result<(Worker, bool), DocumentError> {
        if self.inner.closed.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(DocumentError::Closed);
        }
        let mut stale = Vec::new();
        let found = {
            let mut idle = self.inner.idle.lock().unwrap_or_else(|p| p.into_inner());
            let mut found = None;
            while let Some(worker) = idle.pop_back() {
                if worker.used.elapsed() > self.inner.opts.idle_timeout {
                    stale.push(worker);
                } else {
                    found = Some(worker);
                    break;
                }
            }
            found
        };
        for worker in stale {
            worker.stop();
        }
        if let Some(worker) = found {
            return Ok((worker, true));
        }
        let (node, script) = self.locate()?;
        let worker = tokio::time::timeout_at(deadline.into(), Worker::start(&node, &script, &self.inner.opts))
            .await
            .map_err(|_| DocumentError::Timeout)??;
        Ok((worker, false))
    }

    fn release(&self, mut worker: Worker) {
        worker.used = Instant::now();
        if self.inner.closed.load(std::sync::atomic::Ordering::SeqCst) {
            worker.stop();
            return;
        }
        self.inner
            .idle
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .push_back(worker);
    }

    fn locate(&self) -> Result<(PathBuf, PathBuf), DocumentError> {
        self.inner
            .located
            .get_or_init(|| locate(&self.inner.opts))
            .clone()
            .map_err(DocumentError::Setup)
    }
}

fn serialize(doc: &impl serde::Serialize) -> Result<Value, DocumentError> {
    serde_json::to_value(doc).map_err(|e| DocumentError::Render(format!("the description is not JSON: {e}")))
}

fn error_text(reply: &Value) -> String {
    reply
        .get("error")
        .and_then(Value::as_str)
        .unwrap_or("the worker refused the document")
        .to_string()
}

fn locate(opts: &Options) -> Result<(PathBuf, PathBuf), String> {
    let node = opts
        .node
        .clone()
        .or_else(|| {
            std::env::var_os("TYLIX_NODE")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
        })
        .unwrap_or_else(|| PathBuf::from("node"));
    let node = find_on_path(&node).ok_or_else(|| {
        format!(
            "rendering PDFs and workbooks needs Node ({:?} not found): install Node 22 or newer next to the app, or set TYLIX_NODE",
            node.display().to_string()
        )
    })?;
    let script = match opts.worker.clone().or_else(|| {
        std::env::var_os("TYLIX_RENDERER")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    }) {
        Some(script) => {
            std::fs::metadata(&script).map_err(|e| format!("the worker {}: {e}", script.display()))?;
            script
        }
        None => find_worker(&opts.dir).map_err(|e| e.to_string().trim_start_matches("documents: ").to_string())?,
    };
    Ok((node, script))
}

// A command as given when it has a folder in it, else the first match on
// PATH.
fn find_on_path(command: &Path) -> Option<PathBuf> {
    if command.components().count() > 1 {
        return command.is_file().then(|| command.to_path_buf());
    }
    let exe = if cfg!(windows) { ".exe" } else { "" };
    std::env::split_paths(&std::env::var_os("PATH")?).find_map(|dir| {
        let candidate = dir.join(format!("{}{exe}", command.display()));
        candidate.is_file().then_some(candidate)
    })
}

/// Looks for `node_modules/@tylix/cli/renderer/worker.mjs` in `dir` and
/// the folders above it.
pub fn find_worker(dir: &Path) -> Result<PathBuf, DocumentError> {
    let start = std::path::absolute(dir).map_err(|e| DocumentError::Setup(e.to_string()))?;
    for folder in start.ancestors() {
        let candidate = folder.join("node_modules").join(WORKER_PATH);
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    Err(DocumentError::Setup(format!(
        "rendering PDFs and workbooks needs @tylix/cli's worker (node_modules/{WORKER_PATH}), not found from {}: run npm install in the app, or set TYLIX_RENDERER to the worker's path",
        start.display()
    )))
}

// ---- one worker -------------------------------------------------------------

struct Worker {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    stderr: Arc<Mutex<Vec<u8>>>,
    next: u64,
    used: Instant,
}

impl Worker {
    async fn start(node: &Path, script: &Path, opts: &Options) -> Result<Self, DocumentError> {
        let mut command = Command::new(node);
        command
            .arg(script)
            .current_dir(&opts.dir)
            .envs(opts.env.iter().map(|(k, v)| (k, v)))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = command
            .spawn()
            .map_err(|e| DocumentError::Setup(format!("starting {} {}: {e}", node.display(), script.display())))?;
        let stdin = child.stdin.take();
        let stdout = BufReader::new(
            child
                .stdout
                .take()
                .ok_or_else(|| DocumentError::Setup("no stdout".into()))?,
        );
        // The last 4 KiB the worker printed, for when it stops.
        let stderr = Arc::new(Mutex::new(Vec::new()));
        if let Some(mut err) = child.stderr.take() {
            let tail = stderr.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 1024];
                while let Ok(n) = err.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    let mut tail = tail.lock().unwrap_or_else(|p| p.into_inner());
                    tail.extend_from_slice(&buf[..n]);
                    let excess = tail.len().saturating_sub(4096);
                    tail.drain(..excess);
                }
            });
        }
        let mut worker = Self {
            child,
            stdin,
            stdout,
            stderr,
            next: 0,
            used: Instant::now(),
        };
        let (ready, _) = worker.read().await?;
        let version = ready.get("version").and_then(Value::as_u64).unwrap_or(0);
        if ready.get("ready").and_then(Value::as_bool) != Some(true) || version != VERSION {
            worker.stop();
            return Err(DocumentError::Setup(format!(
                "{} speaks version {version}, this app version {VERSION}: update @tylix/cli or the tylix crate so they match",
                script.display()
            )));
        }
        Ok(worker)
    }

    async fn exchange(&mut self, mut request: Value, body: &[u8]) -> Result<(Value, Vec<u8>), DocumentError> {
        self.next += 1;
        let id = self.next;
        request["id"] = Value::from(id);
        let header = serde_json::to_vec(&request).map_err(|e| DocumentError::Render(e.to_string()))?;
        let mut message = Vec::with_capacity(8 + header.len() + body.len());
        message.extend_from_slice(&(header.len() as u32).to_be_bytes());
        message.extend_from_slice(&header);
        message.extend_from_slice(&(body.len() as u32).to_be_bytes());
        message.extend_from_slice(body);
        let stdin = self
            .stdin
            .as_mut()
            .ok_or_else(|| DocumentError::Worker("the worker is stopped".into()))?;
        // Written while the reply is read: a worker that fails early
        // answers before it has read everything.
        let write = async {
            stdin.write_all(&message).await?;
            stdin.flush().await
        };
        let (written, reply) = tokio::join!(write, read_message(&mut self.stdout));
        let reply = match reply {
            Ok(reply) => reply,
            Err(err) => return Err(self.failure("reading a reply", err).await),
        };
        if let Err(err) = written {
            return Err(self.failure("writing a request", err).await);
        }
        let (rep, out) = reply;
        if rep.get("id").and_then(Value::as_u64) != Some(id) {
            return Err(DocumentError::Worker("the worker answered out of order".into()));
        }
        Ok((rep, out))
    }

    async fn read(&mut self) -> Result<(Value, Vec<u8>), DocumentError> {
        match read_message(&mut self.stdout).await {
            Ok(message) => Ok(message),
            Err(err) => Err(self.failure("reading a reply", err).await),
        }
    }

    // A worker that stopped answering, with what it printed.
    async fn failure(&mut self, doing: &str, err: std::io::Error) -> DocumentError {
        let _ = tokio::time::timeout(Duration::from_millis(500), self.child.wait()).await;
        let text = String::from_utf8_lossy(&self.stderr.lock().unwrap_or_else(|p| p.into_inner()))
            .trim()
            .to_string();
        if text.is_empty() {
            DocumentError::Worker(format!("{doing}: {err}"))
        } else {
            DocumentError::Worker(format!("{doing}: the worker stopped: {text}"))
        }
    }

    // Closes stdin (the worker exits when it has answered) and kills it if
    // it hasn't after a moment.
    fn stop(mut self) {
        self.stdin.take();
        let mut child = self.child;
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                if tokio::time::timeout(Duration::from_secs(3), child.wait())
                    .await
                    .is_err()
                {
                    let _ = child.kill().await;
                }
            });
        }
        // Without a runtime the child is killed as it drops.
    }
}

async fn read_message(stdout: &mut BufReader<ChildStdout>) -> std::io::Result<(Value, Vec<u8>)> {
    let n = stdout.read_u32().await? as usize;
    if n > MAX_HEADER {
        return Err(std::io::Error::other(format!("a reply header of {n} bytes")));
    }
    let mut header = vec![0u8; n];
    stdout.read_exact(&mut header).await?;
    let n = stdout.read_u32().await? as usize;
    if n > MAX_BODY {
        return Err(std::io::Error::other(format!("a reply body of {n} bytes")));
    }
    let mut body = vec![0u8; n];
    stdout.read_exact(&mut body).await?;
    let header = serde_json::from_slice(&header)
        .map_err(|e| std::io::Error::other(format!("a reply header is not JSON: {e}")))?;
    Ok((header, body))
}

// ---- helpers ----------------------------------------------------------------

/// Bytes as a `data:` URL, the form fonts and images take in a
/// description. The type comes from the file name's extension.
pub fn data_url(name: &str, data: &[u8]) -> String {
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let kind = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    };
    format!(
        "data:{kind};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(data)
    )
}

/// Reads a file into a `data:` URL.
pub fn file_data_url(path: impl AsRef<Path>) -> std::io::Result<String> {
    let path = path.as_ref();
    let data = std::fs::read(path)?;
    Ok(data_url(&path.to_string_lossy(), &data))
}
