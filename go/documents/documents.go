// Package documents renders PDFs and Excel workbooks for a Go app with the
// same renderer as Node (@tylix/pdf, @tylix/excel), so a document comes
// out byte for byte the same whichever backend asks
// (docs/roadmap/BACKENDS.md §3, D1; contract/documents).
//
// A document is described as data: the definition renderPdf takes, or the
// workbook description renderXlsx takes (maps, slices, structs with JSON
// tags, or an *ordered.Object). The Renderer sends it to a Node worker
// (renderer/worker.mjs in @tylix/cli), which it starts the first time
// something is rendered and keeps for the next documents: no port, no
// service to deploy, nothing running in an app that never renders.
//
//	r := documents.New(documents.Options{Dir: "."})
//	defer r.Close()
//	pdf, err := r.PDF(ctx, map[string]any{"title": "Invoice", "content": []any{map[string]any{"h1": "Invoice"}}})
//
// Fonts and images go in the description as bytes (DataURL), not paths:
// the worker reads no files.
package documents

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Version is the request and reply format this package speaks.
const Version = 1

// WorkerPath is where @tylix/cli keeps the worker, under node_modules.
const WorkerPath = "@tylix/cli/renderer/worker.mjs"

const (
	maxHeader = 64 << 20
	maxBody   = 256 << 20
)

// Options configure a Renderer. The zero value works in an app folder with
// node_modules and Node on PATH.
type Options struct {
	// Dir is the app's folder: the worker is looked for in its
	// node_modules (and its parents'), and runs there. Default: ".".
	Dir string
	// Node is the node command. Default: $TYLIX_NODE, else "node".
	Node string
	// Worker is the path of worker.mjs. Default: $TYLIX_RENDERER, else
	// FindWorker(Dir).
	Worker string
	// Workers is how many documents render at once, one Node process each.
	// Default: 2.
	Workers int
	// Timeout bounds one document. Default: 60 s.
	Timeout time.Duration
	// IdleTimeout ends a worker unused this long. Default: 5 minutes.
	IdleTimeout time.Duration
	// Env is added to the worker's environment.
	Env []string
}

// Sheet is one sheet of a workbook read by ReadXLSX: rows of cell values
// (string, float64, bool or nil; dates as ISO 8601 strings).
type Sheet struct {
	Name string  `json:"name"`
	Rows [][]any `json:"rows"`
}

// RenderError is the renderer refusing a description (a missing sheet, a
// file path instead of bytes, an unknown node...). Sending it again gives
// the same error.
type RenderError struct{ Message string }

func (e *RenderError) Error() string { return "documents: " + e.Message }

// ErrClosed is returned after Close.
var ErrClosed = errors.New("documents: the renderer is closed")

// Renderer renders documents through a small pool of Node workers. It is
// safe for concurrent use.
type Renderer struct {
	opts  Options
	slots chan struct{}

	mu     sync.Mutex
	idle   []*worker
	closed bool
	setup  error // the first failure to find Node or the worker, kept
	found  bool
	node   string
	script string
}

// New is a Renderer; nothing starts until the first document.
func New(opts Options) *Renderer {
	if opts.Dir == "" {
		opts.Dir = "."
	}
	if opts.Workers <= 0 {
		opts.Workers = 2
	}
	if opts.Timeout <= 0 {
		opts.Timeout = 60 * time.Second
	}
	if opts.IdleTimeout <= 0 {
		opts.IdleTimeout = 5 * time.Minute
	}
	return &Renderer{opts: opts, slots: make(chan struct{}, opts.Workers)}
}

// PDF renders a PDF from a definition (renderPdf's).
func (r *Renderer) PDF(ctx context.Context, doc any) ([]byte, error) {
	return r.render(ctx, "pdf", doc)
}

// XLSX renders a workbook from a description (renderXlsx's: options plus
// "sheets": [{ "name", "columns", "rows" }]).
func (r *Renderer) XLSX(ctx context.Context, doc any) ([]byte, error) {
	return r.render(ctx, "xlsx", doc)
}

