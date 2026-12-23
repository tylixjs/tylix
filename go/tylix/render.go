package tylix

// Server rendering of a hosted frontend's pages through render workers
// (contract/frontend/render.md, rfcs/0003 step F3).
//
// A worker is `node renderWorker.js <app>/dist/server/entry-server.js`,
// started by the server and spoken to over stdin and stdout with the D1
// frames. A page's load() calls come back here and are answered
// in-process. Anything that goes wrong (no Node, a worker from another
// build, a crash, a timeout) is a failed outcome, and the page is sent
// client-rendered instead.
//
// The pool pings its workers every few seconds and replaces one that
// doesn't answer (a render stuck in a loop blocks the worker's event loop),
// and restarts one that exited. A worker is recycled after
// TYLIX_RENDER_MAX_RENDERS renders or above TYLIX_RENDER_MAX_RSS: a new one
// takes its place at once, and the old one ends when its last render is
// done.

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"go.tylix.dev/ordered"
	"go.tylix.dev/trace"
)

// RenderProtocolVersion is the render worker protocol this server speaks.
const RenderProtocolVersion = 1

// RenderWorkerPath is where @tylix/cli keeps the render worker, under
// node_modules.
const RenderWorkerPath = "@tylix/cli/src/frontend/renderWorker.js"

// PageRenderWorkerPath is the worker for native .tyx pages
// (contract/pages/render.md), under node_modules.
const PageRenderWorkerPath = "@tylix/cli/src/server/pageRenderWorker.js"

const assetsPath = "/_tylix/assets/"

const (
	maxRenderLoads = 32
	maxRenderFrame = 256 << 20
	renderRetry    = 5 * time.Second
)

// renderBuckets are the render-duration histogram's buckets, in seconds
// (Node's defaults).
var renderBuckets = [...]float64{0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10}

var (
	notAPILoad   = []byte(`{"error":"Server rendering can only load /api/ URLs."}`)
	tooManyLoads = []byte(`{"error":"Too many loads in one server render."}`)
)

// renderOptions is how to start the workers (render.md, "Running workers").
type renderOptions struct {
	node   string
	script string
	dir    string
	entry  string
	build  string // the manifest's serverBuild; "" checks nothing
	// The worker under node_modules, the variable that overrides it, and
	// what a mismatched build means (for the log).
	workerPath string
	scriptEnv  string
	buildLabel string
	workers    int
	timeout    time.Duration
	env        []string

	maxRenders  int64         // TYLIX_RENDER_MAX_RENDERS (default 10 000; 0 never)
	maxRSS      int64         // TYLIX_RENDER_MAX_RSS in bytes (default 0, never)
	pingEvery   time.Duration // how often each worker is pinged (10 s)
	pingTimeout time.Duration // a worker that doesn't answer this fast is replaced (5 s)

	permissions renderPermissions
}

// parseSize reads TYLIX_RENDER_MAX_RSS: bytes, or a number with K, M or G
// (powers of 1024, an optional trailing B).
func parseSize(value string) (int64, bool) {
	v := strings.ToUpper(strings.TrimSpace(value))
	if rest, ok := strings.CutSuffix(v, "B"); ok && rest != "" && strings.ContainsAny(rest[len(rest)-1:], "KMG") {
		v = rest
	}
	unit := int64(1)
	if v != "" {
		switch v[len(v)-1] {
		case 'K':
			unit, v = 1<<10, v[:len(v)-1]
		case 'M':
			unit, v = 1<<20, v[:len(v)-1]
		case 'G':
			unit, v = 1<<30, v[:len(v)-1]
		}
	}
	n, err := strconv.ParseInt(strings.TrimSpace(v), 10, 64)
	if err != nil || n < 0 || n > (1<<62)/unit {
		return 0, false
	}
	return n * unit, true
}

