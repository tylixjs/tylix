// Package trace records which requests, jobs, renders and statements belong
// together and how long each took, and sends that to an OpenTelemetry
// collector (Jaeger, Tempo, Honeycomb, Datadog, ...) over OTLP/HTTP as JSON.
// Node (@tylix/core) and Rust (tylix_core::trace) send the same spans.
//
//	OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318   turns it on
//	OTEL_EXPORTER_OTLP_HEADERS=x-api-key=...            sent with each export
//	OTEL_SERVICE_NAME=shop                              default APP_NAME
//	OTEL_TRACES_SAMPLER_ARG=0.1                         one trace in ten
//	OTEL_BSP_SCHEDULE_DELAY=5000                        ms between exports
//
// The server, queue and database trace themselves. Time work of your own:
//
//	ctx, span := trace.Start(ctx, "fetch rates")
//	defer span.End()
//
// Off, nothing is recorded: Start returns a nil *Span, whose methods do
// nothing.
package trace

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"

	"go.tylix.dev/ordered"
)

const (
	flushEvery    = 5 * time.Second
	batchSize     = 512
	queueMax      = 4096
	exportTimeout = 10 * time.Second
)

// Kind is what a span stands for (OpenTelemetry's SpanKind).
type Kind int

// The kinds of span.
const (
	Internal Kind = 1 + iota
	Server
	Client
	Producer
	Consumer
)

// Settings is where spans go.
type Settings struct {
	// URL is where they are posted, such as http://localhost:4318/v1/traces.
	URL     string
	Headers map[string]string
	// Service is the app's name in the traces.
	Service string
	// Ratio is the part of the traces that is recorded, 0 to 1.
	Ratio float64
	// Every is the time between exports (default 5 s).
	Every time.Duration
}

// FromEnv is the OTEL_* settings, or nil when tracing is off.
func FromEnv(get func(string) string) (*Settings, error) {
	value := func(name string) string { return strings.TrimSpace(get(name)) }
	if strings.EqualFold(value("OTEL_SDK_DISABLED"), "true") {
		return nil, nil
	}
	target := value("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT")
	if target == "" {
		base := strings.TrimRight(value("OTEL_EXPORTER_OTLP_ENDPOINT"), "/")
		if base == "" {
			return nil, nil
		}
		target = base + "/v1/traces"
	}
	if u, err := url.Parse(target); err != nil || u.Host == "" || u.Scheme != "http" && u.Scheme != "https" {
		return nil, fmt.Errorf("OTEL_EXPORTER_OTLP_ENDPOINT must be an http:// or https:// URL, got %q", target)
	}
	s := &Settings{URL: target, Headers: map[string]string{}, Service: "tylix-app", Ratio: 1, Every: flushEvery}
	if raw := value("OTEL_TRACES_SAMPLER_ARG"); raw != "" {
		ratio, err := strconv.ParseFloat(raw, 64)
		if err != nil || !(ratio >= 0 && ratio <= 1) {
			return nil, fmt.Errorf("OTEL_TRACES_SAMPLER_ARG must be a number from 0 to 1, got %q", raw)
		}
		s.Ratio = ratio
	}
	headers := value("OTEL_EXPORTER_OTLP_TRACES_HEADERS")
	if headers == "" {
		headers = value("OTEL_EXPORTER_OTLP_HEADERS")
	}
	for part := range strings.SplitSeq(headers, ",") {
		name, v, ok := strings.Cut(part, "=")
		if name = strings.TrimSpace(name); !ok || name == "" {
			continue
		}
		v = strings.TrimSpace(v)
		if decoded, err := url.PathUnescape(v); err == nil {
			v = decoded
		}
		s.Headers[name] = v
	}
	for _, name := range []string{"OTEL_SERVICE_NAME", "APP_NAME"} {
		if v := value(name); v != "" {
			s.Service = v
			break
		}
	}
	if ms, err := strconv.Atoi(value("OTEL_BSP_SCHEDULE_DELAY")); err == nil && ms > 0 {
		s.Every = time.Duration(ms) * time.Millisecond
	}
	return s, nil
}

type wireSpan struct {
	TraceID      string      `json:"traceId"`
	SpanID       string      `json:"spanId"`
	ParentSpanID string      `json:"parentSpanId,omitempty"`
	Name         string      `json:"name"`
	Kind         Kind        `json:"kind"`
	Start        string      `json:"startTimeUnixNano"`
	End          string      `json:"endTimeUnixNano"`
	Attributes   []attribute `json:"attributes"`
	Status       *wireStatus `json:"status,omitempty"`
}

type wireStatus struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type attribute struct {
	Key   string         `json:"key"`
	Value map[string]any `json:"value"`
}