func (r *Renderer) render(ctx context.Context, kind string, doc any) ([]byte, error) {
	encoded, err := json.Marshal(doc)
	if err != nil {
		return nil, fmt.Errorf("documents: the %s description is not JSON: %w", kind, err)
	}
	reply, body, err := r.do(ctx, request{Render: kind, Doc: encoded}, nil)
	if err != nil {
		return nil, err
	}
	if !reply.OK {
		return nil, &RenderError{Message: reply.Error}
	}
	return body, nil
}

// ReadXLSX reads a workbook's sheets (sheet: one by name, or "" for all).
func (r *Renderer) ReadXLSX(ctx context.Context, data []byte, sheet string) ([]Sheet, error) {
	req := request{Read: "xlsx"}
	if sheet != "" {
		req.Sheet = sheet
	}
	reply, _, err := r.do(ctx, req, data)
	if err != nil {
		return nil, err
	}
	if !reply.OK {
		return nil, &RenderError{Message: reply.Error}
	}
	return reply.Sheets, nil
}

// Close ends every worker. Documents being rendered finish first.
func (r *Renderer) Close() error {
	r.mu.Lock()
	r.closed = true
	idle := r.idle
	r.idle = nil
	r.mu.Unlock()
	for _, w := range idle {
		w.stop()
	}
	// Workers in use stop when they are released.
	return nil
}

// FindWorker looks for node_modules/@tylix/cli/renderer/worker.mjs in dir
// and the folders above it.
func FindWorker(dir string) (string, error) {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	for d := abs; ; d = filepath.Dir(d) {
		candidate := filepath.Join(d, "node_modules", filepath.FromSlash(WorkerPath))
		if _, err := os.Stat(candidate); err == nil {
			return candidate, nil
		}
		if filepath.Dir(d) == d {
			break
		}
	}
	return "", fmt.Errorf("documents: rendering PDFs and workbooks needs @tylix/cli's worker (node_modules/%s), not found from %s: run npm install in the app, or set TYLIX_RENDERER to the worker's path", WorkerPath, abs)
}

// ---- the pool --------------------------------------------------------------

type request struct {
	ID     uint64          `json:"id"`
	Render string          `json:"render,omitempty"`
	Read   string          `json:"read,omitempty"`
	Sheet  string          `json:"sheet,omitempty"`
	Doc    json.RawMessage `json:"doc,omitempty"`
}

type reply struct {
	ID      *uint64 `json:"id"`
	Ready   bool    `json:"ready"`
	Version int     `json:"version"`
	OK      bool    `json:"ok"`
	Error   string  `json:"error"`
	Sheets  []Sheet `json:"sheets"`
}

func (r *Renderer) locate() (node, script string, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.found || r.setup != nil {
		return r.node, r.script, r.setup
	}
	node = r.opts.Node
	if node == "" {
		node = os.Getenv("TYLIX_NODE")
	}
	if node == "" {
		node = "node"
	}
	if path, err := exec.LookPath(node); err == nil {
		node = path
	} else {
		r.setup = fmt.Errorf("documents: rendering PDFs and workbooks needs Node (%q not found): install Node 22 or newer next to the app, or set TYLIX_NODE", node)
		return "", "", r.setup
	}
	script = r.opts.Worker
	if script == "" {
		script = os.Getenv("TYLIX_RENDERER")
	}
	if script == "" {
		if script, err = FindWorker(r.opts.Dir); err != nil {
			r.setup = err
			return "", "", err
		}
	} else if _, err := os.Stat(script); err != nil {
		r.setup = fmt.Errorf("documents: the worker %s: %w", script, err)
		return "", "", r.setup
	}
	r.node, r.script, r.found = node, script, true
	return node, script, nil
}