func newRenderOptions(dir, build string, get func(string) string) renderOptions {
	workers := runtime.NumCPU() / 2
	if n, err := strconv.Atoi(strings.TrimSpace(get("TYLIX_RENDER_WORKERS"))); err == nil && n > 0 {
		workers = n
	}
	if workers < 1 {
		workers = 1
	}
	timeout := 2000
	if n, err := strconv.Atoi(strings.TrimSpace(get("TYLIX_RENDER_TIMEOUT_MS"))); err == nil && n > 0 {
		timeout = n
	}
	node := get("TYLIX_NODE")
	if node == "" {
		node = "node"
	}
	// No secrets: what Node needs to run, public build settings, NODE_ENV.
	var env []string
	for _, kv := range os.Environ() {
		k, _, _ := strings.Cut(kv, "=")
		switch {
		case k == "PATH", k == "HOME", k == "TZ", k == "LANG", k == "SYSTEMROOT", k == "TEMP", k == "TMP", k == "TMPDIR",
			strings.HasPrefix(k, "LC_"), strings.HasPrefix(k, "PUBLIC_"), strings.HasPrefix(k, "VITE_"):
			env = append(env, kv)
		}
	}
	mode := get("NODE_ENV")
	if mode == "" {
		mode = "production"
	}
	env = append(env, "NODE_ENV="+mode)
	maxRenders := int64(10000)
	if n, err := strconv.ParseInt(strings.TrimSpace(get("TYLIX_RENDER_MAX_RENDERS")), 10, 64); err == nil && n >= 0 {
		maxRenders = n
	}
	maxRSS, _ := parseSize(get("TYLIX_RENDER_MAX_RSS"))
	return renderOptions{
		node: node, script: get("TYLIX_SSR_WORKER"), dir: dir,
		entry:      filepath.Join(dir, "dist", "server", "entry-server.js"),
		workerPath: RenderWorkerPath, scriptEnv: "TYLIX_SSR_WORKER",
		buildLabel: "a different dist/server than this server's build: run `tylix build` again and deploy both",
		build:      build, workers: workers, timeout: time.Duration(timeout) * time.Millisecond, env: env,
		maxRenders: maxRenders, maxRSS: maxRSS, pingEvery: 10 * time.Second, pingTimeout: 5 * time.Second,
		permissions: newRenderPermissions(get),
	}
}

// newPageRenderOptions is the settings for an app's native .tyx pages: the
// page render worker (TYLIX_PAGE_SSR_WORKER, else found under
// node_modules), which must run the compiler the bundle was built with.
func newPageRenderOptions(dir, compiler string, get func(string) string) renderOptions {
	o := newRenderOptions(dir, compiler, get)
	o.script = get("TYLIX_PAGE_SSR_WORKER")
	o.entry = filepath.Join(dir, ".tylix", "pages")
	o.workerPath, o.scriptEnv = PageRenderWorkerPath, "TYLIX_PAGE_SSR_WORKER"
	o.buildLabel = "another @tylix/compiler than the one that built .tylix/pages: install the same version, or run `tylix build` again"
	return o
}

func (o *renderOptions) findScript() (string, error) {
	if o.script != "" {
		return o.script, nil
	}
	start, err := filepath.Abs(o.dir)
	if err != nil {
		start = o.dir
	}
	for d := start; ; d = filepath.Dir(d) {
		candidate := filepath.Join(d, "node_modules", filepath.FromSlash(o.workerPath))
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate, nil
		}
		if filepath.Dir(d) == d {
			break
		}
	}
	return "", fmt.Errorf("server rendering needs @tylix/cli's render worker (node_modules/%s), not found from %s: run npm install in the app, or set %s", o.workerPath, start, o.scriptEnv)
}

// renderOutcome is what a render gave: a redirect, the page's markup, or a
// failure (send the client-rendered page; log err unless quiet).
type renderOutcome struct {
	redirect string
	page     bool
	status   int
	html     string
	head     string
	data     string // JSON already escaped for a script
	err      string
	quiet    bool
	// A page's `load ... required` answered with an error before any of
	// the page was sent: answer as Abort(abort, abortMessage) would.
	abort        int
	abortMessage string
}

// workerMessage is a header from the worker.
type workerMessage struct {
	Ready   *bool   `json:"ready"`
	Version int     `json:"version"`
	Build   string  `json:"build"`
	Ping    bool    `json:"ping"` // in the hello: the worker answers pings
	Error   string  `json:"error"`
	ID      uint64  `json:"id"`
	Pong    *uint64 `json:"pong"`
	RSS     int64   `json:"rss"`
	Load    *struct {
		Seq json.RawMessage `json:"seq"`
		URL string          `json:"url"`
	} `json:"load"`
	Done *struct {
		Redirect *string `json:"redirect"`
		Status   int     `json:"status"`
		HTML     string  `json:"html"`
		Head     string  `json:"head"`
		Data     string  `json:"data"`
	} `json:"done"`
	Failed *struct {
		Error   string `json:"error"`
		Quiet   bool   `json:"quiet"`
		Status  int    `json:"status"`
		Message string `json:"message"`
	} `json:"failed"`
	// The start of a streamed page (contract/pages/render.md), whose bytes
	// are the frame's body: the only message whose body is kept.
	Part *struct {
		Resume int64 `json:"resume"`
	} `json:"part"`
	Body []byte `json:"-"`
}

