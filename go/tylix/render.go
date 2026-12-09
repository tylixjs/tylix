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

	"github.com/tylixjs/tylix/go/ordered"
)

// RenderProtocolVersion is the render worker protocol this server speaks.
const RenderProtocolVersion = 1

// RenderWorkerPath is where @tylix/cli keeps the render worker, under
// node_modules.
const RenderWorkerPath = "@tylix/cli/src/frontend/renderWorker.js"

const (
	maxRenderLoads = 32
	maxRenderFrame = 256 << 20
	renderRetry    = 5 * time.Second
)

var (
	notAPILoad   = []byte(`{"error":"Server rendering can only load /api/ URLs."}`)
	tooManyLoads = []byte(`{"error":"Too many loads in one server render."}`)
)

// renderOptions is how to start the workers (render.md, "Running workers").
type renderOptions struct {
	node    string
	script  string
	dir     string
	entry   string
	build   string // the manifest's serverBuild; "" checks nothing
	workers int
	timeout time.Duration
	env     []string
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
	return renderOptions{
		node: node, script: get("TYLIX_SSR_WORKER"), dir: dir,
		entry: filepath.Join(dir, "dist", "server", "entry-server.js"),
		build: build, workers: workers, timeout: time.Duration(timeout) * time.Millisecond, env: env,
	}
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
		candidate := filepath.Join(d, "node_modules", filepath.FromSlash(RenderWorkerPath))
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate, nil
		}
		if filepath.Dir(d) == d {
			break
		}
	}
	return "", fmt.Errorf("server rendering needs @tylix/cli's render worker (node_modules/%s), not found from %s: run npm install in the app, or set TYLIX_SSR_WORKER", RenderWorkerPath, start)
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
}

// workerMessage is a header from the worker.
type workerMessage struct {
	Ready   *bool  `json:"ready"`
	Version int    `json:"version"`
	Build   string `json:"build"`
	Error   string `json:"error"`
	ID      uint64 `json:"id"`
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
		Error string `json:"error"`
		Quiet bool   `json:"quiet"`
	} `json:"failed"`
}

type renderWorker struct {
	stdin io.WriteCloser
	wmu   sync.Mutex

	pmu     sync.Mutex
	pending map[uint64]chan *workerMessage

	open atomic.Int64

	settled chan struct{} // closed once ready or dead
	smu     sync.Mutex
	ready   bool
	dead    string
}

func startRenderWorker(o *renderOptions) (*renderWorker, error) {
	script, err := o.findScript()
	if err != nil {
		return nil, err
	}
	cmd := exec.Command(o.node, script, o.entry)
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
	w := &renderWorker{stdin: stdin, pending: map[uint64]chan *workerMessage{}, settled: make(chan struct{})}
	go func() {
		reason := w.read(bufio.NewReaderSize(stdout, 64<<10), o.build)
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
		w.pmu.Unlock()
	}()
	return w, nil
}