func (r *Renderer) do(ctx context.Context, req request, body []byte) (*reply, []byte, error) {
	ctx, cancel := context.WithTimeout(ctx, r.opts.Timeout)
	defer cancel()
	select {
	case r.slots <- struct{}{}:
	case <-ctx.Done():
		return nil, nil, fmt.Errorf("documents: waiting for a worker: %w", ctx.Err())
	}
	defer func() { <-r.slots }()

	for attempt := 0; ; attempt++ {
		w, reused, err := r.acquire(ctx)
		if err != nil {
			return nil, nil, err
		}
		rep, out, err := w.exchange(ctx, req, body)
		if err == nil {
			r.release(w)
			return rep, out, nil
		}
		w.stop()
		// A worker kept idle may have died meanwhile: one more try on a
		// fresh one. A fresh worker failing is the answer.
		if reused && attempt == 0 && ctx.Err() == nil {
			continue
		}
		return nil, nil, err
	}
}

func (r *Renderer) acquire(ctx context.Context) (*worker, bool, error) {
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return nil, false, ErrClosed
	}
	var stale []*worker
	var w *worker
	for len(r.idle) > 0 {
		last := r.idle[len(r.idle)-1]
		r.idle = r.idle[:len(r.idle)-1]
		if time.Since(last.used) > r.opts.IdleTimeout {
			stale = append(stale, last)
			continue
		}
		w = last
		break
	}
	r.mu.Unlock()
	for _, s := range stale {
		s.stop()
	}
	if w != nil {
		return w, true, nil
	}
	node, script, err := r.locate()
	if err != nil {
		return nil, false, err
	}
	w, err = startWorker(ctx, node, script, r.opts)
	if err != nil {
		return nil, false, err
	}
	return w, false, nil
}

func (r *Renderer) release(w *worker) {
	w.used = time.Now()
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		w.stop()
		return
	}
	r.idle = append(r.idle, w)
	r.mu.Unlock()
}

// ---- one worker ------------------------------------------------------------

type worker struct {
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	stdout io.Reader
	stderr *tail
	done   chan struct{}
	next   uint64
	used   time.Time
	once   sync.Once
}

func startWorker(ctx context.Context, node, script string, opts Options) (*worker, error) {
	cmd := exec.Command(node, script)
	cmd.Dir = opts.Dir
	cmd.Env = append(os.Environ(), opts.Env...)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	w := &worker{cmd: cmd, stdin: stdin, stdout: stdout, stderr: &tail{}, done: make(chan struct{}), used: time.Now()}
	cmd.Stderr = w.stderr
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("documents: starting %s %s: %w", node, script, err)
	}
	go func() {
		_ = cmd.Wait()
		close(w.done)
	}()
	ready, _, err := w.read(ctx)
	if err != nil {
		w.stop()
		return nil, err
	}
	if !ready.Ready || ready.Version != Version {
		w.stop()
		return nil, fmt.Errorf("documents: %s speaks version %d, this app version %d: update @tylix/cli or the Go module so they match", script, ready.Version, Version)
	}
	return w, nil
}

func (w *worker) exchange(ctx context.Context, req request, body []byte) (*reply, []byte, error) {
	w.next++
	req.ID = w.next
	header, err := json.Marshal(req)
	if err != nil {
		return nil, nil, err
	}
	if len(body) > maxBody {
		return nil, nil, fmt.Errorf("documents: %d bytes is more than the worker takes (%d)", len(body), maxBody)
	}
	message := make([]byte, 0, 8+len(header)+len(body))
	message = binary.BigEndian.AppendUint32(message, uint32(len(header)))
	message = append(message, header...)
	message = binary.BigEndian.AppendUint32(message, uint32(len(body)))
	message = append(message, body...)
	written := make(chan error, 1)
	go func() {
		_, err := w.stdin.Write(message)
		written <- err
	}()
	rep, out, err := w.read(ctx)
	if err != nil {
		return nil, nil, err
	}
	if err := <-written; err != nil {
		return nil, nil, w.failure("writing a request", err)
	}
	if rep.ID == nil || *rep.ID != req.ID {
		return nil, nil, fmt.Errorf("documents: the worker answered out of order")
	}
	return rep, out, nil
}