type renderWorker struct {
	stdin     io.WriteCloser
	wmu       sync.Mutex
	closeOnce sync.Once
	cmd       *exec.Cmd

	pmu     sync.Mutex
	pending map[uint64]chan *workerMessage
	// The ping waiting for its pong: its number and where the RSS goes.
	pongSeq uint64
	pongCh  chan int64

	open    atomic.Int64
	renders atomic.Int64 // renders sent to it, for maxRenders
	rss     atomic.Int64 // its memory at the last pong, for maxRSS
	pingSeq atomic.Uint64
	retired atomic.Bool // replaced: it ends when its last render is done

	settled      chan struct{} // closed once ready or dead
	smu          sync.Mutex
	ready        bool
	wasReady     bool // got as far as ready (one that dies later restarts at once)
	answersPings bool
	dead         string
	killReason   string
}

func startRenderWorker(o *renderOptions) (*renderWorker, error) {
	script, err := o.findScript()
	if err != nil {
		return nil, err
	}
	// Their real paths: under Node's permissions a link on the way to them
	// (a `current` release) can't be followed.
	script, entry := realPath(script), realPath(o.entry)
	// The .tyx page worker is sent its pages and reads none.
	reads := entry
	if o.workerPath == PageRenderWorkerPath {
		reads = ""
	}
	args := append(o.permissions.args(o.node, o.dir, script, reads), script, entry)
	cmd := exec.Command(o.node, args...)
	cmd.Dir = o.dir
	cmd.Env = o.env
	cmd.Stderr = os.Stderr
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("server rendering needs Node (%q can't be started: %v): install Node 22 or newer, or set TYLIX_NODE", o.node, err)
	}
	w := &renderWorker{stdin: stdin, cmd: cmd, pending: map[uint64]chan *workerMessage{}, settled: make(chan struct{})}
	go func() {
		reason := w.read(bufio.NewReaderSize(stdout, 64<<10), o.build, o.buildLabel)
		w.smu.Lock()
		if w.killReason != "" {
			reason = w.killReason
		}
		w.smu.Unlock()
		_ = cmd.Process.Kill()
		if err := cmd.Wait(); err != nil {
			reason += " (" + err.Error() + ")"
		} else if cmd.ProcessState != nil {
			reason += " (" + cmd.ProcessState.String() + ")"
		}
		w.settle(false, reason)
		w.pmu.Lock()
		for id, ch := range w.pending {
			close(ch)
			delete(w.pending, id)
		}
		if w.pongCh != nil {
			close(w.pongCh)
			w.pongCh = nil
		}
		w.pmu.Unlock()
	}()
	return w, nil
}

// kill ends a worker that stopped answering: its renders fail, and the
// pool starts another.
func (w *renderWorker) kill(reason string) {
	w.smu.Lock()
	if w.killReason == "" {
		w.killReason = reason
	}
	w.smu.Unlock()
	_ = w.cmd.Process.Kill()
}

func (w *renderWorker) closeStdin() {
	w.closeOnce.Do(func() { _ = w.stdin.Close() })
}

// retire lets the worker go: closing its stdin ends it once its open
// renders are done. Called with the pool's lock held, after the worker
// left its slot, so no new render picks it.
func (w *renderWorker) retire() {
	w.retired.Store(true)
	if w.open.Load() == 0 {
		w.closeStdin()
	}
}

// release ends a render's hold on the worker.
func (w *renderWorker) release() {
	if w.open.Add(-1) == 0 && w.retired.Load() {
		w.closeStdin()
	}
}

