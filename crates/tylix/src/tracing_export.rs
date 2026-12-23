//! Sends the spans `tylix_core::trace` records to the OpenTelemetry
//! collector, from a thread of its own: it starts before the app's runtime
//! and outlives it.

use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use tylix_core::{Env, trace};

const EXPORT_TIMEOUT: Duration = Duration::from_secs(10);
const LOOK_EVERY: Duration = Duration::from_millis(100);

struct Exporter {
    client: reqwest::Client,
    runtime: tokio::runtime::Runtime,
    // Said once, not every five seconds.
    failing: bool,
}

static EXPORTER: OnceLock<Mutex<Exporter>> = OnceLock::new();

/// Reads the `OTEL_*` settings and starts recording and sending; does
/// nothing without them. Returns whether spans are recorded.
pub(crate) fn start(env: &Env) -> Result<bool, String> {
    let Some(settings) = trace::Settings::from_env(env)? else {
        return Ok(false);
    };
    let failed = |e: &dyn std::fmt::Display| format!("Traces can't be sent: {e}");
    if EXPORTER.get().is_none() {
        let exporter = Exporter {
            client: reqwest::Client::builder()
                .timeout(EXPORT_TIMEOUT)
                // The runtime only runs during an export, so it can't tell
                // that the collector closed a connection kept since the last.
                .pool_max_idle_per_host(0)
                .build()
                .map_err(|e| failed(&e))?,
            runtime: tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|e| failed(&e))?,
            failing: false,
        };
        if EXPORTER.set(Mutex::new(exporter)).is_ok() {
            std::thread::Builder::new()
                .name("tylix-traces".into())
                .spawn(run)
                .map_err(|e| failed(&e))?;
        }
    }
    trace::configure(Some(settings));
    Ok(true)
}

fn run() {
    let mut sent = Instant::now();
    loop {
        let every = trace::settings().map_or(Duration::from_secs(5), |s| s.every);
        std::thread::sleep(LOOK_EVERY.min(every));
        if sent.elapsed() >= every || trace::batch_waiting() {
            flush();
            sent = Instant::now();
        }
    }
}

/// Sends what is waiting. Blocks: for the exporter's thread, and `main`
/// before it returns.
pub(crate) fn flush() {
    let (Some(exporter), Some(settings)) = (EXPORTER.get(), trace::settings()) else {
        return;
    };
    let mut exporter = exporter.lock().unwrap_or_else(|p| p.into_inner());
    let dropped = trace::take_dropped();
    if dropped > 0 {
        tracing::warn!("{dropped} trace span(s) dropped: more came in than could be sent.");
    }
    while let Some(body) = trace::take() {
        let mut request = exporter.client.post(&settings.url).body(body);
        for (name, value) in &settings.headers {
            request = request.header(name, value);
        }
        let answer = exporter
            .runtime
            .block_on(async { request.header("content-type", "application/json").send().await });
        let problem = match answer {
            Ok(res) if res.status().is_success() => None,
            Ok(res) => Some(format!("it answered {}", res.status().as_u16())),
            Err(err) => Some(std::error::Error::source(&err).map_or_else(|| err.to_string(), ToString::to_string)),
        };
        if let Some(problem) = &problem
            && !exporter.failing
        {
            tracing::warn!("Traces can't be sent: {problem}");
        }
        exporter.failing = problem.is_some();
    }
}
