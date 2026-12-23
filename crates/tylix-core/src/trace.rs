//! Tracing: which requests, jobs, renders and statements belong together
//! and how long each took, for an OpenTelemetry collector (Jaeger, Tempo,
//! Honeycomb, Datadog, ...). Node (`@tylix/core`) and Go
//! (`go.tylix.dev/trace`) send the same spans, over OTLP/HTTP as JSON.
//!
//! ```text
//! OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318   turns it on
//! OTEL_EXPORTER_OTLP_HEADERS=x-api-key=...            sent with each export
//! OTEL_SERVICE_NAME=shop                              default APP_NAME
//! OTEL_TRACES_SAMPLER_ARG=0.1                         one trace in ten
//! OTEL_BSP_SCHEDULE_DELAY=5000                        ms between exports
//! ```
//!
//! The server, queue and database trace themselves. Time work of your own:
//!
//! ```ignore
//! let rates = trace::span("fetch rates", async { fetch_rates().await }).await;
//! // A task of its own stays in the trace with carry():
//! tokio::spawn(trace::carry(async move { warm_cache().await }));
//! ```
//!
//! Off, nothing is recorded. This module only records: the `tylix` crate
//! sends what [`take`] gives.

use std::borrow::Cow;
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};

use crate::Env;

const BATCH: usize = 512;
const QUEUE_MAX: usize = 4096;
const FLUSH_EVERY: Duration = Duration::from_secs(5);

/// Where spans go.
#[derive(Debug, Clone, PartialEq)]
pub struct Settings {
    /// Where they are posted, such as `http://localhost:4318/v1/traces`.
    pub url: String,
    pub headers: Vec<(String, String)>,
    /// The app's name in the traces.
    pub service: String,
    /// The part of the traces that is recorded, 0 to 1.
    pub ratio: f64,
    /// The time between exports.
    pub every: Duration,
}

/// Undoes percent-encoding; text that isn't valid UTF-8 after it stays.
fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = |at: usize| bytes.get(at).and_then(|b| char::from(*b).to_digit(16));
        if bytes[i] == b'%'
            && let (Some(high), Some(low)) = (hex(i + 1), hex(i + 2))
        {
            out.push((high * 16 + low) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| text.to_string())
}

impl Settings {
    /// The `OTEL_*` settings, or `None` when tracing is off.
    pub fn from_env(env: &Env) -> Result<Option<Self>, String> {
        let value = |name: &str| {
            env.get_non_empty(name)
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };
        if value("OTEL_SDK_DISABLED").is_some_and(|v| v.eq_ignore_ascii_case("true")) {
            return Ok(None);
        }
        let Some(url) = value("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT").or_else(|| {
            value("OTEL_EXPORTER_OTLP_ENDPOINT").map(|base| format!("{}/v1/traces", base.trim_end_matches('/')))
        }) else {
            return Ok(None);
        };
        let host = url.strip_prefix("http://").or_else(|| url.strip_prefix("https://"));
        if host.is_none_or(|h| h.is_empty() || h.starts_with('/')) {
            return Err(format!(
                "OTEL_EXPORTER_OTLP_ENDPOINT must be an http:// or https:// URL, got {url:?}."
            ));
        }
        let ratio = match value("OTEL_TRACES_SAMPLER_ARG") {
            None => 1.0,
            Some(raw) => raw
                .parse::<f64>()
                .ok()
                .filter(|n| (0.0..=1.0).contains(n))
                .ok_or_else(|| format!("OTEL_TRACES_SAMPLER_ARG must be a number from 0 to 1, got {raw:?}."))?,
        };
        let headers = value("OTEL_EXPORTER_OTLP_TRACES_HEADERS")
            .or_else(|| value("OTEL_EXPORTER_OTLP_HEADERS"))
            .unwrap_or_default()
            .split(',')
            .filter_map(|part| part.split_once('='))
            .map(|(name, value)| (name.trim().to_string(), percent_decode(value.trim())))
            .filter(|(name, _)| !name.is_empty())
            .collect();
        Ok(Some(Self {
            url,
            headers,
            service: value("OTEL_SERVICE_NAME")
                .or_else(|| value("APP_NAME"))
                .unwrap_or_else(|| "tylix-app".into()),
            ratio,
            every: value("OTEL_BSP_SCHEDULE_DELAY")
                .and_then(|v| v.parse().ok())
                .filter(|ms| *ms > 0)
                .map_or(FLUSH_EVERY, Duration::from_millis),
        }))
    }
}

static ENABLED: AtomicBool = AtomicBool::new(false);
static SETTINGS: RwLock<Option<Arc<Settings>>> = RwLock::new(None);
static QUEUE: Mutex<Vec<Value>> = Mutex::new(Vec::new());
static DROPPED: AtomicUsize = AtomicUsize::new(0);

