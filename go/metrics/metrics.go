// Package metrics keeps counters, gauges and histograms and writes them in
// the Prometheus text format: what the server answers on /metrics
// (METRICS=true). The server, the database and the page renderer record
// theirs here, under the names the Node server uses. Add your own:
//
//	var sent = metrics.NewCounter("invoices_sent_total", "Invoices sent", "channel")
//	sent.Inc("email")
//
//	var render = metrics.NewHistogram("pdf_render_seconds", "PDF render time", nil)
//	render.Observe(0.42)
package metrics

import (
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
)

// DefaultBuckets are a histogram's upper bounds, in seconds, as on Node.
var DefaultBuckets = []float64{0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10}

// Registry holds metrics by name.
type Registry struct {
	mu      sync.Mutex
	order   []string
	metrics map[string]metric
}

type metric interface {
	kind() string
	help() string
	write(b *strings.Builder, name string)
}

// Default is the registry /metrics answers with.
var Default = NewRegistry()

// NewRegistry returns an empty registry.
func NewRegistry() *Registry { return &Registry{metrics: map[string]metric{}} }

var validName = regexp.MustCompile(`^[a-zA-Z_:][a-zA-Z0-9_:]*$`)

// define returns the metric called name, adding m when there is none. A
// name used for two kinds of metric is a mistake: it panics.
func define[M metric](r *Registry, name string, m M, replace bool) M {
	if !validName.MatchString(name) {
		panic(fmt.Sprintf("metrics: invalid name %q", name))
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if old, ok := r.metrics[name]; ok {
		same, ok := old.(M)
		if !ok {
			panic(fmt.Sprintf("metrics: %s is a %s already", name, old.kind()))
		}
		if !replace {
			return same
		}
	} else {
		r.order = append(r.order, name)
	}
	r.metrics[name] = m
	return m
}

// Render is every metric in the Prometheus text format, in the order they
// were added.
func (r *Registry) Render() string {
	r.mu.Lock()
	names := append([]string(nil), r.order...)
	all := make([]metric, len(names))
	for i, name := range names {
		all[i] = r.metrics[name]
	}
	r.mu.Unlock()
	var b strings.Builder
	for i, m := range all {
		fmt.Fprintf(&b, "# HELP %s %s\n# TYPE %s %s\n", names[i], m.help(), names[i], m.kind())
		m.write(&b, names[i])
	}
	return b.String()
}

// family is a metric's series, one per set of label values.
type family[S any] struct {
	text   string
	labels []string
	mu     sync.RWMutex
	series map[string]*S
}

func (f *family[S]) help() string { return f.text }

func (f *family[S]) get(values []string, create func() *S) *S {
	if len(values) != len(f.labels) {
		panic(fmt.Sprintf("metrics: %d label values for the labels %v", len(values), f.labels))
	}
	key := ""
	switch len(values) {
	case 0:
	case 1:
		key = values[0]
	default:
		key = strings.Join(values, "\x00")
	}
	f.mu.RLock()
	s := f.series[key]
	f.mu.RUnlock()
	if s != nil {
		return s
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if s = f.series[key]; s == nil {
		s = create()
		f.series[strings.Clone(key)] = s
	}
	return s
}

// each calls fn for every series, sorted, with its labels as they are
// written ("" or `method="GET",status="200"`).
func (f *family[S]) each(fn func(labels string, s *S)) {
	f.mu.RLock()
	keys := make([]string, 0, len(f.series))
	for k := range f.series {
		keys = append(keys, k)
	}
	f.mu.RUnlock()
	sort.Strings(keys)
	for _, k := range keys {
		f.mu.RLock()
		s := f.series[k]
		f.mu.RUnlock()
		var parts []string
		if len(f.labels) > 0 {
			for i, v := range strings.Split(k, "\x00") {
				parts = append(parts, f.labels[i]+`="`+escape.Replace(v)+`"`)
			}
		}
		fn(strings.Join(parts, ","), s)
	}
}

var escape = strings.NewReplacer(`\`, `\\`, "\n", `\n`, `"`, `\"`)

func braces(labels string) string {
	if labels == "" {
		return ""
	}
	return "{" + labels + "}"
}

func number(f float64) string { return strconv.FormatFloat(f, 'f', -1, 64) }

// Counter only goes up.
type Counter struct{ family[atomic.Int64] }

func (*Counter) kind() string { return "counter" }

func (c *Counter) write(b *strings.Builder, name string) {
	c.each(func(labels string, n *atomic.Int64) { fmt.Fprintf(b, "%s%s %d\n", name, braces(labels), n.Load()) })
}

// Inc adds one to the series with these label values.
func (c *Counter) Inc(values ...string) { c.Add(1, values...) }

// Add adds n.
func (c *Counter) Add(n int64, values ...string) {
	c.get(values, func() *atomic.Int64 { return &atomic.Int64{} }).Add(n)
}

// Counter returns the counter called name, adding it the first time.
func (r *Registry) Counter(name, help string, labels ...string) *Counter {
	return define(r, name, &Counter{family[atomic.Int64]{text: help, labels: labels, series: map[string]*atomic.Int64{}}}, false)
}

// NewCounter is Default.Counter.
func NewCounter(name, help string, labels ...string) *Counter {
	return Default.Counter(name, help, labels...)
}

type histogram struct {
	mu     sync.Mutex
	counts []int64 // per bucket, not cumulative; the last is above all of them
	sum    float64
}

// Histogram counts values by size, such as how long something took.
type Histogram struct {
	family[histogram]
	buckets []float64
}

func (*Histogram) kind() string { return "histogram" }

// Observe records value in the series with these label values.
func (h *Histogram) Observe(value float64, values ...string) {
	s := h.get(values, func() *histogram { return &histogram{counts: make([]int64, len(h.buckets)+1)} })
	i := sort.SearchFloat64s(h.buckets, value)
	s.mu.Lock()
	s.counts[i]++
	s.sum += value
	s.mu.Unlock()
}

func (h *Histogram) write(b *strings.Builder, name string) {
	h.each(func(labels string, s *histogram) {
		s.mu.Lock()
		counts, sum := append([]int64(nil), s.counts...), s.sum
		s.mu.Unlock()
		sep := ""
		if labels != "" {
			sep = ","
		}
		total := int64(0)
		for i, n := range counts {
			total += n
			le := "+Inf"
			if i < len(h.buckets) {
				le = number(h.buckets[i])
			}
			fmt.Fprintf(b, "%s_bucket{%s%sle=\"%s\"} %d\n", name, labels, sep, le, total)
		}
		fmt.Fprintf(b, "%s_sum%s %s\n%s_count%s %d\n", name, braces(labels), number(sum), name, braces(labels), total)
	})
}

// Histogram returns the histogram called name, adding it the first time.
// buckets are its upper bounds, smallest first (nil: DefaultBuckets).
func (r *Registry) Histogram(name, help string, buckets []float64, labels ...string) *Histogram {
	if buckets == nil {
		buckets = DefaultBuckets
	}
	return define(r, name, &Histogram{family[histogram]{text: help, labels: labels, series: map[string]*histogram{}}, buckets}, false)
}

// NewHistogram is Default.Histogram.
func NewHistogram(name, help string, buckets []float64, labels ...string) *Histogram {
	return Default.Histogram(name, help, buckets, labels...)
}

// Gauge is a value that goes up and down.
type Gauge struct {
	family[atomic.Uint64]
	read func(set func(value float64, values ...string))
}

func (*Gauge) kind() string { return "gauge" }

// Set sets the series with these label values.
func (g *Gauge) Set(value float64, values ...string) {
	g.get(values, func() *atomic.Uint64 { return &atomic.Uint64{} }).Store(math.Float64bits(value))
}

func (g *Gauge) write(b *strings.Builder, name string) {
	if g.read != nil {
		g.read(g.Set)
	}
	g.each(func(labels string, v *atomic.Uint64) {
		fmt.Fprintf(b, "%s%s %s\n", name, braces(labels), number(math.Float64frombits(v.Load())))
	})
}

// Gauge returns the gauge called name, adding it the first time.
func (r *Registry) Gauge(name, help string, labels ...string) *Gauge {
	return define(r, name, &Gauge{family: family[atomic.Uint64]{text: help, labels: labels, series: map[string]*atomic.Uint64{}}}, false)
}

// NewGauge is Default.Gauge.
func NewGauge(name, help string, labels ...string) *Gauge {
	return Default.Gauge(name, help, labels...)
}

// GaugeFunc adds a gauge read when the metrics are: read calls set for
// each series. A second one with the same name takes the first one's place.
func (r *Registry) GaugeFunc(name, help string, labels []string, read func(set func(value float64, values ...string))) {
	define(r, name, &Gauge{family: family[atomic.Uint64]{text: help, labels: labels, series: map[string]*atomic.Uint64{}}, read: read}, true)
}
