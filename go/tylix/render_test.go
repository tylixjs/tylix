package tylix

import (
	"context"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tylixjs/tylix/go/ordered"
)

// A server entry with one page per kind of result.
const testEntry = `
export async function render({ url, session, load, error }) {
  if (url === '/throw') throw new Error('boom')
  if (url === '/go') return { redirect: '/elsewhere' }
  if (url === '/slow') return new Promise(() => {})
  if (url === '/outside') return { html: JSON.stringify(await load('/elsewhere')), data: {} }
  if (error) return { html: 'error ' + error.status, data: {} }
  const [a, b] = await Promise.all([load('/api/a'), load('/api/b?x=1')])
  return { html: '<p>' + a.data.n + b.data.n + '</p>', head: '<title>t</title>', status: 201,
    data: { a: a.data, user: session && session.user, tag: '</script>' } }
}
`

func testRenderPool(t *testing.T, build string, timeout time.Duration) *renderPool {
	t.Helper()
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("no node on PATH")
	}
	worker, err := filepath.Abs(filepath.Join("..", "..", "packages", "cli", "src", "frontend", "renderWorker.js"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(worker); err != nil {
		t.Skip("not in the tylix checkout")
	}
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "dist", "server"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "dist", "server", "entry-server.js"), []byte(testEntry), 0o644); err != nil {
		t.Fatal(err)
	}
	opts := newRenderOptions(dir, build, func(k string) string {
		switch k {
		case "TYLIX_SSR_WORKER":
			return worker
		case "TYLIX_RENDER_WORKERS":
			return "2"
		}
		return ""
	})
	opts.timeout = timeout
	p := newRenderPool(opts, slog.New(slog.NewTextHandler(io.Discard, nil)))
	t.Cleanup(p.close)
	return p
}

func testLoad(url string) (int, []byte) {
	switch url {
	case "/api/a":
		return 200, []byte(`{"n":1}`)
	case "/api/b?x=1":
		return 200, []byte(`{"n":2}`)
	}
	return 404, []byte(`{"error":"Not found"}`)
}

func TestRenderPoolRendersWithLoads(t *testing.T) {
	p := testRenderPool(t, "", 10*time.Second)
	ctx := context.Background()
	session := ordered.New("user", ordered.New("id", 1))
	out := p.render(ctx, "/posts", session, nil, testLoad)
	if !out.page || out.status != 201 || out.html != "<p>12</p>" || out.head != "<title>t</title>" {
		t.Fatalf("render: %+v", out)
	}
	if want := `{"a":{"n":1},"user":{"id":1},"tag":"\u003c/script\u003e"}`; out.data != want {
		t.Fatalf("data %s, want %s", out.data, want)
	}

	if out := p.render(ctx, "/go", nil, nil, testLoad); out.redirect != "/elsewhere" {
		t.Fatalf("redirect: %+v", out)
	}
	if out := p.render(ctx, "/throw", nil, nil, testLoad); out.page || out.quiet || !strings.Contains(out.err, "boom") {
		t.Fatalf("throw: %+v", out)
	}
	// The worker answers a load outside /api/ itself.
	if out := p.render(ctx, "/outside", nil, nil, testLoad); out.html != `{"status":400,"data":{"error":"Server rendering can only load /api/ URLs."}}` {
		t.Fatalf("outside: %+v", out)
	}
	if out := p.render(ctx, "/x", nil, ordered.New("status", 403), testLoad); out.html != "error 403" {
		t.Fatalf("error render: %+v", out)
	}
}

func TestRenderPoolFallsBack(t *testing.T) {
	p := testRenderPool(t, "", 10*time.Second)
	p.opts.timeout = 300 * time.Millisecond
	// Ready first, so the timeout is the render's.
	if out := p.render(context.Background(), "/posts", nil, nil, testLoad); !out.page {
		p.opts.timeout = 10 * time.Second
		if out := p.render(context.Background(), "/posts", nil, nil, testLoad); !out.page {
			t.Fatalf("warm-up: %+v", out)
		}
		p.opts.timeout = 300 * time.Millisecond
	}
	if out := p.render(context.Background(), "/slow", nil, nil, testLoad); out.page || !strings.Contains(out.err, "longer than 300 ms") {
		t.Fatalf("timeout: %+v", out)
	}
	// The worker still serves the next one.
	p.opts.timeout = 10 * time.Second
	if out := p.render(context.Background(), "/posts", nil, nil, testLoad); !out.page {
		t.Fatalf("after a timeout: %+v", out)
	}

	other := testRenderPool(t, "not-this-build", 10*time.Second)
	if out := other.render(context.Background(), "/posts", nil, nil, testLoad); out.page || !strings.Contains(out.err, "different dist/server") {
		t.Fatalf("another build: %+v", out)
	}
}

func TestRenderedDocument(t *testing.T) {
	f, err := NewFrontend(testManifest(t, nil), []byte(testShell))
	if err != nil {
		t.Fatal(err)
	}
	got := string(f.RenderedDocument([]string{"a=1"}, "<p>hi</p>", "<style>x</style>"))
	want := "<!DOCTYPE html>\n<html>\n<head lang=\"x\"><script>a=1</script>\n  <title>Café</title>\n<style>x</style><link rel=\"manifest\">\n</head>\n<body class=\"a\">\n  <div id=\"root\"><p>hi</p></div>\n</body>\n</html>\n"
	if got != want {
		t.Fatalf("rendered document:\n%q\nwant\n%q", got, want)
	}
}
