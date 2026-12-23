//! Counters, gauges and histograms in the Prometheus text format: what the
//! server answers on `/metrics` (`METRICS=true`). The server, the database
//! and the page renderer record theirs here, under the names the Node server
//! uses. Add your own:
//!
//! ```
//! use tylix_core::metrics;
//!
//! metrics::counter("invoices_sent_total", "Invoices sent", &["channel"]).inc(&["email"]);
//! metrics::histogram("pdf_render_seconds", "PDF render time", metrics::BUCKETS, &[]).observe(0.42, &[]);
//! ```

use std::collections::{BTreeMap, HashMap};
use std::fmt::Write;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, PoisonError, RwLock};

/// A histogram's default upper bounds, in seconds, as on Node.
pub const BUCKETS: &[f64] = &[0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0];

/// One metric's series, by their label values.
struct Family<S> {
    help: String,
    labels: Vec<String>,
    series: RwLock<HashMap<String, Arc<S>>>,
}

impl<S> Family<S> {
    fn new(help: &str, labels: &[&str]) -> Self {
        Self {
            help: help.into(),
            labels: labels.iter().map(ToString::to_string).collect(),
            series: RwLock::default(),
        }
    }

    fn get(&self, values: &[&str], create: impl FnOnce() -> S) -> Arc<S> {
        assert_eq!(values.len(), self.labels.len(), "label values for {:?}", self.labels);
        let key = values.join("\0");
        if let Some(s) = self.series.read().unwrap_or_else(PoisonError::into_inner).get(&key) {
            return s.clone();
        }
        let mut series = self.series.write().unwrap_or_else(PoisonError::into_inner);
        series.entry(key).or_insert_with(|| Arc::new(create())).clone()
    }

    /// Every series, sorted, with its labels as they are written.
    fn each(&self, mut f: impl FnMut(&str, &S)) {
        let series = self.series.read().unwrap_or_else(PoisonError::into_inner);
        for (key, s) in series.iter().collect::<BTreeMap<_, _>>() {
            let mut text = String::new();
            if !self.labels.is_empty() {
                for (name, value) in self.labels.iter().zip(key.split('\0')) {
                    let comma = if text.is_empty() { "" } else { "," };
                    let value = value.replace('\\', "\\\\").replace('\n', "\\n").replace('"', "\\\"");
                    let _ = write!(text, "{comma}{name}=\"{value}\"");
                }
            }
            f(&text, s);
        }
    }
}

fn braces(labels: &str) -> String {
    if labels.is_empty() {
        String::new()
    } else {
        format!("{{{labels}}}")
    }
}

/// Only goes up.
pub struct Counter(Family<AtomicU64>);

impl Counter {
    /// Adds one to the series with these label values.
    pub fn inc(&self, values: &[&str]) {
        self.add(1, values);
    }

    pub fn add(&self, n: u64, values: &[&str]) {
        self.0.get(values, AtomicU64::default).fetch_add(n, Ordering::Relaxed);
    }
}

/// A value that goes up and down.
pub struct Gauge(Family<AtomicU64>);

impl Gauge {
    pub fn set(&self, value: f64, values: &[&str]) {
        self.0
            .get(values, AtomicU64::default)
            .store(value.to_bits(), Ordering::Relaxed);
    }
}

struct Counts {
    /// Per bucket, not cumulative; the last is above all of them.
    buckets: Vec<u64>,
    sum: f64,
}

/// Counts values by size, such as how long something took.
pub struct Histogram {
    family: Family<Mutex<Counts>>,
    bounds: Vec<f64>,
}

impl Histogram {
    pub fn observe(&self, value: f64, values: &[&str]) {
        let series = self.family.get(values, || {
            Mutex::new(Counts {
                buckets: vec![0; self.bounds.len() + 1],
                sum: 0.0,
            })
        });
        let at = self.bounds.partition_point(|bound| *bound < value);
        let mut counts = series.lock().unwrap_or_else(PoisonError::into_inner);
        counts.buckets[at] += 1;
        counts.sum += value;
    }
}

#[derive(Clone)]
enum Metric {
    Counter(Arc<Counter>),
    Gauge(Arc<Gauge>),
    Histogram(Arc<Histogram>),
}

/// Metrics by name.
#[derive(Default)]
pub struct Registry(Mutex<Vec<(String, Metric)>>);

impl Registry {
    fn define(&self, name: &str, create: impl FnOnce() -> Metric) -> Metric {
        let valid =
            |(i, c): (usize, char)| c.is_ascii_alphabetic() || c == '_' || c == ':' || i > 0 && c.is_ascii_digit();
        assert!(
            !name.is_empty() && name.chars().enumerate().all(valid),
            "invalid metric name {name:?}"
        );
        let mut all = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((_, metric)) = all.iter().find(|(n, _)| n == name) {
            return metric.clone();
        }
        let metric = create();
        all.push((name.into(), metric.clone()));
        metric
    }