// read waits for the next message, or until ctx is done (the worker is
// then stopped: a reply can't be skipped).
func (w *worker) read(ctx context.Context) (*reply, []byte, error) {
	type result struct {
		rep  *reply
		body []byte
		err  error
	}
	got := make(chan result, 1)
	go func() {
		rep, body, err := w.readMessage()
		got <- result{rep, body, err}
	}()
	select {
	case res := <-got:
		return res.rep, res.body, res.err
	case <-ctx.Done():
		w.stop()
		return nil, nil, fmt.Errorf("documents: %w", ctx.Err())
	}
}

func (w *worker) readMessage() (*reply, []byte, error) {
	var size [4]byte
	if _, err := io.ReadFull(w.stdout, size[:]); err != nil {
		return nil, nil, w.failure("reading a reply", err)
	}
	n := binary.BigEndian.Uint32(size[:])
	if n > maxHeader {
		return nil, nil, fmt.Errorf("documents: a reply header of %d bytes", n)
	}
	header := make([]byte, n)
	if _, err := io.ReadFull(w.stdout, header); err != nil {
		return nil, nil, w.failure("reading a reply", err)
	}
	if _, err := io.ReadFull(w.stdout, size[:]); err != nil {
		return nil, nil, w.failure("reading a reply", err)
	}
	n = binary.BigEndian.Uint32(size[:])
	if n > maxBody {
		return nil, nil, fmt.Errorf("documents: a reply body of %d bytes", n)
	}
	body := make([]byte, n)
	if _, err := io.ReadFull(w.stdout, body); err != nil {
		return nil, nil, w.failure("reading a reply", err)
	}
	var rep reply
	if err := json.Unmarshal(header, &rep); err != nil {
		return nil, nil, fmt.Errorf("documents: a reply header is not JSON: %w", err)
	}
	return &rep, body, nil
}

// failure describes a worker that stopped answering, with what it printed.
func (w *worker) failure(doing string, err error) error {
	select {
	case <-w.done:
	case <-time.After(500 * time.Millisecond):
	}
	if text := strings.TrimSpace(w.stderr.String()); text != "" {
		return fmt.Errorf("documents: %s: the worker stopped: %s", doing, text)
	}
	return fmt.Errorf("documents: %s: %w", doing, err)
}

// stop closes stdin (the worker exits when it has answered) and kills it
// if it hasn't after a moment.
func (w *worker) stop() {
	w.once.Do(func() {
		_ = w.stdin.Close()
		go func() {
			select {
			case <-w.done:
			case <-time.After(3 * time.Second):
				_ = w.cmd.Process.Kill()
			}
		}()
	})
}

// tail keeps the last 4 KiB written to it.
type tail struct {
	mu  sync.Mutex
	buf []byte
}

func (t *tail) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.buf = append(t.buf, p...)
	if len(t.buf) > 4096 {
		t.buf = t.buf[len(t.buf)-4096:]
	}
	return len(p), nil
}

func (t *tail) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return string(bytes.ToValidUTF8(t.buf, nil))
}

// ---- helpers ---------------------------------------------------------------

// DataURL is bytes as a data: URL, the form fonts and images take in a
// description. The type comes from the file name's extension (or
// application/octet-stream).
func DataURL(name string, data []byte) string {
	kind := mime.TypeByExtension(strings.ToLower(filepath.Ext(name)))
	if kind == "" {
		kind = "application/octet-stream"
	}
	if i := strings.IndexByte(kind, ';'); i >= 0 {
		kind = kind[:i]
	}
	return "data:" + kind + ";base64," + base64.StdEncoding.EncodeToString(data)
}

// FileDataURL reads a file into a data: URL.
func FileDataURL(path string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	return DataURL(path, data), nil
}
