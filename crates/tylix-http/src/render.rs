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
//!
//! The pool pings its workers every few seconds and replaces one that
//! doesn't answer (a render stuck in a loop blocks the worker's event
//! loop), and restarts one that exited. A worker is recycled after
//! `TYLIX_RENDER_MAX_RENDERS` renders or above `TYLIX_RENDER_MAX_RSS`: a
//! new one takes its place at once, and the old one ends when its last
//! render is done.

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use futures_util::stream::FuturesUnordered;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio::sync::{Mutex as AsyncMutex, Notify, mpsc, oneshot, watch};

use crate::permissions::real;

pub use crate::permissions::RenderPermissions;

/// The protocol version this server speaks.
pub const RENDER_PROTOCOL_VERSION: u64 = 1;
/// Where `@tylix/cli` keeps the worker, under `node_modules`.
pub const WORKER_PATH: &str = "@tylix/cli/src/frontend/renderWorker.js";
/// The worker for native .tyx pages (`contract/pages/render.md`).
pub const PAGE_WORKER_PATH: &str = "@tylix/cli/src/server/pageRenderWorker.js";
const ASSETS_PATH: &str = "/_tylix/assets/";
const MAX_LOADS: usize = 32;
const MAX_FRAME: usize = 256 * 1024 * 1024;
const RETRY_AFTER: Duration = Duration::from_secs(5);
/// Render-duration histogram buckets, in seconds (Node's defaults).
const BUCKETS: [f64; 11] = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0];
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
    /// The worker script under `node_modules` ([`WORKER_PATH`] or
    /// [`PAGE_WORKER_PATH`]).
    pub worker_path: &'static str,
    /// What `build` identifies, for the message when a worker reports
    /// another (`dist/server`, or the compiler for .tyx pages).
    pub build_label: &'static str,
    /// Workers in the pool (`TYLIX_RENDER_WORKERS`, default half the CPUs).
    pub workers: usize,
    /// Per render, from the request to the result (`TYLIX_RENDER_TIMEOUT_MS`).
    pub timeout: Duration,
    /// The workers' environment: no secrets (render.md, "Running workers").
    pub env: Vec<(String, String)>,
    /// Renders before a worker is recycled (`TYLIX_RENDER_MAX_RENDERS`,
    /// default 10 000; 0 never).
    pub max_renders: u64,
    /// Resident memory, in bytes, above which a worker is recycled
    /// (`TYLIX_RENDER_MAX_RSS`, such as `512M`; default 0, never).
    pub max_rss: u64,
    /// How often each worker is pinged (10 s).
    pub ping_every: Duration,
    /// A worker that doesn't answer a ping this fast is replaced (5 s).
    pub ping_timeout: Duration,
    /// What the workers may read (`TYLIX_RENDER_PERMISSIONS`,
    /// `TYLIX_RENDER_ALLOW_READ`).
    pub permissions: RenderPermissions,
}