// ping asks the worker for its memory. ok is false when it doesn't answer
// in time; answered is false for a worker that doesn't answer pings.
func (w *renderWorker) ping(timeout time.Duration) (rss int64, answered bool, err error) {
	w.smu.Lock()
	pings := w.answersPings
	w.smu.Unlock()
	if !pings {
		return 0, false, nil
	}
	seq := w.pingSeq.Add(1)
	ch := make(chan int64, 1)
	w.pmu.Lock()
	w.pongSeq, w.pongCh = seq, ch
	w.pmu.Unlock()
	sent := make(chan error, 1)
	go func() { sent <- w.send(ordered.New("ping", seq), nil) }()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case err := <-sent:
		if err != nil {
			return 0, false, err
		}
	case <-timer.C:
		return 0, false, errors.New("the render worker can't be written to")
	}
	select {
	case rss, ok := <-ch:
		if !ok {
			return 0, false, errors.New("the render worker exited")
		}
		return rss, true, nil
	case <-timer.C:
		return 0, false, fmt.Errorf("the render worker stopped answering (no reply to a ping in %d ms)", timeout.Milliseconds())
	}
}

func (w *renderWorker) settle(ready bool, dead string) {
	w.smu.Lock()
	defer w.smu.Unlock()
	if w.dead != "" {
		return
	}
	if ready {
		w.ready = true
		w.wasReady = true
	} else {
		w.ready = false
		w.dead = dead
	}
	select {
	case <-w.settled:
	default:
		close(w.settled)
	}
}

func (w *renderWorker) state() (ready bool, dead string) {
	w.smu.Lock()
	defer w.smu.Unlock()
	return w.ready, w.dead
}

// read checks the hello, then routes each message to its render. It
// returns why it stopped.
func (w *renderWorker) read(r *bufio.Reader, build, buildLabel string) string {
	hello, err := readWorkerFrame(r)
	if err != nil {
		if errors.Is(err, io.EOF) {
			return "the render worker exited before it was ready"
		}
		return err.Error()
	}
	switch {
	case hello.Ready == nil || !*hello.Ready:
		reason := hello.Error
		if reason == "" {
			reason = "no reason given"
		}
		return "the render worker couldn't load the server entry: " + reason
	case hello.Version != RenderProtocolVersion:
		return fmt.Sprintf("the render worker speaks protocol %d, this server %d: update @tylix/cli and the app's tylix module together", hello.Version, RenderProtocolVersion)
	case build != "" && hello.Build != build:
		return "the render worker loaded " + buildLabel
	}
	w.smu.Lock()
	w.answersPings = hello.Ping
	w.smu.Unlock()
	w.settle(true, "")
	for {
		m, err := readWorkerFrame(r)
		if err != nil {
			if errors.Is(err, io.EOF) {
				return "the render worker exited"
			}
			return err.Error()
		}
		if m.Pong != nil {
			w.pmu.Lock()
			if w.pongCh != nil && w.pongSeq == *m.Pong {
				w.pongCh <- m.RSS
				w.pongCh = nil
			}
			w.pmu.Unlock()
			continue
		}
		w.pmu.Lock()
		ch := w.pending[m.ID]
		w.pmu.Unlock()
		if ch != nil {
			ch <- m
		}
	}
}

func readWorkerFrame(r *bufio.Reader) (*workerMessage, error) {
	var n [4]byte
	if _, err := io.ReadFull(r, n[:]); err != nil {
		if errors.Is(err, io.ErrUnexpectedEOF) {
			return nil, io.EOF
		}
		return nil, err
	}
	headerLen := binary.BigEndian.Uint32(n[:])
	if headerLen > maxRenderFrame {
		return nil, errors.New("the render worker sent a malformed frame")
	}
	header := make([]byte, headerLen)
	if _, err := io.ReadFull(r, header); err != nil {
		return nil, fmt.Errorf("reading from the render worker: %w", err)
	}
	if _, err := io.ReadFull(r, n[:]); err != nil {
		return nil, fmt.Errorf("reading from the render worker: %w", err)
	}
	bodyLen := binary.BigEndian.Uint32(n[:])
	if bodyLen > maxRenderFrame {
		return nil, errors.New("the render worker sent a malformed frame")
	}
	var m workerMessage
	if err := json.Unmarshal(header, &m); err != nil {
		return nil, errors.New("the render worker sent a header that is not JSON")
	}
	if m.Part != nil {
		m.Body = make([]byte, bodyLen)
		if _, err := io.ReadFull(r, m.Body); err != nil {
			return nil, fmt.Errorf("reading from the render worker: %w", err)
		}
	} else if _, err := io.CopyN(io.Discard, r, int64(bodyLen)); err != nil {
		return nil, fmt.Errorf("reading from the render worker: %w", err)
	}
	return &m, nil
}