fn queue() -> MutexGuard<'static, Vec<Value>> {
    QUEUE.lock().unwrap_or_else(|p| p.into_inner())
}

/// Starts recording spans, with these settings; `None` stops it. What is
/// recorded waits for [`take`].
pub fn configure(settings: Option<Settings>) {
    ENABLED.store(settings.is_some(), Ordering::Relaxed);
    *SETTINGS.write().unwrap_or_else(|p| p.into_inner()) = settings.map(Arc::new);
}

/// Whether spans are recorded.
pub fn enabled() -> bool {
    ENABLED.load(Ordering::Relaxed)
}

/// The settings recording runs with.
pub fn settings() -> Option<Arc<Settings>> {
    SETTINGS.read().unwrap_or_else(|p| p.into_inner()).clone()
}

/// Whether enough spans wait for an export of their own.
pub fn batch_waiting() -> bool {
    queue().len() >= BATCH
}

/// How many spans were dropped since the last call: more came in than were
/// sent.
pub fn take_dropped() -> usize {
    DROPPED.swap(0, Ordering::Relaxed)
}

/// The next export, as the OTLP/JSON body to post, or `None` when nothing
/// waits.
pub fn take() -> Option<String> {
    let settings = settings()?;
    let spans: Vec<Value> = {
        let mut queue = queue();
        let n = queue.len().min(BATCH);
        queue.drain(..n).collect()
    };
    if spans.is_empty() {
        return None;
    }
    let resource = [
        ("service.name", Value::from(settings.service.as_str())),
        ("telemetry.sdk.language", "rust".into()),
        ("process.pid", std::process::id().into()),
    ];
    let resource: Vec<Value> = resource.iter().map(|(k, v)| attribute(k, v)).collect();
    Some(
        json!({ "resourceSpans": [{
            "resource": { "attributes": resource },
            "scopeSpans": [{ "scope": { "name": "tylix" }, "spans": spans }],
        }] })
        .to_string(),
    )
}

fn attribute(key: &str, value: &Value) -> Value {
    let value = match value {
        Value::Bool(b) => json!({ "boolValue": b }),
        Value::Number(n) if n.is_f64() => json!({ "doubleValue": n }),
        Value::Number(n) => json!({ "intValue": n.to_string() }),
        Value::String(s) => json!({ "stringValue": s }),
        other => json!({ "stringValue": other.to_string() }),
    };
    json!({ "key": key, "value": value })
}

/// What a span stands for (OpenTelemetry's `SpanKind`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Internal = 1,
    Server = 2,
    Client = 3,
    Producer = 4,
    Consumer = 5,
}

struct Record {
    name: Cow<'static, str>,
    attributes: Vec<Value>,
    error: Option<String>,
    ended: bool,
}

struct Inner {
    trace: u128,
    id: u64,
    parent: Option<u64>,
    sampled: bool,
    kind: Kind,
    start: SystemTime,
    record: Mutex<Record>,
}

/// One timed piece of a trace. It ends with [`Span::end`], or when its last
/// clone is dropped. While tracing is off it does nothing.
#[derive(Clone, Default)]
pub struct Span(Option<Arc<Inner>>);

tokio::task_local! {
    static CURRENT: Span;
}

fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0; N];
    let _ = getrandom::fill(&mut bytes);
    bytes
}

/// Reads a `traceparent` header: trace, span and whether it is recorded.
fn parse(header: &str) -> Option<(u128, u64, bool)> {
    let hex = |s: &str| s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    let mut parts = header.split('-');
    let (version, trace, id, flags) = (parts.next()?, parts.next()?, parts.next()?, parts.next()?);
    if (version.len(), trace.len(), id.len(), flags.len()) != (2, 32, 16, 2)
        || ![version, trace, id, flags].into_iter().all(hex)
        || version == "ff"
    {
        return None;
    }
    let (trace, id) = (u128::from_str_radix(trace, 16).ok()?, u64::from_str_radix(id, 16).ok()?);
    (trace != 0 && id != 0).then_some((trace, id, u8::from_str_radix(flags, 16).ok()? & 1 == 1))
}

fn nanos(at: SystemTime) -> String {
    at.duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos().to_string()
}

impl Span {
    /// Starts a span below the one the current code runs in.
    pub fn start(name: impl Into<Cow<'static, str>>) -> Self {
        Self::start_as(Kind::Internal, None, name)
    }