func attr(key string, value any) attribute {
	var v map[string]any
	switch x := value.(type) {
	case bool:
		v = map[string]any{"boolValue": x}
	case int:
		v = map[string]any{"intValue": strconv.Itoa(x)}
	case int64:
		v = map[string]any{"intValue": strconv.FormatInt(x, 10)}
	case float64:
		v = map[string]any{"doubleValue": x}
	case string:
		v = map[string]any{"stringValue": x}
	default:
		v = map[string]any{"stringValue": fmt.Sprint(x)}
	}
	return attribute{key, v}
}

type exporter struct {
	settings Settings
	log      *slog.Logger
	client   *http.Client
	mu       sync.Mutex
	queue    []wireSpan
	dropped  int
	sending  sync.Mutex // one export at a time
	failing  bool       // said once, not every five seconds
	full     chan struct{}
	stop     chan struct{}
}

var active atomic.Pointer[exporter]

// Configure starts sending spans to s.URL, in place of an earlier
// Configure. nil stops it.
func Configure(s *Settings, log *slog.Logger) {
	var next *exporter
	if s != nil {
		if log == nil {
			log = slog.Default()
		}
		next = &exporter{settings: *s, log: log, client: &http.Client{Timeout: exportTimeout}, full: make(chan struct{}, 1), stop: make(chan struct{})}
		if next.settings.Every <= 0 {
			next.settings.Every = flushEvery
		}
		go next.run()
	}
	if old := active.Swap(next); old != nil {
		close(old.stop)
	}
}

// Enabled is whether spans are recorded.
func Enabled() bool { return active.Load() != nil }

// Flush sends what is waiting: before the process exits.
func Flush() {
	if e := active.Load(); e != nil {
		e.flush()
	}
}

func (e *exporter) run() {
	tick := time.NewTicker(e.settings.Every)
	defer tick.Stop()
	for {
		select {
		case <-tick.C:
		case <-e.full:
		case <-e.stop:
			e.flush()
			return
		}
		e.flush()
	}
}

func (e *exporter) add(s wireSpan) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if len(e.queue) >= queueMax {
		e.dropped++
		return
	}
	e.queue = append(e.queue, s)
	if len(e.queue) == batchSize {
		select {
		case e.full <- struct{}{}:
		default:
		}
	}
}

func (e *exporter) flush() {
	e.sending.Lock()
	defer e.sending.Unlock()
	e.mu.Lock()
	spans, dropped := e.queue, e.dropped
	e.queue, e.dropped = nil, 0
	e.mu.Unlock()
	if dropped > 0 {
		e.log.Warn(fmt.Sprintf("%d trace span(s) dropped: more came in than could be sent.", dropped))
	}
	for len(spans) > 0 {
		n := min(len(spans), batchSize)
		if err := e.send(spans[:n]); err == nil {
			e.failing = false
		} else if !e.failing {
			e.failing = true
			e.log.Warn("Traces can't be sent: " + err.Error())
		}
		spans = spans[n:]
	}
}

func (e *exporter) send(spans []wireSpan) error {
	body, err := json.Marshal(ordered.New("resourceSpans", []any{ordered.New(
		"resource", ordered.New("attributes", []attribute{
			attr("service.name", e.settings.Service), attr("telemetry.sdk.language", "go"), attr("process.pid", os.Getpid()),
		}),
		"scopeSpans", []any{ordered.New("scope", ordered.New("name", "tylix"), "spans", spans)},
	)}))
	if err != nil {
		return err
	}
	req, err := http.NewRequest(http.MethodPost, e.settings.URL, bytes.NewReader(body))
	if err != nil {
		return err
	}
	for name, value := range e.settings.Headers {
		req.Header.Set(name, value)
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := e.client.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = res.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 1<<20))
	if res.StatusCode >= 300 {
		return fmt.Errorf("%s answered %d", req.URL.Host, res.StatusCode)
	}
	return nil
}

// Span is one timed piece of a trace. A nil *Span does nothing.
type Span struct {
	mu      sync.Mutex
	name    string
	kind    Kind
	trace   [16]byte
	id      [8]byte
	parent  [8]byte
	sampled bool
	start   time.Time
	attrs   []attribute
	err     string
	ended   bool
}

type spanKey struct{}

// Current is the span ctx runs in, or nil.
func Current(ctx context.Context) *Span {
	s, _ := ctx.Value(spanKey{}).(*Span)
	return s
}

// Start starts a span below the one ctx runs in, and gives the context for
// what belongs to it. attrs are names and values, in turn. End it.
func Start(ctx context.Context, name string, attrs ...any) (context.Context, *Span) {
	return StartKind(ctx, Internal, "", name, attrs...)
}

// StartKind is Start for a span of another kind. parent, a traceparent
// header, is what it goes on from; when it isn't one, the span ctx runs in.
func StartKind(ctx context.Context, kind Kind, parent, name string, attrs ...any) (context.Context, *Span) {
	e := active.Load()
	if e == nil {
		return ctx, nil
	}
	s := newSpan(e, Current(ctx), parent, kind, name, attrs)
	return context.WithValue(ctx, spanKey{}, s), s
}