    /// The counter called `name`, added the first time.
    ///
    /// # Panics
    ///
    /// When the name is invalid, or already another kind of metric.
    pub fn counter(&self, name: &str, help: &str, labels: &[&str]) -> Arc<Counter> {
        match self.define(name, || Metric::Counter(Arc::new(Counter(Family::new(help, labels))))) {
            Metric::Counter(c) => c,
            _ => panic!("the metric {name} isn't a counter"),
        }
    }

    /// The gauge called `name`, added the first time (panics as
    /// [`Registry::counter`]).
    pub fn gauge(&self, name: &str, help: &str, labels: &[&str]) -> Arc<Gauge> {
        match self.define(name, || Metric::Gauge(Arc::new(Gauge(Family::new(help, labels))))) {
            Metric::Gauge(g) => g,
            _ => panic!("the metric {name} isn't a gauge"),
        }
    }

    /// The histogram called `name`, added the first time (panics as
    /// [`Registry::counter`]). `bounds` are its upper bounds, smallest first.
    pub fn histogram(&self, name: &str, help: &str, bounds: &[f64], labels: &[&str]) -> Arc<Histogram> {
        let create = || {
            Metric::Histogram(Arc::new(Histogram {
                family: Family::new(help, labels),
                bounds: bounds.to_vec(),
            }))
        };
        match self.define(name, create) {
            Metric::Histogram(h) => h,
            _ => panic!("the metric {name} isn't a histogram"),
        }
    }

    /// Every metric in the Prometheus text format, in the order they were
    /// added.
    pub fn render(&self) -> String {
        let all = self.0.lock().unwrap_or_else(PoisonError::into_inner).clone();
        let mut out = String::new();
        for (name, metric) in all {
            let (kind, help) = match &metric {
                Metric::Counter(c) => ("counter", &c.0.help),
                Metric::Gauge(g) => ("gauge", &g.0.help),
                Metric::Histogram(h) => ("histogram", &h.family.help),
            };
            let _ = writeln!(out, "# HELP {name} {help}\n# TYPE {name} {kind}");
            match &metric {
                Metric::Counter(c) => c.0.each(|labels, n| {
                    let _ = writeln!(out, "{name}{} {}", braces(labels), n.load(Ordering::Relaxed));
                }),
                Metric::Gauge(g) => g.0.each(|labels, n| {
                    let _ = writeln!(
                        out,
                        "{name}{} {}",
                        braces(labels),
                        f64::from_bits(n.load(Ordering::Relaxed))
                    );
                }),
                Metric::Histogram(h) => h.family.each(|labels, counts| {
                    let counts = counts.lock().unwrap_or_else(PoisonError::into_inner);
                    let comma = if labels.is_empty() { "" } else { "," };
                    let mut total = 0;
                    for (i, n) in counts.buckets.iter().enumerate() {
                        total += n;
                        let le = h.bounds.get(i).map_or("+Inf".to_string(), ToString::to_string);
                        let _ = writeln!(out, "{name}_bucket{{{labels}{comma}le=\"{le}\"}} {total}");
                    }
                    let labels = braces(labels);
                    let _ = writeln!(out, "{name}_sum{labels} {}\n{name}_count{labels} {total}", counts.sum);
                }),
            }
        }
        out
    }
}

/// The registry `/metrics` answers with.
pub static DEFAULT: LazyLock<Registry> = LazyLock::new(Registry::default);

/// [`Registry::counter`] of [`DEFAULT`].
pub fn counter(name: &str, help: &str, labels: &[&str]) -> Arc<Counter> {
    DEFAULT.counter(name, help, labels)
}

/// [`Registry::gauge`] of [`DEFAULT`].
pub fn gauge(name: &str, help: &str, labels: &[&str]) -> Arc<Gauge> {
    DEFAULT.gauge(name, help, labels)
}

/// [`Registry::histogram`] of [`DEFAULT`].
pub fn histogram(name: &str, help: &str, bounds: &[f64], labels: &[&str]) -> Arc<Histogram> {
    DEFAULT.histogram(name, help, bounds, labels)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_like_node() {
        let r = Registry::default();
        let requests = r.counter("http_requests_total", "HTTP requests", &["method", "status"]);
        requests.add(3, &["GET", "200"]);
        r.counter("http_requests_total", "again", &["method", "status"])
            .inc(&["POST", "a\"b\\\n"]);
        let took = r.histogram("took_seconds", "Time", &[0.1, 1.0], &["route"]);
        for v in [0.1, 0.5, 3.0] {
            took.observe(v, &["/posts/:id"]);
        }
        r.gauge("size", "Size", &[]).set(1.5, &[]);
        assert_eq!(
            r.render(),
            r#"# HELP http_requests_total HTTP requests
# TYPE http_requests_total counter
http_requests_total{method="GET",status="200"} 3
http_requests_total{method="POST",status="a\"b\\\n"} 1
# HELP took_seconds Time
# TYPE took_seconds histogram
took_seconds_bucket{route="/posts/:id",le="0.1"} 1
took_seconds_bucket{route="/posts/:id",le="1"} 2
took_seconds_bucket{route="/posts/:id",le="+Inf"} 3
took_seconds_sum{route="/posts/:id"} 3.6
took_seconds_count{route="/posts/:id"} 3
# HELP size Size
# TYPE size gauge
size 1.5
"#
        );
    }
}
