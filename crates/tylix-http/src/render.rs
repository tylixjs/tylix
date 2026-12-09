//! Server rendering of a hosted frontend's pages through render workers
//! (`contract/frontend/render.md`, rfcs/0003 step F3).
//!
//! A worker is `node renderWorker.js <app>/dist/server/entry-server.js`,
//! started by the server and spoken to over stdin and stdout with the D1
//! frames. A page's `load()` calls come back here and are answered
//! in-process by the caller's `load` function. Anything that goes wrong
//! (no Node, a worker from another build, a crash, a timeout) is a
//! [`RenderOutcome::Failed`], and the caller sends the client-rendered
//! page instead.

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use futures_util::stream::FuturesUnordered;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio::sync::{Mutex as AsyncMutex, mpsc, watch};

/// The protocol version this server speaks.
pub const RENDER_PROTOCOL_VERSION: u64 = 1;
/// Where `@tylix/cli` keeps the worker, under `node_modules`.
pub const WORKER_PATH: &str = "@tylix/cli/src/frontend/renderWorker.js";
const MAX_LOADS: usize = 32;
const MAX_FRAME: usize = 256 * 1024 * 1024;
const RETRY_AFTER: Duration = Duration::from_secs(5);
const NOT_API: &[u8] = br#"{"error":"Server rendering can only load /api/ URLs."}"#;
const TOO_MANY_LOADS: &[u8] = br#"{"error":"Too many loads in one server render."}"#;

/// How to start the workers.
#[derive(Debug, Clone)]
pub struct RenderOptions {
    /// The node command (`TYLIX_NODE`, default `node`).
    pub node: String,
    /// The worker script (`TYLIX_SSR_WORKER`, else found under
    /// `node_modules` from the app folder up).
    pub script: Option<PathBuf>,
    /// The app folder: the workers run there.
    pub dir: PathBuf,
    /// `dist/server/entry-server.js`.
    pub entry: PathBuf,
    /// The manifest's `serverBuild`: a worker reporting another is refused.
    pub build: Option<String>,
    /// Workers in the pool (`TYLIX_RENDER_WORKERS`, default half the CPUs).
    pub workers: usize,
    /// Per render, from the request to the result (`TYLIX_RENDER_TIMEOUT_MS`).
    pub timeout: Duration,
    /// The workers' environment: no secrets (render.md, "Running workers").
    pub env: Vec<(String, String)>,
}

impl RenderOptions {
    /// The settings for the app in `dir`, from its environment (`get`) and
    /// the process's.
    pub fn new(dir: &Path, build: Option<String>, get: impl Fn(&str) -> Option<String>) -> Self {
        let cpus = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2);
        let workers = get("TYLIX_RENDER_WORKERS")
            .and_then(|v| v.trim().parse::<usize>().ok())
            .filter(|n| *n > 0)
            .unwrap_or_else(|| (cpus / 2).max(1));
        let timeout = get("TYLIX_RENDER_TIMEOUT_MS")
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|n| *n > 0)
            .unwrap_or(2000);
        let mut env: Vec<(String, String)> = std::env::vars()
            .filter(|(k, _)| {
                matches!(k.as_str(), "PATH" | "HOME" | "TZ" | "LANG" | "SYSTEMROOT" | "TEMP" | "TMP" | "TMPDIR")
                    || k.starts_with("LC_")
                    || k.starts_with("PUBLIC_")
                    || k.starts_with("VITE_")
            })
            .collect();
        env.push(("NODE_ENV".into(), get("NODE_ENV").unwrap_or_else(|| "production".into())));
        Self {
            node: get("TYLIX_NODE").filter(|v| !v.is_empty()).unwrap_or_else(|| "node".into()),
            script: get("TYLIX_SSR_WORKER").filter(|v| !v.is_empty()).map(PathBuf::from),
            dir: dir.to_path_buf(),
            entry: dir.join("dist").join("server").join("entry-server.js"),
            build,
            workers,
            timeout: Duration::from_millis(timeout),
            env,
        }
    }

    fn script(&self) -> Result<PathBuf, String> {
        if let Some(script) = &self.script {
            return Ok(script.clone());
        }
        let start = std::path::absolute(&self.dir).unwrap_or_else(|_| self.dir.clone());
        for dir in start.ancestors() {
            let candidate = dir.join("node_modules").join(WORKER_PATH);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
        Err(format!(
            "server rendering needs @tylix/cli's render worker (node_modules/{WORKER_PATH}), not found from {}: run npm install in the app, or set TYLIX_SSR_WORKER",
            start.display()
        ))
    }
}

