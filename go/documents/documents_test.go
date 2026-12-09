package documents

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// The worker in this checkout (packages/cli/renderer), TZ=UTC as the
// vectors are made.
func renderer(t *testing.T, opts Options) *Renderer {
	t.Helper()
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node is not installed")
	}
	worker, err := filepath.Abs(filepath.Join("..", "..", "packages", "cli", "renderer", "worker.mjs"))
	if err != nil {
		t.Fatal(err)
	}
	opts.Worker = worker
	opts.Env = append(opts.Env, "TZ=UTC")
	r := New(opts)
	t.Cleanup(func() { r.Close() })
	return r
}

type vector struct {
	ID     string          `json:"id"`
	Doc    json.RawMessage `json:"doc"`
	Size   int             `json:"size"`
	SHA256 string          `json:"sha256"`
}

func vectors(t *testing.T) (pdf, xlsx []vector) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "contract", "documents", "vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var file struct{ PDF, XLSX []vector }
	if err := json.Unmarshal(data, &file); err != nil {
		t.Fatal(err)
	}
	return file.PDF, file.XLSX
}

// D1's proof: documents rendered through the worker are the bytes Node
// renders in-process (contract/documents/vectors.json), several at once.
func TestVectorsThroughTheWorker(t *testing.T) {
	r := renderer(t, Options{Workers: 3})
	pdf, xlsx := vectors(t)
	var wg sync.WaitGroup
	check := func(kind string, v vector) {
		defer wg.Done()
		var out []byte
		var err error
		if kind == "pdf" {
			out, err = r.PDF(context.Background(), v.Doc)
		} else {
			out, err = r.XLSX(context.Background(), v.Doc)
		}
		if err != nil {
			t.Errorf("%s: %v", v.ID, err)
			return
		}
		sum := sha256.Sum256(out)
		if len(out) != v.Size || hex.EncodeToString(sum[:]) != v.SHA256 {
			t.Errorf("%s: %d bytes %x, want %d bytes %s", v.ID, len(out), sum[:6], v.Size, v.SHA256[:12])
		}
	}
	for round := 0; round < 2; round++ {
		for _, v := range pdf {
			wg.Add(1)
			go check("pdf", v)
		}
		for _, v := range xlsx {
			wg.Add(1)
			go check("xlsx", v)
		}
	}
	wg.Wait()
}

func TestReadAndErrors(t *testing.T) {
	r := renderer(t, Options{Workers: 1})
	ctx := context.Background()
	book, err := r.XLSX(ctx, map[string]any{"sheets": []any{map[string]any{"name": "People", "rows": []any{[]any{"Ada", 36}, []any{"Grace", 45.5}}}}})
	if err != nil {
		t.Fatal(err)
	}
	sheets, err := r.ReadXLSX(ctx, book, "")
	if err != nil {
		t.Fatal(err)
	}
	if got, _ := json.Marshal(sheets); string(got) != `[{"name":"People","rows":[["Ada",36],["Grace",45.5]]}]` {
		t.Errorf("read %s", got)
	}
	_, err = r.ReadXLSX(ctx, book, "Nope")
	var refused *RenderError
	if !errors.As(err, &refused) || refused.Message != `No sheet "Nope" in this workbook (People).` {
		t.Errorf("missing sheet: %v", err)
	}
	_, err = r.PDF(ctx, map[string]any{"content": []any{map[string]any{"image": "logo.png"}}})
	if !errors.As(err, &refused) || !strings.Contains(refused.Message, "pass bytes") {
		t.Errorf("a file path: %v", err)
	}
	if _, err := r.PDF(ctx, map[string]any{"content": func() {}}); err == nil || !strings.Contains(err.Error(), "not JSON") {
		t.Errorf("a func in the description: %v", err)
	}
	// An image as bytes; a damaged one is refused with the reason.
	bad, _ := hex.DecodeString("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c63f8cfc0f01f0005000201" + "ffb6a3b10000000049454e44ae426082")
	_, err = r.PDF(ctx, map[string]any{"content": []any{map[string]any{"image": DataURL("bad.png", bad)}}})
	if !errors.As(err, &refused) || !strings.Contains(refused.Message, "damaged") {
		t.Errorf("a damaged image: %v", err)
	}
	dot, _ := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")
	if out, err := r.PDF(ctx, map[string]any{"content": []any{map[string]any{"image": DataURL("dot.png", dot)}}}); err != nil || !strings.HasPrefix(string(out), "%PDF-") {
		t.Errorf("an image from bytes: %v", err)
	}
}

func TestDeadWorkerAndTimeouts(t *testing.T) {
	r := renderer(t, Options{Workers: 1, Timeout: 20 * time.Second})
	ctx := context.Background()
	if _, err := r.PDF(ctx, "one"); err != nil {
		t.Fatal(err)
	}
	// The idle worker dies: the next document starts another.
	r.mu.Lock()
	idle := r.idle[0]
	r.mu.Unlock()
	_ = idle.cmd.Process.Kill()
	<-idle.done
	if _, err := r.PDF(ctx, "two"); err != nil {
		t.Fatalf("after the worker died: %v", err)
	}
	// A deadline too short stops the worker and says so.
	short, cancel := context.WithTimeout(ctx, time.Millisecond)
	defer cancel()
	time.Sleep(2 * time.Millisecond)
	if _, err := r.PDF(short, "three"); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("short deadline: %v", err)
	}
	if _, err := r.PDF(ctx, "four"); err != nil {
		t.Errorf("after a timeout: %v", err)
	}
	r.Close()
	if _, err := r.PDF(ctx, "five"); !errors.Is(err, ErrClosed) {
		t.Errorf("after Close: %v", err)
	}
}

func TestSetupErrors(t *testing.T) {
	r := New(Options{Node: "no-such-node-binary"})
	if _, err := r.PDF(context.Background(), "x"); err == nil || !strings.Contains(err.Error(), "needs Node") {
		t.Errorf("no node: %v", err)
	}
	dir := t.TempDir()
	if _, err := FindWorker(dir); err == nil || !strings.Contains(err.Error(), "npm install") {
		t.Errorf("no worker: %v", err)
	}
	nested := filepath.Join(dir, "node_modules", "@tylix", "cli", "renderer")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nested, "worker.mjs"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	sub := filepath.Join(dir, "server")
	_ = os.Mkdir(sub, 0o755)
	if got, err := FindWorker(sub); err != nil || got != filepath.Join(nested, "worker.mjs") {
		t.Errorf("FindWorker from a subfolder: %q %v", got, err)
	}
	if got := DataURL("a.PNG", []byte{1, 2}); got != "data:image/png;base64,AQI=" {
		t.Errorf("DataURL: %s", got)
	}
}