    /// [`Span::start`] for another kind of span. `parent`, a `traceparent`
    /// header, is what it goes on from; when it isn't one, the span the
    /// current code runs in.
    pub fn start_as(kind: Kind, parent: Option<&str>, name: impl Into<Cow<'static, str>>) -> Self {
        if !enabled() {
            return Self(None);
        }
        Self::new(kind, parent, name.into(), SystemTime::now())
    }

    fn new(kind: Kind, parent: Option<&str>, name: Cow<'static, str>, start: SystemTime) -> Self {
        let above = parent.and_then(parse).or_else(|| {
            let current = current();
            current.0.as_ref().map(|s| (s.trace, s.id, s.sampled))
        });
        let (trace, parent, sampled) = match above {
            Some((trace, id, sampled)) => (trace, Some(id), sampled),
            None => {
                let ratio = settings().map_or(0.0, |s| s.ratio);
                let roll = (u64::from_be_bytes(random()) >> 11) as f64 / (1u64 << 53) as f64;
                (u128::from_be_bytes(random()).max(1), None, roll < ratio)
            }
        };
        Self(Some(Arc::new(Inner {
            trace,
            id: u64::from_be_bytes(random()).max(1),
            parent,
            sampled,
            kind,
            start,
            record: Mutex::new(Record {
                name,
                attributes: Vec::new(),
                error: None,
                ended: false,
            }),
        })))
    }

    // What is recorded, unless it isn't.
    fn record(&self) -> Option<MutexGuard<'_, Record>> {
        let inner = self.0.as_ref().filter(|s| s.sampled)?;
        Some(inner.record.lock().unwrap_or_else(|p| p.into_inner()))
    }

    /// Adds an attribute.
    pub fn set(&self, key: &str, value: impl Into<Value>) {
        if let Some(mut record) = self.record() {
            record.attributes.push(attribute(key, &value.into()));
        }
    }

    /// Renames the span.
    pub fn set_name(&self, name: impl Into<Cow<'static, str>>) {
        if let Some(mut record) = self.record() {
            record.name = name.into();
        }
    }

    /// Marks the span as failed.
    pub fn fail(&self, error: impl std::fmt::Display) {
        if let Some(mut record) = self.record() {
            record.error = Some(error.to_string());
        }
    }

    /// Ends the span. Only the first call counts.
    pub fn end(&self) {
        if let Some(inner) = &self.0 {
            inner.end(SystemTime::now());
        }
    }

    /// The span as a `traceparent` header.
    pub fn traceparent(&self) -> Option<String> {
        self.0
            .as_ref()
            .map(|s| format!("00-{:032x}-{:016x}-{:02x}", s.trace, s.id, u8::from(s.sampled)))
    }

    /// Runs `work` inside the span, so that spans started in it belong to
    /// it.
    pub async fn scope<T>(&self, work: impl Future<Output = T>) -> T {
        if self.0.is_none() {
            return work.await;
        }
        CURRENT.scope(self.clone(), work).await
    }
}

impl Inner {
    fn end(&self, at: SystemTime) {
        if !self.sampled || !enabled() {
            return;
        }
        let mut record = self.record.lock().unwrap_or_else(|p| p.into_inner());
        if std::mem::replace(&mut record.ended, true) {
            return;
        }
        let mut span = json!({
            "traceId": format!("{:032x}", self.trace),
            "spanId": format!("{:016x}", self.id),
            "name": record.name,
            "kind": self.kind as u8,
            "startTimeUnixNano": nanos(self.start),
            "endTimeUnixNano": nanos(at.max(self.start)),
            "attributes": std::mem::take(&mut record.attributes),
        });
        if let Some(parent) = self.parent {
            span["parentSpanId"] = format!("{parent:016x}").into();
        }
        if let Some(error) = record.error.take() {
            span["status"] = json!({ "code": 2, "message": error });
        }
        let mut queue = queue();
        if queue.len() < QUEUE_MAX {
            queue.push(span);
        } else {
            DROPPED.fetch_add(1, Ordering::Relaxed);
        }
    }
}

impl Drop for Inner {
    fn drop(&mut self) {
        self.end(SystemTime::now());
    }
}

/// The span the current code runs in.
pub fn current() -> Span {
    CURRENT.try_with(Span::clone).unwrap_or_default()
}

/// The current span as a `traceparent` header, for calls to other services.
pub fn traceparent() -> Option<String> {
    current().traceparent()
}

/// Times `work` as a span of the current trace.
pub async fn span<T>(name: impl Into<Cow<'static, str>>, work: impl Future<Output = T>) -> T {
    let span = Span::start(name);
    let out = span.scope(work).await;
    span.end();
    out
}

/// `work` as part of the current trace wherever it runs: for
/// `tokio::spawn`, which starts outside of it.
pub fn carry<F: Future>(work: F) -> impl Future<Output = F::Output> + use<F> {
    let span = current();
    async move { span.scope(work).await }
}