/// What a render gave.
#[derive(Debug, Clone, PartialEq)]
pub enum RenderOutcome {
    /// Send a 302 here.
    Redirect(String),
    /// The page's markup: `html` at the outlet, `head` before `</head>`,
    /// `data` (JSON already escaped for a script) as `__TYLIX_DATA__`.
    Page { status: u16, html: String, head: String, data: String },
    /// Send the client-rendered page; log `error` unless `quiet`.
    Failed { error: String, quiet: bool },
}

/// A page's `load(url)`, answered in-process: status and body.
pub type LoadFuture = Pin<Box<dyn Future<Output = (u16, Vec<u8>)> + Send>>;

#[derive(Debug, Clone)]
enum State {
    Starting,
    Ready,
    Dead(String),
}

type Message = (Value, Vec<u8>);
type Pending = Arc<Mutex<HashMap<u64, mpsc::UnboundedSender<Message>>>>;

// The reader task holds `pending` and the child, never the Worker: when the
// pool lets go of a Worker, its stdin closes and the process ends.
struct Worker {
    stdin: AsyncMutex<ChildStdin>,
    pending: Pending,
    open: AtomicUsize,
    state: watch::Receiver<State>,
}

impl Worker {
    fn start(opts: &RenderOptions) -> Result<Arc<Self>, String> {
        let script = opts.script()?;
        let mut child = Command::new(&opts.node)
            .arg(&script)
            .arg(&opts.entry)
            .current_dir(&opts.dir)
            .env_clear()
            .envs(opts.env.iter().map(|(k, v)| (k, v)))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("server rendering needs Node ({:?} can't be started: {e}): install Node 22 or newer, or set TYLIX_NODE", opts.node))?;
        let stdin = child.stdin.take().ok_or("the render worker has no stdin")?;
        let stdout = child.stdout.take().ok_or("the render worker has no stdout")?;
        let (state_tx, state) = watch::channel(State::Starting);
        let pending: Pending = Arc::default();
        let worker = Arc::new(Self {
            stdin: AsyncMutex::new(stdin),
            pending: pending.clone(),
            open: AtomicUsize::new(0),
            state,
        });
        let build = opts.build.clone();
        tokio::spawn(async move {
            let reason = read(stdout, &pending, &state_tx, build.as_deref()).await;
            // A worker that stopped answering is ended for good.
            let _ = child.start_kill();
            let status = child.wait().await.ok().map(|s| s.to_string()).unwrap_or_default();
            let reason = if status.is_empty() { reason } else { format!("{reason} ({status})") };
            state_tx.send_replace(State::Dead(reason));
            // Every waiting render sees its channel close.
            pending.lock().unwrap_or_else(|e| e.into_inner()).clear();
        });
        Ok(worker)
    }

    fn dead(&self) -> Option<String> {
        match &*self.state.borrow() {
            State::Dead(reason) => Some(reason.clone()),
            _ => None,
        }
    }

    async fn ready(&self) -> Result<(), String> {
        let mut state = self.state.clone();
        loop {
            match &*state.borrow_and_update() {
                State::Ready => return Ok(()),
                State::Dead(reason) => return Err(reason.clone()),
                State::Starting => {}
            }
            if state.changed().await.is_err() {
                return Err("the render worker stopped".into());
            }
        }
    }

    async fn send(&self, header: &Value, body: &[u8]) -> Result<(), String> {
        let json = serde_json::to_vec(header).map_err(|e| e.to_string())?;
        let mut out = Vec::with_capacity(8 + json.len() + body.len());
        out.extend_from_slice(&(json.len() as u32).to_be_bytes());
        out.extend_from_slice(&json);
        out.extend_from_slice(&(body.len() as u32).to_be_bytes());
        out.extend_from_slice(body);
        let mut stdin = self.stdin.lock().await;
        stdin.write_all(&out).await.map_err(|e| format!("the render worker can't be written to: {e}"))?;
        stdin.flush().await.map_err(|e| format!("the render worker can't be written to: {e}"))
    }
}

// Reads the hello, then routes each message to its render. Returns why it
// stopped.
async fn read(mut stdout: ChildStdout, pending: &Pending, state: &watch::Sender<State>, build: Option<&str>) -> String {
    let hello = match read_frame(&mut stdout).await {
        Ok(Some((header, _))) => header,
        Ok(None) => return "the render worker exited before it was ready".into(),
        Err(err) => return err,
    };
    if hello["ready"] != Value::Bool(true) {
        return format!(
            "the render worker couldn't load the server entry: {}",
            hello["error"].as_str().unwrap_or("no reason given")
        );
    }
    if hello["version"].as_u64() != Some(RENDER_PROTOCOL_VERSION) {
        return format!(
            "the render worker speaks protocol {}, this server {RENDER_PROTOCOL_VERSION}: update @tylix/cli and the app's tylix crates together",
            hello["version"]
        );
    }
    if let Some(expected) = build
        && hello["build"].as_str() != Some(expected)
    {
        return "the render worker loaded a different dist/server than this server's build: run `tylix build` again and deploy both".into();
    }
    state.send_replace(State::Ready);
    loop {
        match read_frame(&mut stdout).await {
            Ok(Some((header, body))) => {
                let Some(id) = header["id"].as_u64() else { continue };
                let sender = pending.lock().unwrap_or_else(|e| e.into_inner()).get(&id).cloned();
                if let Some(sender) = sender {
                    let _ = sender.send((header, body));
                }
            }
            Ok(None) => return "the render worker exited".into(),
            Err(err) => return err,
        }
    }
}