func newSpan(e *exporter, above *Span, parent string, kind Kind, name string, attrs []any) *Span {
	s := &Span{name: name, kind: kind, start: time.Now()}
	binary.BigEndian.PutUint64(s.id[:], rand.Uint64()|1)
	if trace, id, sampled, ok := parse(parent); ok {
		s.trace, s.parent, s.sampled = trace, id, sampled
	} else if above != nil {
		s.trace, s.parent, s.sampled = above.trace, above.id, above.sampled
	} else {
		binary.BigEndian.PutUint64(s.trace[:8], rand.Uint64())
		binary.BigEndian.PutUint64(s.trace[8:], rand.Uint64()|1)
		s.sampled = rand.Float64() < e.settings.Ratio
	}
	s.Set(attrs...)
	return s
}

// parse reads a traceparent header.
func parse(h string) (trace [16]byte, id [8]byte, sampled, ok bool) {
	if len(h) < 55 || h[2] != '-' || h[35] != '-' || h[52] != '-' || len(h) > 55 && h[55] != '-' || h[:2] == "ff" || strings.ToLower(h[:55]) != h[:55] {
		return trace, id, false, false
	}
	var version, flags [1]byte
	for _, part := range []struct {
		to   []byte
		from string
	}{{version[:], h[:2]}, {trace[:], h[3:35]}, {id[:], h[36:52]}, {flags[:], h[53:55]}} {
		if _, err := hex.Decode(part.to, []byte(part.from)); err != nil {
			return trace, id, false, false
		}
	}
	return trace, id, flags[0]&1 == 1, trace != [16]byte{} && id != [8]byte{}
}

// Set adds attributes: names and values, in turn.
func (s *Span) Set(attrs ...any) {
	if s == nil || !s.sampled {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := 0; i+1 < len(attrs); i += 2 {
		s.attrs = append(s.attrs, attr(fmt.Sprint(attrs[i]), attrs[i+1]))
	}
}

// SetName renames the span.
func (s *Span) SetName(name string) {
	if s != nil {
		s.mu.Lock()
		s.name = name
		s.mu.Unlock()
	}
}

// Fail marks the span as failed. A nil err changes nothing.
func (s *Span) Fail(err error) {
	if s != nil && err != nil {
		s.mu.Lock()
		s.err = err.Error()
		s.mu.Unlock()
	}
}

// End ends the span. Only the first call counts.
func (s *Span) End() {
	if s != nil {
		s.end(time.Now())
	}
}

func (s *Span) end(at time.Time) {
	e := active.Load()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ended || !s.sampled || e == nil {
		return
	}
	s.ended = true
	w := wireSpan{
		TraceID: hex.EncodeToString(s.trace[:]), SpanID: hex.EncodeToString(s.id[:]), Name: s.name, Kind: s.kind,
		Start: strconv.FormatInt(s.start.UnixNano(), 10), End: strconv.FormatInt(at.UnixNano(), 10), Attributes: s.attrs,
	}
	if s.parent != [8]byte{} {
		w.ParentSpanID = hex.EncodeToString(s.parent[:])
	}
	if s.err != "" {
		w.Status = &wireStatus{2, s.err}
	}
	e.add(w)
}

// Parent is the current span as a traceparent header, for calls to other
// services ("" without one).
func Parent(ctx context.Context) string {
	s := Current(ctx)
	if s == nil {
		return ""
	}
	flags := "00"
	if s.sampled {
		flags = "01"
	}
	return "00-" + hex.EncodeToString(s.trace[:]) + "-" + hex.EncodeToString(s.id[:]) + "-" + flags
}

// Query records a statement that just ran, as part of the trace ctx is in.
// Outside of one it is left out: a worker's polling isn't a trace.
func Query(ctx context.Context, driver, sql string, took time.Duration, err error) {
	e, above := active.Load(), Current(ctx)
	if e == nil || above == nil || !above.sampled {
		return
	}
	switch driver {
	case "postgres":
		driver = "postgresql"
	case "cockroach":
		driver = "cockroachdb"
	}
	sql = strings.TrimSpace(sql)
	verb := sql
	if i := strings.IndexFunc(sql, func(r rune) bool { return !unicode.IsLetter(r) }); i >= 0 {
		verb = sql[:i]
	}
	if verb == "" {
		verb = "query"
	}
	if len(sql) > 2000 {
		cut := 2000
		for !utf8.RuneStart(sql[cut]) {
			cut--
		}
		sql = sql[:cut] + "…"
	}
	// The statement with its placeholders; its values stay out.
	s := newSpan(e, above, "", Client, strings.ToUpper(verb), []any{"db.system.name", driver, "db.query.text", sql})
	now := time.Now()
	s.start = now.Add(-took)
	s.Fail(err)
	s.end(now)
}