/// Records a statement that just ran, as part of the current trace. Outside
/// of one it is left out: a worker's polling isn't a trace.
pub fn query(driver: &str, sql: &str, took: Duration, error: Option<&str>) {
    if !enabled() || !current().0.is_some_and(|s| s.sampled) {
        return;
    }
    let now = SystemTime::now();
    let sql = sql.trim();
    let verb = &sql[..sql.find(|c: char| !c.is_ascii_alphabetic()).unwrap_or(sql.len())];
    let name = if verb.is_empty() {
        "QUERY".to_string()
    } else {
        verb.to_ascii_uppercase()
    };
    let span = Span::new(Kind::Client, None, name.into(), now.checked_sub(took).unwrap_or(now));
    span.set(
        "db.system.name",
        match driver {
            "postgres" => "postgresql",
            "cockroach" => "cockroachdb",
            other => other,
        },
    );
    // The statement with its placeholders; its values stay out.
    span.set(
        "db.query.text",
        match sql.char_indices().nth(2000) {
            Some((at, _)) => format!("{}…", &sql[..at]),
            None => sql.to_string(),
        },
    );
    if let Some(error) = error {
        span.fail(error);
    }
    span.end();
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    fn env(pairs: &[(&str, &str)]) -> Env {
        Env::from_map(
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect::<HashMap<_, _>>(),
        )
    }

    #[test]
    fn settings_from_the_environment() {
        assert_eq!(Settings::from_env(&env(&[])), Ok(None));
        let s = Settings::from_env(&env(&[
            ("OTEL_EXPORTER_OTLP_ENDPOINT", "http://c:4318/"),
            ("OTEL_EXPORTER_OTLP_HEADERS", "x-api-key=a%20b, x=1"),
            ("APP_NAME", "Shop"),
            ("OTEL_TRACES_SAMPLER_ARG", "0.25"),
        ]))
        .unwrap()
        .unwrap();
        assert_eq!(s.url, "http://c:4318/v1/traces");
        assert_eq!(
            s.headers,
            [("x-api-key".into(), "a b".into()), ("x".into(), "1".into())]
        );
        assert_eq!((s.service.as_str(), s.ratio), ("Shop", 0.25));
        for bad in [
            &[("OTEL_EXPORTER_OTLP_ENDPOINT", "localhost:4318")][..],
            &[
                ("OTEL_EXPORTER_OTLP_ENDPOINT", "http://c"),
                ("OTEL_TRACES_SAMPLER_ARG", "2"),
            ],
        ] {
            assert!(Settings::from_env(&env(bad)).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn reads_traceparent() {
        let good = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
        assert_eq!(
            parse(good),
            Some((0x4bf9_2f35_77b3_4da6_a3ce_929d_0e0e_4736, 0x00f0_67aa_0ba9_02b7, true))
        );
        for bad in [
            "",
            "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7",
            "ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
            "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01x",
            "00-00000000000000000000000000000000-00f067aa0ba902b7-01",
            "00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01",
        ] {
            assert_eq!(parse(bad), None, "{bad}");
        }
    }

    // One test: recording is the process's.
    #[tokio::test]
    async fn spans_nest() {
        Span::start("off").end();
        assert!(take().is_none());
        configure(Some(Settings {
            url: "http://c".into(),
            headers: vec![],
            service: "t".into(),
            ratio: 1.0,
            every: FLUSH_EVERY,
        }));
        span("outer", async {
            let inner = Span::start("inner");
            inner
                .scope(async {
                    query("postgres", "select * from t where id = ?", Duration::ZERO, Some("gone"));
                    tokio::spawn(carry(async { Span::start("task").end() })).await.unwrap();
                })
                .await;
            inner.end();
            inner.end();
        })
        .await;
        query("postgres", "DELETE FROM t", Duration::ZERO, None);
        Span::start_as(
            Kind::Server,
            Some("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00"),
            "ignored",
        )
        .end();
        let body: Value = serde_json::from_str(&take().unwrap()).unwrap();
        configure(None);
        let spans = body["resourceSpans"][0]["scopeSpans"][0]["spans"].as_array().unwrap();
        let names: Vec<_> = spans.iter().map(|s| s["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["SELECT", "task", "inner", "outer"]);
        assert_eq!(spans[0]["parentSpanId"], spans[2]["spanId"]);
        assert_eq!(spans[1]["parentSpanId"], spans[2]["spanId"]);
        assert_eq!(spans[2]["parentSpanId"], spans[3]["spanId"]);
        assert_eq!(spans[0]["status"], json!({ "code": 2, "message": "gone" }));
    }
}