async fn read_frame(stdout: &mut ChildStdout) -> Result<Option<Message>, String> {
    let mut len = [0u8; 4];
    match stdout.read_exact(&mut len).await {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(format!("reading from the render worker: {err}")),
    }
    let header_len = u32::from_be_bytes(len) as usize;
    if header_len > MAX_FRAME {
        return Err("the render worker sent a malformed frame".into());
    }
    let mut header = vec![0u8; header_len];
    stdout.read_exact(&mut header).await.map_err(|e| format!("reading from the render worker: {e}"))?;
    stdout.read_exact(&mut len).await.map_err(|e| format!("reading from the render worker: {e}"))?;
    let body_len = u32::from_be_bytes(len) as usize;
    if body_len > MAX_FRAME {
        return Err("the render worker sent a malformed frame".into());
    }
    let mut body = vec![0u8; body_len];
    stdout.read_exact(&mut body).await.map_err(|e| format!("reading from the render worker: {e}"))?;
    let header = serde_json::from_slice(&header).map_err(|_| "the render worker sent a header that is not JSON".to_string())?;
    Ok(Some((header, body)))
}

#[derive(Default)]
struct Slot {
    worker: Option<Arc<Worker>>,
    retry_after: Option<Instant>,
    last_error: Option<String>,
}

/// A pool of render workers.
pub struct RenderPool {
    opts: RenderOptions,
    slots: Vec<Mutex<Slot>>,
    next_id: AtomicU64,
}

// Removes a render from its worker when it ends, and tells the worker to
// stop waiting for one that didn't finish (a timeout).
struct Registration {
    worker: Arc<Worker>,
    id: u64,
    finished: bool,
}

impl Drop for Registration {
    fn drop(&mut self) {
        self.worker.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.id);
        self.worker.open.fetch_sub(1, Ordering::Relaxed);
        if !self.finished && self.worker.dead().is_none() {
            let worker = self.worker.clone();
            let id = self.id;
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    let _ = worker.send(&json!({ "id": id, "cancel": true }), &[]).await;
                });
            }
        }
    }
}

impl RenderPool {
    pub fn new(opts: RenderOptions) -> Self {
        let slots = (0..opts.workers.max(1)).map(|_| Mutex::new(Slot::default())).collect();
        Self { opts, slots, next_id: AtomicU64::new(1) }
    }

    pub fn options(&self) -> &RenderOptions {
        &self.opts
    }

    /// Starts every worker that isn't running (call from inside a tokio
    /// runtime, as the server starts).
    pub fn warm(&self) {
        for slot in &self.slots {
            let mut slot = slot.lock().unwrap_or_else(|e| e.into_inner());
            self.ensure(&mut slot);
        }
    }

    // Starts the slot's worker when it has none (or a dead one), unless a
    // start failed less than RETRY_AFTER ago. Logs each new failure once.
    fn ensure(&self, slot: &mut Slot) {
        if let Some(worker) = &slot.worker {
            match worker.dead() {
                None => return,
                Some(reason) => {
                    if slot.last_error.as_deref() != Some(&reason) {
                        tracing::error!("Server rendering: {reason}. Pages are sent client-rendered until a worker starts.");
                        slot.last_error = Some(reason);
                    }
                    slot.worker = None;
                    slot.retry_after = Some(Instant::now() + RETRY_AFTER);
                }
            }
        }
        if slot.retry_after.is_some_and(|t| Instant::now() < t) {
            return;
        }
        match Worker::start(&self.opts) {
            Ok(worker) => {
                slot.worker = Some(worker);
                slot.retry_after = None;
            }
            Err(err) => {
                if slot.last_error.as_deref() != Some(&err) {
                    tracing::error!("Server rendering: {err}. Pages are sent client-rendered.");
                    slot.last_error = Some(err);
                }
                slot.retry_after = Some(Instant::now() + RETRY_AFTER);
            }
        }
    }