func (w *renderWorker) send(header any, body []byte) error {
	data, err := ordered.Marshal(header)
	if err != nil {
		return err
	}
	out := make([]byte, 0, 8+len(data)+len(body))
	out = binary.BigEndian.AppendUint32(out, uint32(len(data)))
	out = append(out, data...)
	out = binary.BigEndian.AppendUint32(out, uint32(len(body)))
	out = append(out, body...)
	w.wmu.Lock()
	defer w.wmu.Unlock()
	if _, err := w.stdin.Write(out); err != nil {
		return fmt.Errorf("the render worker can't be written to: %w", err)
	}
	return nil
}

type renderSlot struct {
	worker     *renderWorker
	retryAfter time.Time
	lastErr    string
}

// renderStats is what the pool has done, for /metrics.
type renderStats struct {
	ok, fallback, redirect atomic.Int64
	buckets                [len(renderBuckets)]atomic.Int64 // per bucket, not cumulative
	count, sumMicros       atomic.Int64
	recycledRenders        atomic.Int64
	recycledRSS            atomic.Int64
	unresponsive           atomic.Int64
}

// renderPool is the server's render workers.
type renderPool struct {
	opts    renderOptions
	log     *slog.Logger
	mu      sync.Mutex
	slots   []*renderSlot
	nextID  atomic.Uint64
	stats   renderStats
	monitor sync.Once
	stop    chan struct{}
	closed  bool
}

func newRenderPool(opts renderOptions, log *slog.Logger) *renderPool {
	p := &renderPool{opts: opts, log: log, stop: make(chan struct{})}
	for range opts.workers {
		p.slots = append(p.slots, &renderSlot{})
	}
	return p
}

// warm starts every worker that isn't running, and the health checks.
func (p *renderPool) warm() {
	p.mu.Lock()
	for _, s := range p.slots {
		p.ensure(s)
	}
	p.mu.Unlock()
	p.startMonitor()
}

// startMonitor pings every worker every pingEvery until the pool closes.
func (p *renderPool) startMonitor() {
	p.monitor.Do(func() {
		go func() {
			tick := time.NewTicker(p.opts.pingEvery)
			defer tick.Stop()
			for {
				select {
				case <-p.stop:
					return
				case <-tick.C:
					p.check()
				}
			}
		}()
	})
}

// check is one round of health checks: it restarts dead workers, pings
// the ready ones (recording their memory), kills the ones that don't
// answer and recycles the ones past their limits.
func (p *renderPool) check() {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	var workers []*renderWorker
	for _, s := range p.slots {
		p.ensure(s)
		if s.worker != nil {
			if ready, _ := s.worker.state(); ready {
				workers = append(workers, s.worker)
			}
		}
	}
	p.mu.Unlock()
	var wg sync.WaitGroup
	for _, w := range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			rss, answered, err := w.ping(p.opts.pingTimeout)
			switch {
			case err != nil:
				if _, dead := w.state(); dead == "" {
					p.stats.unresponsive.Add(1)
					w.kill(err.Error())
				}
			case answered:
				w.rss.Store(rss)
			}
		}()
	}
	wg.Wait()
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return
	}
	for _, s := range p.slots {
		p.ensure(s)
	}
}

// readiness is for /ready: the workers ready now, or why none is.
func (p *renderPool) readiness() (int, string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	ready, lastErr := 0, ""
	for _, s := range p.slots {
		if s.worker != nil {
			if ok, _ := s.worker.state(); ok {
				ready++
			}
		}
		if lastErr == "" {
			lastErr = s.lastErr
		}
	}
	switch {
	case ready > 0:
		return ready, ""
	case lastErr != "":
		return 0, "no render worker is up (" + lastErr + "); pages are sent client-rendered"
	}
	return 0, "no render worker is up yet; pages are sent client-rendered"
}

// wornOut says why a running worker should be replaced now, if it should.
func (p *renderPool) wornOut(w *renderWorker) string {
	if renders := w.renders.Load(); p.opts.maxRenders > 0 && renders >= p.opts.maxRenders {
		p.stats.recycledRenders.Add(1)
		return fmt.Sprintf("after %d renders (TYLIX_RENDER_MAX_RENDERS)", renders)
	}
	if rss := w.rss.Load(); p.opts.maxRSS > 0 && rss > p.opts.maxRSS {
		p.stats.recycledRSS.Add(1)
		return fmt.Sprintf("at %d MB of memory (TYLIX_RENDER_MAX_RSS)", rss>>20)
	}
	return ""
}