func (w *renderWorker) settle(ready bool, dead string) {
	w.smu.Lock()
	defer w.smu.Unlock()
	if w.dead != "" {
		return
	}
	if ready {
		w.ready = true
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
func (w *renderWorker) read(r *bufio.Reader, build string) string {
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
		return "the render worker loaded a different dist/server than this server's build: run `tylix build` again and deploy both"
	}
	w.settle(true, "")
	for {
		m, err := readWorkerFrame(r)
		if err != nil {
			if errors.Is(err, io.EOF) {
				return "the render worker exited"
			}
			return err.Error()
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
	if _, err := io.CopyN(io.Discard, r, int64(bodyLen)); err != nil {
		return nil, fmt.Errorf("reading from the render worker: %w", err)
	}
	var m workerMessage
	if err := json.Unmarshal(header, &m); err != nil {
		return nil, errors.New("the render worker sent a header that is not JSON")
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

// renderPool is the server's render workers.
type renderPool struct {
	opts   renderOptions
	log    *slog.Logger
	mu     sync.Mutex
	slots  []*renderSlot
	nextID atomic.Uint64
}

func newRenderPool(opts renderOptions, log *slog.Logger) *renderPool {
	p := &renderPool{opts: opts, log: log}
	for range opts.workers {
		p.slots = append(p.slots, &renderSlot{})
	}
	return p
}

// warm starts every worker that isn't running.
func (p *renderPool) warm() {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, s := range p.slots {
		p.ensure(s)
	}
}

// ensure starts the slot's worker when it has none (or a dead one), unless
// a start failed less than renderRetry ago. Each new failure is logged
// once. Called with p.mu held.
func (p *renderPool) ensure(s *renderSlot) {
	if s.worker != nil {
		_, dead := s.worker.state()
		if dead == "" {
			return
		}
		if dead != s.lastErr {
			p.log.Error("Server rendering: " + dead + ". Pages are sent client-rendered until a worker starts.")
			s.lastErr = dead
		}
		s.worker = nil
		s.retryAfter = time.Now().Add(renderRetry)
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

// pick is the worker with the fewest open renders, a ready one first.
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
	return best, nil
}

// close ends every worker (closing stdin ends the process).
func (p *renderPool) close() {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, s := range p.slots {
		if s.worker != nil {
			_ = s.worker.stdin.Close()
			s.worker = nil
		}
	}
}

type loadAnswer struct {
	seq    json.RawMessage
	status int
	body   []byte
}

// render renders url for session (the page's __TYLIX_SESSION__, or nil),
// or the error document for errObj. load answers the page's API calls.
func (p *renderPool) render(ctx context.Context, url string, session, errObj *ordered.Object, load func(url string) (int, []byte)) renderOutcome {
	ctx, cancel := context.WithTimeout(ctx, p.opts.timeout)
	defer cancel()
	out, err := p.exchange(ctx, url, session, errObj, load)
	if err != nil {
		if ctx.Err() != nil {
			return renderOutcome{err: fmt.Sprintf("the render took longer than %d ms (TYLIX_RENDER_TIMEOUT_MS)", p.opts.timeout.Milliseconds())}
		}
		return renderOutcome{err: err.Error()}
	}
	return out
}

func (p *renderPool) exchange(ctx context.Context, url string, session, errObj *ordered.Object, load func(string) (int, []byte)) (renderOutcome, error) {
	w, err := p.pick()
	if err != nil {
		return renderOutcome{}, err
	}
	select {
	case <-w.settled:
	case <-ctx.Done():
		return renderOutcome{}, ctx.Err()
	}
	if _, dead := w.state(); dead != "" {
		return renderOutcome{}, errors.New(dead)
	}

	id := p.nextID.Add(1)
	ch := make(chan *workerMessage, maxRenderLoads+4)
	w.pmu.Lock()
	w.pending[id] = ch
	w.pmu.Unlock()
	w.open.Add(1)
	finished := false
	defer func() {
		w.pmu.Lock()
		delete(w.pending, id)
		w.pmu.Unlock()
		w.open.Add(-1)
		if _, dead := w.state(); !finished && dead == "" {
			go func() { _ = w.send(ordered.New("id", id, "cancel", true), nil) }()
		}
	}()

	var sessionValue, errValue any
	if session != nil {
		sessionValue = session
	}
	if errObj != nil {
		errValue = errObj
	}
	if err := w.send(ordered.New("id", id, "render", ordered.New("url", url, "session", sessionValue, "error", errValue)), nil); err != nil {
		return renderOutcome{}, err
	}
	answers := make(chan loadAnswer, maxRenderLoads+1)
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
			case m.Load != nil:
				loads++
				seq, target := m.Load.Seq, m.Load.URL
				switch {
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
				return renderOutcome{err: m.Failed.Error, quiet: m.Failed.Quiet}, nil
			}
		}
	}
}