    // The worker with the fewest open renders (one that is ready first).
    fn pick(&self) -> Result<Arc<Worker>, String> {
        let mut best: Option<(bool, usize, Arc<Worker>)> = None;
        let mut error = None;
        for slot in &self.slots {
            let mut slot = slot.lock().unwrap_or_else(|e| e.into_inner());
            self.ensure(&mut slot);
            match &slot.worker {
                Some(worker) => {
                    let ready = matches!(&*worker.state.borrow(), State::Ready);
                    let open = worker.open.load(Ordering::Relaxed);
                    let better = match &best {
                        None => true,
                        Some((best_ready, best_open, _)) => (ready && !best_ready) || (ready == *best_ready && open < *best_open),
                    };
                    if better {
                        best = Some((ready, open, worker.clone()));
                    }
                }
                None => error = slot.last_error.clone(),
            }
        }
        best.map(|(_, _, w)| w)
            .ok_or_else(|| error.unwrap_or_else(|| "no render worker is running".into()))
    }

    /// Renders `url` for `session` (the page's `__TYLIX_SESSION__`, or
    /// null), or the error document for `error`. `load` answers the page's
    /// API calls.
    pub async fn render(
        &self,
        url: &str,
        session: Value,
        error: Option<Value>,
        load: &(dyn Fn(String) -> LoadFuture + Send + Sync),
    ) -> RenderOutcome {
        let timeout = self.opts.timeout;
        match tokio::time::timeout(timeout, self.exchange(url, session, error, load)).await {
            Ok(Ok(outcome)) => outcome,
            Ok(Err(error)) => RenderOutcome::Failed { error, quiet: false },
            Err(_) => RenderOutcome::Failed {
                error: format!("the render took longer than {} ms (TYLIX_RENDER_TIMEOUT_MS)", timeout.as_millis()),
                quiet: false,
            },
        }
    }

    async fn exchange(
        &self,
        url: &str,
        session: Value,
        error: Option<Value>,
        load: &(dyn Fn(String) -> LoadFuture + Send + Sync),
    ) -> Result<RenderOutcome, String> {
        let worker = self.pick()?;
        worker.ready().await?;
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, mut rx) = mpsc::unbounded_channel();
        worker.pending.lock().unwrap_or_else(|e| e.into_inner()).insert(id, tx);
        worker.open.fetch_add(1, Ordering::Relaxed);
        let mut registration = Registration { worker: worker.clone(), id, finished: false };

        let request = json!({ "id": id, "render": { "url": url, "session": session, "error": error } });
        worker.send(&request, &[]).await?;
        let mut loads = 0usize;
        let mut answering = FuturesUnordered::new();
        loop {
            tokio::select! {
                message = rx.recv() => {
                    let Some((header, _)) = message else {
                        return Err(worker.dead().unwrap_or_else(|| "the render worker exited".into()));
                    };
                    if let Some(request) = header.get("load") {
                        let seq = request["seq"].clone();
                        let target = request["url"].as_str().unwrap_or_default().to_string();
                        loads += 1;
                        let answer: LoadFuture = if loads > MAX_LOADS {
                            Box::pin(async { (429, TOO_MANY_LOADS.to_vec()) })
                        } else if !target.starts_with("/api/") {
                            Box::pin(async { (400, NOT_API.to_vec()) })
                        } else {
                            load(target)
                        };
                        answering.push(async move { (seq, answer.await) });
                    } else if let Some(done) = header.get("done") {
                        registration.finished = true;
                        if let Some(location) = done["redirect"].as_str() {
                            return Ok(RenderOutcome::Redirect(location.to_string()));
                        }
                        return Ok(RenderOutcome::Page {
                            status: done["status"].as_u64().and_then(|s| u16::try_from(s).ok()).unwrap_or(200),
                            html: done["html"].as_str().unwrap_or_default().to_string(),
                            head: done["head"].as_str().unwrap_or_default().to_string(),
                            data: done["data"].as_str().unwrap_or("{}").to_string(),
                        });
                    } else if let Some(failed) = header.get("failed") {
                        registration.finished = true;
                        return Ok(RenderOutcome::Failed {
                            error: failed["error"].as_str().unwrap_or("the render failed").to_string(),
                            quiet: failed["quiet"].as_bool().unwrap_or(false),
                        });
                    }
                }
                Some((seq, (status, body))) = answering.next(), if !answering.is_empty() => {
                    worker.send(&json!({ "id": id, "loaded": { "seq": seq, "status": status } }), &body).await?;
                }
            }
        }
    }
}

impl Drop for RenderPool {
    fn drop(&mut self) {
        // Closing stdin ends each worker; kill_on_drop covers the rest.
        for slot in &self.slots {
            slot.lock().unwrap_or_else(|e| e.into_inner()).worker = None;
        }
    }
}