// ensure starts the slot's worker when it has none (or a dead one), unless
// a start failed less than renderRetry ago, and replaces one past its
// limits (the old one ends when its renders are done). Each new failure is
// logged once. Called with p.mu held.
func (p *renderPool) ensure(s *renderSlot) {
	if p.closed {
		return
	}
	if s.worker != nil {
		_, dead := s.worker.state()
		if dead == "" {
			why := p.wornOut(s.worker)
			if why == "" {
				return
			}
			p.log.Info("Server rendering: recycling a render worker " + why + ".")
			s.worker.retire()
			s.worker = nil
			s.retryAfter = time.Time{}
		} else {
			if dead != s.lastErr {
				p.log.Error("Server rendering: " + dead + ". Pages are sent client-rendered until a worker starts.")
				s.lastErr = dead
			}
			// One that was serving is replaced now; one that never got
			// ready waits, so a broken build can't spin.
			s.worker.smu.Lock()
			wasReady := s.worker.wasReady
			s.worker.smu.Unlock()
			s.worker = nil
			s.retryAfter = time.Time{}
			if !wasReady {
				s.retryAfter = time.Now().Add(renderRetry)
			}
		}
	}
	if time.Now().Before(s.retryAfter) {
		return
	}
	w, err := startRenderWorker(&p.opts)
	if err != nil {
		if err.Error() != s.lastErr {
			p.log.Error("Server rendering: " + err.Error() + ". Pages are sent client-rendered.")
			s.lastErr = err.Error()
		}
		s.retryAfter = time.Now().Add(renderRetry)
		return
	}
	s.worker = w
	s.retryAfter = time.Time{}
}

// pick is the worker with the fewest open renders, a ready one first. The
// render is counted on it before the lock is let go (release ends it).
func (p *renderPool) pick() (*renderWorker, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	var best *renderWorker
	bestReady, bestOpen := false, int64(0)
	lastErr := ""
	for _, s := range p.slots {
		p.ensure(s)
		if s.worker == nil {
			lastErr = s.lastErr
			continue
		}
		ready, _ := s.worker.state()
		open := s.worker.open.Load()
		if best == nil || ready && !bestReady || ready == bestReady && open < bestOpen {
			best, bestReady, bestOpen = s.worker, ready, open
		}
	}
	if best == nil {
		if lastErr == "" {
			lastErr = "no render worker is running"
		}
		return nil, errors.New(lastErr)
	}
	best.open.Add(1)
	best.renders.Add(1)
	return best, nil
}

// close ends every worker (closing stdin ends the process) and the health
// checks.
func (p *renderPool) close() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.closed {
		p.closed = true
		close(p.stop)
	}
	for _, s := range p.slots {
		if s.worker != nil {
			s.worker.closeStdin()
			s.worker = nil
		}
	}
}

func (p *renderPool) record(out renderOutcome, took time.Duration) {
	switch {
	case out.page:
		p.stats.ok.Add(1)
	case out.redirect != "":
		p.stats.redirect.Add(1)
	default:
		p.stats.fallback.Add(1)
	}
	seconds := took.Seconds()
	for i, le := range renderBuckets {
		if seconds <= le {
			p.stats.buckets[i].Add(1)
			break
		}
	}
	p.stats.count.Add(1)
	p.stats.sumMicros.Add(took.Microseconds())
}