/// `TYLIX_RENDER_MAX_RSS`: bytes, or a number with K, M or G (powers of
/// 1024, an optional trailing B). `None` for anything else.
pub fn parse_size(value: &str) -> Option<u64> {
    let v = value.trim().to_ascii_uppercase();
    let v = v
        .strip_suffix('B')
        .filter(|rest| rest.ends_with(['K', 'M', 'G']))
        .unwrap_or(&v);
    let (digits, unit) = match v.chars().last()? {
        'K' => (&v[..v.len() - 1], 1u64 << 10),
        'M' => (&v[..v.len() - 1], 1 << 20),
        'G' => (&v[..v.len() - 1], 1 << 30),
        _ => (v, 1),
    };
    digits.trim().parse::<u64>().ok()?.checked_mul(unit)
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
                matches!(
                    k.as_str(),
                    "PATH" | "HOME" | "TZ" | "LANG" | "SYSTEMROOT" | "TEMP" | "TMP" | "TMPDIR"
                ) || k.starts_with("LC_")
                    || k.starts_with("PUBLIC_")
                    || k.starts_with("VITE_")
            })
            .collect();
        env.push((
            "NODE_ENV".into(),
            get("NODE_ENV").unwrap_or_else(|| "production".into()),
        ));
        let max_renders = get("TYLIX_RENDER_MAX_RENDERS")
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(10_000);
        let max_rss = get("TYLIX_RENDER_MAX_RSS").and_then(|v| parse_size(&v)).unwrap_or(0);
        Self {
            node: get("TYLIX_NODE")
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| "node".into()),
            script: get("TYLIX_SSR_WORKER").filter(|v| !v.is_empty()).map(PathBuf::from),
            dir: dir.to_path_buf(),
            entry: dir.join("dist").join("server").join("entry-server.js"),
            build,
            worker_path: WORKER_PATH,
            build_label: "a different dist/server than this server's build: run `tylix build` again and deploy both",
            workers,
            timeout: Duration::from_millis(timeout),
            env,
            max_renders,
            max_rss,
            ping_every: Duration::from_secs(10),
            ping_timeout: Duration::from_secs(5),
            permissions: RenderPermissions::from_env(&get),
        }
    }

    /// The settings for an app's native .tyx pages: the page render worker
    /// (`TYLIX_PAGE_SSR_WORKER`, else found under `node_modules`), which
    /// must run the `compiler` the bundle was built with.
    pub fn for_pages(dir: &Path, compiler: Option<String>, get: impl Fn(&str) -> Option<String>) -> Self {
        let mut opts = Self::new(dir, compiler, &get);
        opts.script = get("TYLIX_PAGE_SSR_WORKER")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);
        opts.entry = dir.join(".tylix").join("pages");
        opts.worker_path = PAGE_WORKER_PATH;
        opts.build_label = "another @tylix/compiler than the one that built .tylix/pages: install the same version, or run `tylix build` again";
        opts
    }

    fn script(&self) -> Result<PathBuf, String> {
        if let Some(script) = &self.script {
            return Ok(script.clone());
        }
        let start = std::path::absolute(&self.dir).unwrap_or_else(|_| self.dir.clone());
        for dir in start.ancestors() {
            let candidate = dir.join("node_modules").join(self.worker_path);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
        Err(format!(
            "server rendering needs @tylix/cli's render worker (node_modules/{}), not found from {}: run npm install in the app, or set {}",
            self.worker_path,
            start.display(),
            if self.worker_path == PAGE_WORKER_PATH {
                "TYLIX_PAGE_SSR_WORKER"
            } else {
                "TYLIX_SSR_WORKER"
            }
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
    Page {
        status: u16,
        html: String,
        head: String,
        data: String,
    },
    /// Send the client-rendered page; log `error` unless `quiet`.
    Failed { error: String, quiet: bool },
    /// A page's `load ... required` answered with an error, before any of
    /// the page was sent: answer as `abort(status, message)` would.
    Abort { status: u16, message: String },
}

/// A piece of a streamed page document (`contract/pages/render.md`): the
/// bytes to send at once, and the byte offset in the document sent to the
/// worker where it goes on after them, should the render fail.
pub type PagePart = (Vec<u8>, usize);

/// A page's `load(url)`, answered in-process: status and body.
pub type LoadFuture = Pin<Box<dyn Future<Output = (u16, Vec<u8>)> + Send>>;

#[derive(Debug, Clone)]
enum State {
    Starting,
    Ready,
    Dead(String),
}

type Message = (Value, Vec<u8>);

// What the reader task and the Worker share. The reader task holds this and
// the child, never the Worker: when the pool and the last render let go of
// a Worker, its stdin closes and the process ends.
#[derive(Default)]
struct Control {
    pending: Mutex<HashMap<u64, mpsc::UnboundedSender<Message>>>,
    // The ping waiting for its pong: its number and where the RSS goes.
    pong: Mutex<Option<(u64, oneshot::Sender<u64>)>>,
    // The hello said `ping: true`.
    answers_pings: AtomicBool,
    // It got as far as ready (one that dies later is restarted at once).
    was_ready: AtomicBool,
    kill: Notify,
    kill_reason: Mutex<Option<String>>,
}

impl Control {
    fn pending(&self) -> std::sync::MutexGuard<'_, HashMap<u64, mpsc::UnboundedSender<Message>>> {
        self.pending.lock().unwrap_or_else(|e| e.into_inner())
    }

    // Ends the worker: the reader task stops, kills the process, and every
    // waiting render fails.
    fn kill(&self, reason: String) {
        *self.kill_reason.lock().unwrap_or_else(|e| e.into_inner()) = Some(reason);
        self.kill.notify_one();
    }
}

struct Worker {
    stdin: AsyncMutex<ChildStdin>,
    control: Arc<Control>,
    open: AtomicUsize,
    // Renders sent to it, for TYLIX_RENDER_MAX_RENDERS.
    renders: AtomicU64,
    // Its resident memory at the last pong, for TYLIX_RENDER_MAX_RSS.
    rss: AtomicU64,
    next_ping: AtomicU64,
    state: watch::Receiver<State>,
}

impl Worker {
    fn start(opts: &RenderOptions) -> Result<Arc<Self>, String> {
        // Their real paths: under Node's permissions a link on the way to
        // them (a `current` release) can't be followed.
        let script = real(&opts.script()?);
        let entry = real(&opts.entry);
        // The .tyx page worker is sent its pages and reads none.
        let reads = (opts.worker_path != PAGE_WORKER_PATH).then_some(entry.as_path());
        let mut child = Command::new(&opts.node)
            .args(opts.permissions.args(&opts.node, &opts.dir, &script, reads))
            .arg(&script)
            .arg(&entry)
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
        let control: Arc<Control> = Arc::default();
        let worker = Arc::new(Self {
            stdin: AsyncMutex::new(stdin),
            control: control.clone(),
            open: AtomicUsize::new(0),
            renders: AtomicU64::new(0),
            rss: AtomicU64::new(0),
            next_ping: AtomicU64::new(1),
            state,
        });
        let build = opts.build.clone();
        let build_label = opts.build_label;
        tokio::spawn(async move {
            let reason = tokio::select! {
                reason = read(stdout, &control, &state_tx, build.as_deref(), build_label) => reason,
                () = control.kill.notified() => control
                    .kill_reason
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take()
                    .unwrap_or_else(|| "the render worker was stopped".into()),
            };
            // A worker that stopped answering is ended for good.
            let _ = child.start_kill();
            let status = child.wait().await.ok().map(|s| s.to_string()).unwrap_or_default();
            let reason = if status.is_empty() {
                reason
            } else {
                format!("{reason} ({status})")
            };
            state_tx.send_replace(State::Dead(reason));
            // Every waiting render sees its channel close.
            control.pending().clear();
            control.pong.lock().unwrap_or_else(|e| e.into_inner()).take();
        });
        Ok(worker)
    }

    fn dead(&self) -> Option<String> {
        match &*self.state.borrow() {
            State::Dead(reason) => Some(reason.clone()),
            _ => None,
        }
    }

    fn is_ready(&self) -> bool {
        matches!(&*self.state.borrow(), State::Ready)
    }

    // Pings the worker: `Ok(Some(rss))` when it answered, `Ok(None)` for a
    // worker that doesn't answer pings, `Err` when no answer came in time.
    async fn ping(&self, timeout: Duration) -> Result<Option<u64>, String> {
        if !self.control.answers_pings.load(Ordering::Relaxed) {
            return Ok(None);
        }
        let seq = self.next_ping.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        *self.control.pong.lock().unwrap_or_else(|e| e.into_inner()) = Some((seq, tx));
        let sent = tokio::time::timeout(timeout, self.send(&json!({ "ping": seq }), &[])).await;
        if !matches!(sent, Ok(Ok(()))) {
            return Err("the render worker can't be written to".into());
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(rss)) => Ok(Some(rss)),
            Ok(Err(_)) => Err("the render worker exited".into()),
            Err(_) => Err(format!(
                "the render worker stopped answering (no reply to a ping in {} ms)",
                timeout.as_millis()
            )),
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
        stdin
            .write_all(&out)
            .await
            .map_err(|e| format!("the render worker can't be written to: {e}"))?;
        stdin
            .flush()
            .await
            .map_err(|e| format!("the render worker can't be written to: {e}"))
    }
}

// Reads the hello, then routes each message to its render. Returns why it
// stopped.
async fn read(
    mut stdout: ChildStdout,
    control: &Control,
    state: &watch::Sender<State>,
    build: Option<&str>,
    build_label: &str,
) -> String {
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
        return format!("the render worker loaded {build_label}");
    }
    control
        .answers_pings
        .store(hello["ping"] == Value::Bool(true), Ordering::Relaxed);
    control.was_ready.store(true, Ordering::Relaxed);
    state.send_replace(State::Ready);
    loop {
        match read_frame(&mut stdout).await {
            Ok(Some((header, body))) => {
                if let Some(seq) = header["pong"].as_u64() {
                    let mut pong = control.pong.lock().unwrap_or_else(|e| e.into_inner());
                    if pong.as_ref().is_some_and(|(waiting, _)| *waiting == seq)
                        && let Some((_, tx)) = pong.take()
                    {
                        let _ = tx.send(header["rss"].as_u64().unwrap_or(0));
                    }
                    continue;
                }
                let Some(id) = header["id"].as_u64() else { continue };
                let sender = control.pending().get(&id).cloned();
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
    stdout
        .read_exact(&mut header)
        .await
        .map_err(|e| format!("reading from the render worker: {e}"))?;
    stdout
        .read_exact(&mut len)
        .await
        .map_err(|e| format!("reading from the render worker: {e}"))?;
    let body_len = u32::from_be_bytes(len) as usize;
    if body_len > MAX_FRAME {
        return Err("the render worker sent a malformed frame".into());
    }
    let mut body = vec![0u8; body_len];
    stdout
        .read_exact(&mut body)
        .await
        .map_err(|e| format!("reading from the render worker: {e}"))?;
    let header =
        serde_json::from_slice(&header).map_err(|_| "the render worker sent a header that is not JSON".to_string())?;
    Ok(Some((header, body)))
}

#[derive(Default)]
struct Slot {
    worker: Option<Arc<Worker>>,
    retry_after: Option<Instant>,
    last_error: Option<String>,
}

/// What the pool has done, for `/metrics`.
#[derive(Default)]
struct Stats {
    ok: AtomicU64,
    fallback: AtomicU64,
    redirect: AtomicU64,
    // Per bucket of BUCKETS (not cumulative), then the count and the sum.
    buckets: [AtomicU64; BUCKETS.len()],
    count: AtomicU64,
    sum_micros: AtomicU64,
    recycled_renders: AtomicU64,
    recycled_rss: AtomicU64,
    unresponsive: AtomicU64,
}

// A render as a span of the request's trace, with its loads below it.
fn render_span(url: &str) -> tylix_core::trace::Span {
    let span = tylix_core::trace::Span::start("render");
    span.set("url.path", url.split('?').next().unwrap_or(url));
    span
}

/// A pool of render workers.
pub struct RenderPool {
    opts: RenderOptions,
    slots: Vec<Mutex<Slot>>,
    next_id: AtomicU64,
    stats: Stats,
    me: Weak<RenderPool>,
    monitoring: AtomicBool,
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
        self.worker.control.pending().remove(&self.id);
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
    pub fn new(opts: RenderOptions) -> Arc<Self> {
        let slots = (0..opts.workers.max(1)).map(|_| Mutex::new(Slot::default())).collect();
        Arc::new_cyclic(|me| Self {
            opts,
            slots,
            next_id: AtomicU64::new(1),
            stats: Stats::default(),
            me: me.clone(),
            monitoring: AtomicBool::new(false),
        })
    }

    pub fn options(&self) -> &RenderOptions {
        &self.opts
    }

    /// Starts every worker that isn't running, and the health checks (call
    /// from inside a tokio runtime, as the server starts; otherwise both
    /// start with the first render).
    pub fn warm(&self) {
        for slot in &self.slots {
            let mut slot = slot.lock().unwrap_or_else(|e| e.into_inner());
            self.ensure(&mut slot);
        }
        self.monitor();
    }

    /// Workers ready to render now.
    pub fn ready_workers(&self) -> usize {
        self.slots
            .iter()
            .filter(|slot| {
                let slot = slot.lock().unwrap_or_else(|e| e.into_inner());
                slot.worker.as_ref().is_some_and(|w| w.is_ready())
            })
            .count()
    }

    /// For `/ready`: `Ok(workers)` with a worker ready, else why none is.
    pub fn readiness(&self) -> Result<usize, String> {
        let ready = self.ready_workers();
        if ready > 0 {
            return Ok(ready);
        }
        let error = self
            .slots
            .iter()
            .find_map(|slot| slot.lock().unwrap_or_else(|e| e.into_inner()).last_error.clone());
        Err(match error {
            Some(error) => format!("no render worker is up ({error}); pages are sent client-rendered"),
            None => "no render worker is up yet; pages are sent client-rendered".into(),
        })
    }

    // Pings every worker every `ping_every`, from a task that ends with the
    // pool. A worker that doesn't answer is killed, and dead ones restart.
    fn monitor(&self) {
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        if self.monitoring.swap(true, Ordering::SeqCst) {
            return;
        }
        let pool = self.me.clone();
        let every = self.opts.ping_every;
        handle.spawn(async move {
            let mut tick = tokio::time::interval(every);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            tick.tick().await;
            loop {
                tick.tick().await;
                let Some(pool) = pool.upgrade() else { return };
                pool.check().await;
            }
        });
    }

    /// One round of health checks: restarts dead workers, pings the ready
    /// ones (recording their memory), kills the ones that don't answer and
    /// recycles the ones past their limits.
    pub async fn check(&self) {
        let workers: Vec<Arc<Worker>> = self
            .slots
            .iter()
            .filter_map(|slot| {
                let mut slot = slot.lock().unwrap_or_else(|e| e.into_inner());
                self.ensure(&mut slot);
                slot.worker.clone().filter(|w| w.is_ready())
            })
            .collect();
        let timeout = self.opts.ping_timeout;
        futures_util::future::join_all(workers.iter().map(|worker| async move {
            match worker.ping(timeout).await {
                Ok(Some(rss)) => worker.rss.store(rss, Ordering::Relaxed),
                Ok(None) => {}
                Err(reason) => {
                    if worker.dead().is_none() {
                        self.stats.unresponsive.fetch_add(1, Ordering::Relaxed);
                        worker.control.kill(reason);
                    }
                }
            }
        }))
        .await;
        for slot in &self.slots {
            let mut slot = slot.lock().unwrap_or_else(|e| e.into_inner());
            self.ensure(&mut slot);
        }
    }

    // Why a running worker should be replaced now, if it should.
    fn worn_out(&self, worker: &Worker) -> Option<String> {
        let renders = worker.renders.load(Ordering::Relaxed);
        if self.opts.max_renders > 0 && renders >= self.opts.max_renders {
            self.stats.recycled_renders.fetch_add(1, Ordering::Relaxed);
            return Some(format!("after {renders} renders (TYLIX_RENDER_MAX_RENDERS)"));
        }
        let rss = worker.rss.load(Ordering::Relaxed);
        if self.opts.max_rss > 0 && rss > self.opts.max_rss {
            self.stats.recycled_rss.fetch_add(1, Ordering::Relaxed);
            return Some(format!("at {} MB of memory (TYLIX_RENDER_MAX_RSS)", rss >> 20));
        }
        None
    }

    // Starts the slot's worker when it has none (or a dead one), unless a
    // start failed less than RETRY_AFTER ago, and replaces one past its
    // limits (the old one ends when its renders are done: the pool drops
    // it, and the renders' handles are the last to go). Logs each new
    // failure once.
    fn ensure(&self, slot: &mut Slot) {
        if let Some(worker) = &slot.worker {
            match worker.dead() {
                None => match self.worn_out(worker) {
                    None => return,
                    Some(why) => {
                        tracing::info!("Server rendering: recycling a render worker {why}.");
                        slot.worker = None;
                        slot.retry_after = None;
                    }
                },
                Some(reason) => {
                    if slot.last_error.as_deref() != Some(&reason) {
                        tracing::error!(
                            "Server rendering: {reason}. Pages are sent client-rendered until a worker starts."
                        );
                        slot.last_error = Some(reason);
                    }
                    // One that was serving is replaced now; one that never
                    // got ready waits, so a broken build can't spin.
                    let was_ready = worker.control.was_ready.load(Ordering::Relaxed);
                    slot.worker = None;
                    slot.retry_after = (!was_ready).then(|| Instant::now() + RETRY_AFTER);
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
                    let ready = worker.is_ready();
                    let open = worker.open.load(Ordering::Relaxed);
                    let better = match &best {
                        None => true,
                        Some((best_ready, best_open, _)) => {
                            (ready && !best_ready) || (ready == *best_ready && open < *best_open)
                        }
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
        self.monitor();
        let timeout = self.opts.timeout;
        let started = Instant::now();
        let request = json!({ "render": { "url": url, "session": session, "error": error } });
        let span = render_span(url);
        let exchange = span.scope(self.exchange(request, &[], false, load, None));
        let outcome = match tokio::time::timeout(timeout, exchange).await {
            Ok(Ok(outcome)) => outcome,
            Ok(Err(error)) => RenderOutcome::Failed { error, quiet: false },
            Err(_) => RenderOutcome::Failed {
                error: format!(
                    "the render took longer than {} ms (TYLIX_RENDER_TIMEOUT_MS)",
                    timeout.as_millis()
                ),
                quiet: false,
            },
        };
        if let RenderOutcome::Failed { error, quiet: false } = &outcome {
            span.fail(error);
        }
        span.end();
        self.record(&outcome, started.elapsed());
        outcome
    }

    /// Renders a native .tyx page from its finished `document`
    /// (`contract/pages/render.md`). `load` answers the page's API calls
    /// and the worker's requests for the shared script files
    /// (`/_tylix/assets/...`). A `Page` outcome's `html` is the whole
    /// document, or with `parts`, what follows the parts sent there: the
    /// worker sends the head before it renders, then the page, then each
    /// `{{#await}}` block as it settles. Only a worker that sent no part (an
    /// older one) gives the whole document.
    pub async fn render_page(
        &self,
        url: &str,
        origin: &str,
        (user_agent, language, locale): (&str, &str, &str),
        document: &[u8],
        load: &(dyn Fn(String) -> LoadFuture + Send + Sync),
        parts: Option<mpsc::UnboundedSender<PagePart>>,
    ) -> RenderOutcome {
        self.monitor();
        let timeout = self.opts.timeout;
        let started = Instant::now();
        let request = json!({ "render": {
            "url": url, "origin": origin, "userAgent": user_agent, "language": language, "locale": locale, "stream": parts.is_some()
        } });
        let span = render_span(url);
        let exchange = span.scope(self.exchange(request, document, true, load, parts));
        let outcome = match tokio::time::timeout(timeout, exchange).await {
            Ok(Ok(outcome)) => outcome,
            Ok(Err(error)) => RenderOutcome::Failed { error, quiet: false },
            Err(_) => RenderOutcome::Failed {
                error: format!(
                    "the render took longer than {} ms (TYLIX_RENDER_TIMEOUT_MS)",
                    timeout.as_millis()
                ),
                quiet: false,
            },
        };
        if let RenderOutcome::Failed { error, quiet: false } = &outcome {
            span.fail(error);
        }
        span.end();
        self.record(&outcome, started.elapsed());
        outcome
    }

    fn record(&self, outcome: &RenderOutcome, took: Duration) {
        let s = &self.stats;
        match outcome {
            RenderOutcome::Page { .. } => &s.ok,
            RenderOutcome::Redirect(_) => &s.redirect,
            RenderOutcome::Failed { .. } | RenderOutcome::Abort { .. } => &s.fallback,
        }
        .fetch_add(1, Ordering::Relaxed);
        let seconds = took.as_secs_f64();
        if let Some(i) = BUCKETS.iter().position(|le| seconds <= *le) {
            s.buckets[i].fetch_add(1, Ordering::Relaxed);
        }
        s.count.fetch_add(1, Ordering::Relaxed);
        s.sum_micros.fetch_add(took.as_micros() as u64, Ordering::Relaxed);
    }

    /// The pool's metrics in the Prometheus text format (for `/metrics`):
    /// renders by result, render duration, ready workers and replaced
    /// workers by reason.
    pub fn metrics(&self) -> String {
        let s = &self.stats;
        let n = |c: &AtomicU64| c.load(Ordering::Relaxed);
        let mut out = String::new();
        out.push_str("# HELP tylix_ssr_renders_total Server renders of hosted frontend pages, by result\n");
        out.push_str("# TYPE tylix_ssr_renders_total counter\n");
        for (result, counter) in [("ok", &s.ok), ("fallback", &s.fallback), ("redirect", &s.redirect)] {
            out.push_str(&format!(
                "tylix_ssr_renders_total{{result=\"{result}\"}} {}\n",
                n(counter)
            ));
        }
        out.push_str(
            "# HELP tylix_ssr_render_duration_seconds Server render time, from the request to the worker's result\n",
        );
        out.push_str("# TYPE tylix_ssr_render_duration_seconds histogram\n");
        let mut cumulative = 0;
        for (le, bucket) in BUCKETS.iter().zip(&s.buckets) {
            cumulative += n(bucket);
            out.push_str(&format!(
                "tylix_ssr_render_duration_seconds_bucket{{le=\"{le}\"}} {cumulative}\n"
            ));
        }
        let count = n(&s.count);
        out.push_str(&format!(
            "tylix_ssr_render_duration_seconds_bucket{{le=\"+Inf\"}} {count}\n"
        ));
        out.push_str(&format!(
            "tylix_ssr_render_duration_seconds_sum {}\n",
            n(&s.sum_micros) as f64 / 1e6
        ));
        out.push_str(&format!("tylix_ssr_render_duration_seconds_count {count}\n"));
        out.push_str("# HELP tylix_ssr_workers_ready Render workers ready to render\n");
        out.push_str("# TYPE tylix_ssr_workers_ready gauge\n");
        out.push_str(&format!("tylix_ssr_workers_ready {}\n", self.ready_workers()));
        out.push_str("# HELP tylix_ssr_workers_replaced_total Render workers replaced while running, by reason\n");
        out.push_str("# TYPE tylix_ssr_workers_replaced_total counter\n");
        for (reason, counter) in [
            ("max_renders", &s.recycled_renders),
            ("max_rss", &s.recycled_rss),
            ("unresponsive", &s.unresponsive),
        ] {
            out.push_str(&format!(
                "tylix_ssr_workers_replaced_total{{reason=\"{reason}\"}} {}\n",
                n(counter)
            ));
        }
        out
    }

    // Sends `request` (its `render` part; the id is added here) with
    // `body`, answers its loads, and returns the result. `assets`: the
    // worker may also ask for /_tylix/assets/ files. `parts` gets the
    // pieces of a streamed page.
    async fn exchange(
        &self,
        mut request: Value,
        body: &[u8],
        assets: bool,
        load: &(dyn Fn(String) -> LoadFuture + Send + Sync),
        parts: Option<mpsc::UnboundedSender<PagePart>>,
    ) -> Result<RenderOutcome, String> {
        let worker = self.pick()?;
        worker.ready().await?;
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, mut rx) = mpsc::unbounded_channel();
        worker.control.pending().insert(id, tx);
        worker.open.fetch_add(1, Ordering::Relaxed);
        worker.renders.fetch_add(1, Ordering::Relaxed);
        let mut registration = Registration {
            worker: worker.clone(),
            id,
            finished: false,
        };

        request["id"] = json!(id);
        worker.send(&request, body).await?;
        let mut loads = 0usize;
        let mut answering = FuturesUnordered::new();
        loop {
            tokio::select! {
                message = rx.recv() => {
                    let Some((header, part_body)) = message else {
                        return Err(worker.dead().unwrap_or_else(|| "the render worker exited".into()));
                    };
                    if let Some(info) = header.get("part") {
                        // Only when they were asked for.
                        if let Some(tx) = &parts {
                            let resume = info["resume"].as_u64().and_then(|n| usize::try_from(n).ok()).unwrap_or(0);
                            let _ = tx.send((part_body, resume.min(body.len())));
                        }
                    } else if let Some(request) = header.get("load") {
                        let seq = request["seq"].clone();
                        let target = request["url"].as_str().unwrap_or_default().to_string();
                        let asset = assets && target.starts_with(ASSETS_PATH);
                        if !asset {
                            loads += 1;
                        }
                        let answer: LoadFuture = if asset {
                            load(target)
                        } else if loads > MAX_LOADS {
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
                        if let Some(status) = failed["status"].as_u64().and_then(|s| u16::try_from(s).ok()) {
                            return Ok(RenderOutcome::Abort {
                                status,
                                message: failed["message"].as_str().unwrap_or_default().to_string(),
                            });
                        }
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