// metrics is the pool's metrics in the Prometheus text format: renders by
// result, render duration, ready workers and replaced workers by reason.
func (p *renderPool) metrics() string {
	var b strings.Builder
	st := &p.stats
	b.WriteString("# HELP tylix_ssr_renders_total Server renders of hosted frontend pages, by result\n")
	b.WriteString("# TYPE tylix_ssr_renders_total counter\n")
	fmt.Fprintf(&b, "tylix_ssr_renders_total{result=\"ok\"} %d\n", st.ok.Load())
	fmt.Fprintf(&b, "tylix_ssr_renders_total{result=\"fallback\"} %d\n", st.fallback.Load())
	fmt.Fprintf(&b, "tylix_ssr_renders_total{result=\"redirect\"} %d\n", st.redirect.Load())
	b.WriteString("# HELP tylix_ssr_render_duration_seconds Server render time, from the request to the worker's result\n")
	b.WriteString("# TYPE tylix_ssr_render_duration_seconds histogram\n")
	cumulative := int64(0)
	for i, le := range renderBuckets {
		cumulative += st.buckets[i].Load()
		fmt.Fprintf(&b, "tylix_ssr_render_duration_seconds_bucket{le=\"%s\"} %d\n", strconv.FormatFloat(le, 'f', -1, 64), cumulative)
	}
	count := st.count.Load()
	fmt.Fprintf(&b, "tylix_ssr_render_duration_seconds_bucket{le=\"+Inf\"} %d\n", count)
	fmt.Fprintf(&b, "tylix_ssr_render_duration_seconds_sum %s\n", strconv.FormatFloat(float64(st.sumMicros.Load())/1e6, 'f', -1, 64))
	fmt.Fprintf(&b, "tylix_ssr_render_duration_seconds_count %d\n", count)
	ready, _ := p.readiness()
	b.WriteString("# HELP tylix_ssr_workers_ready Render workers ready to render\n")
	b.WriteString("# TYPE tylix_ssr_workers_ready gauge\n")
	fmt.Fprintf(&b, "tylix_ssr_workers_ready %d\n", ready)
	b.WriteString("# HELP tylix_ssr_workers_replaced_total Render workers replaced while running, by reason\n")
	b.WriteString("# TYPE tylix_ssr_workers_replaced_total counter\n")
	fmt.Fprintf(&b, "tylix_ssr_workers_replaced_total{reason=\"max_renders\"} %d\n", st.recycledRenders.Load())
	fmt.Fprintf(&b, "tylix_ssr_workers_replaced_total{reason=\"max_rss\"} %d\n", st.recycledRSS.Load())
	fmt.Fprintf(&b, "tylix_ssr_workers_replaced_total{reason=\"unresponsive\"} %d\n", st.unresponsive.Load())
	return b.String()
}

type loadAnswer struct {
	seq    json.RawMessage
	status int
	body   []byte
}

// pageLoad answers a page's API call while it renders: a status and a body.
type pageLoad func(ctx context.Context, url string) (int, []byte)

// renderSpan is a render as a span of the request's trace, with its loads
// below it. The loads don't end with the render's timeout.
func renderSpan(ctx context.Context, url string, load pageLoad) (context.Context, func(string) (int, []byte), func(renderOutcome)) {
	path, _, _ := strings.Cut(url, "?")
	ctx, span := trace.Start(ctx, "render", "url.path", path)
	return ctx, func(url string) (int, []byte) { return load(ctx, url) }, func(out renderOutcome) {
		if out.err != "" && !out.quiet {
			span.Fail(errors.New(out.err))
		}
		span.End()
	}
}

// render renders url for session (the page's __TYLIX_SESSION__, or nil),
// or the error document for errObj. load answers the page's API calls.
func (p *renderPool) render(ctx context.Context, url string, session, errObj *ordered.Object, pageLoad pageLoad) (out renderOutcome) {
	p.startMonitor()
	started := time.Now()
	ctx, load, end := renderSpan(ctx, url, pageLoad)
	defer func() { end(out); p.record(out, time.Since(started)) }()
	ctx, cancel := context.WithTimeout(ctx, p.opts.timeout)
	defer cancel()
	var sessionValue, errValue any
	if session != nil {
		sessionValue = session
	}
	if errObj != nil {
		errValue = errObj
	}
	request := ordered.New("url", url, "session", sessionValue, "error", errValue)
	out, err := p.exchange(ctx, request, nil, false, load, nil)
	if err != nil {
		if ctx.Err() != nil {
			return renderOutcome{err: fmt.Sprintf("the render took longer than %d ms (TYLIX_RENDER_TIMEOUT_MS)", p.opts.timeout.Milliseconds())}
		}
		return renderOutcome{err: err.Error()}
	}
	return out
}

// renderPage renders a native .tyx page from its finished document
// (contract/pages/render.md). load answers the page's API calls and the
// worker's requests for the shared script files (/_tylix/assets/...). The
// outcome's html is the whole document, or with onPart, what follows the
// parts given there: the worker sends the head before it renders, then the
// page, then each {{#await}} block as it settles (resume is the byte offset
// in document where it goes on after that part). Only a worker that sent no
// part (an older one) gives the whole document. onPart is called on the
// render's goroutine, before renderPage returns.
func (p *renderPool) renderPage(ctx context.Context, url, origin, userAgent, language, locale string, document []byte, pageLoad pageLoad, onPart func(head []byte, resume int)) (out renderOutcome) {
	p.startMonitor()
	started := time.Now()
	ctx, load, end := renderSpan(ctx, url, pageLoad)
	defer func() { end(out); p.record(out, time.Since(started)) }()
	ctx, cancel := context.WithTimeout(ctx, p.opts.timeout)
	defer cancel()
	request := ordered.New("url", url, "origin", origin, "userAgent", userAgent, "language", language, "locale", locale, "stream", onPart != nil)
	out, err := p.exchange(ctx, request, document, true, load, onPart)
	if err != nil {
		if ctx.Err() != nil {
			return renderOutcome{err: fmt.Sprintf("the render took longer than %d ms (TYLIX_RENDER_TIMEOUT_MS)", p.opts.timeout.Milliseconds())}
		}
		return renderOutcome{err: err.Error()}
	}
	return out
}

// exchange sends request (the render part) with body, answers its loads
// (and, with assets, its requests for /_tylix/assets/ files) and returns
// the result. onPart gets the start of a streamed page.
func (p *renderPool) exchange(ctx context.Context, request *ordered.Object, body []byte, assets bool, load func(string) (int, []byte), onPart func([]byte, int)) (renderOutcome, error) {
	w, err := p.pick()
	if err != nil {
		return renderOutcome{}, err
	}
	defer w.release()
	select {
	case <-w.settled:
	case <-ctx.Done():
		return renderOutcome{}, ctx.Err()
	}
	if _, dead := w.state(); dead != "" {
		return renderOutcome{}, errors.New(dead)
	}

	id := p.nextID.Add(1)
	ch := make(chan *workerMessage, maxRenderLoads+16)
	w.pmu.Lock()
	w.pending[id] = ch
	w.pmu.Unlock()
	finished := false
	defer func() {
		w.pmu.Lock()
		delete(w.pending, id)
		w.pmu.Unlock()
		if _, dead := w.state(); !finished && dead == "" {
			go func() { _ = w.send(ordered.New("id", id, "cancel", true), nil) }()
		}
	}()

	if err := w.send(ordered.New("id", id, "render", request), body); err != nil {
		return renderOutcome{}, err
	}
	answers := make(chan loadAnswer, maxRenderLoads+16)
	loads := 0
	for {
		select {
		case <-ctx.Done():
			return renderOutcome{}, ctx.Err()
		case a := <-answers:
			header := ordered.New("id", id, "loaded", ordered.New("seq", a.seq, "status", a.status))
			if err := w.send(header, a.body); err != nil {
				return renderOutcome{}, err
			}
		case m, ok := <-ch:
			if !ok {
				_, dead := w.state()
				if dead == "" {
					dead = "the render worker exited"
				}
				return renderOutcome{}, errors.New(dead)
			}
			switch {
			case m.Part != nil:
				// Only when they were asked for.
				if onPart != nil {
					resume := int(min(max(m.Part.Resume, 0), int64(len(body))))
					onPart(m.Body, resume)
				}
			case m.Load != nil:
				seq, target := m.Load.Seq, m.Load.URL
				asset := assets && strings.HasPrefix(target, assetsPath)
				if !asset {
					loads++
				}
				switch {
				case asset:
					go func() {
						status, body := load(target)
						select {
						case answers <- loadAnswer{seq, status, body}:
						case <-ctx.Done():
						}
					}()
				case loads > maxRenderLoads:
					answers <- loadAnswer{seq, 429, tooManyLoads}
				case !strings.HasPrefix(target, "/api/"):
					answers <- loadAnswer{seq, 400, notAPILoad}
				default:
					go func() {
						status, body := load(target)
						select {
						case answers <- loadAnswer{seq, status, body}:
						case <-ctx.Done():
						}
					}()
				}
			case m.Done != nil:
				finished = true
				if m.Done.Redirect != nil {
					return renderOutcome{redirect: *m.Done.Redirect}, nil
				}
				status := m.Done.Status
				if status == 0 {
					status = 200
				}
				data := m.Done.Data
				if data == "" {
					data = "{}"
				}
				return renderOutcome{page: true, status: status, html: m.Done.HTML, head: m.Done.Head, data: data}, nil
			case m.Failed != nil:
				finished = true
				return renderOutcome{err: m.Failed.Error, quiet: m.Failed.Quiet, abort: m.Failed.Status, abortMessage: m.Failed.Message}, nil
			}
		}
	}
}
