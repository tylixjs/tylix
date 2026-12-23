package tylix

import (
	"context"
	"io"
	"log/slog"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"go.tylix.dev/env"
	"go.tylix.dev/ordered"
)

// A server entry with one page per kind of result.
const testEntry = `
export async function render({ url, session, load, error }) {
  if (url === '/throw') throw new Error('boom')
  if (url === '/go') return { redirect: '/elsewhere' }
  if (url === '/slow') return new Promise(() => {})
  if (url === '/pid') return { html: String(process.pid), data: {} }
  if (url === '/hang') for (;;) {}
  if (url === '/outside') return { html: JSON.stringify(await load('/elsewhere')), data: {} }
  if (url === '/sandbox') {
    const fs = await import('node:fs')
    const { spawnSync } = await import('node:child_process')
    const code = (fn) => { try { fn(); return 'allowed' } catch (err) { return err.code } }
    return { html: [
      code(() => fs.readFileSync(new URL('../../.env', import.meta.url))),
      code(() => fs.readFileSync('/proc/' + process.ppid + '/environ')),
      code(() => fs.writeFileSync(new URL('./x', import.meta.url), '')),
      code(() => spawnSync('node', ['--version'])),
      code(() => fs.readFileSync(new URL('../../content/a.md', import.meta.url))),
    ].join(' '), data: {} }
  }
  if (url === '/env') (await import('node:fs')).readFileSync(new URL('../../.env', import.meta.url))
  if (error) return { html: 'error ' + error.status, data: {} }
  const [a, b] = await Promise.all([load('/api/a'), load('/api/b?x=1')])
  return { html: '<p>' + a.data.n + b.data.n + '</p>', head: '<title>t</title>', status: 201,
    data: { a: a.data, user: session && session.user, tag: '</script>' } }
}
`

func testRenderPool(t *testing.T, build string, timeout time.Duration) *renderPool {
	t.Helper()
	return testRenderPoolWith(t, build, func(o *renderOptions) { o.timeout = timeout })
}

func testRenderPoolWith(t *testing.T, build string, tweak func(*renderOptions)) *renderPool {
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
	for name, text := range map[string]string{".env": "APP_KEY=secret", "content/a.md": "# A"} {
		if err := os.MkdirAll(filepath.Dir(filepath.Join(dir, name)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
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
	tweak(&opts)
	p := newRenderPool(opts, slog.New(slog.NewTextHandler(io.Discard, nil)))
	t.Cleanup(p.close)
	return p
}

func testLoad(_ context.Context, url string) (int, []byte) {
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

// Page code can't read the app's files, write, or start a process, unless
// the settings say so.
func TestRenderPoolPermissions(t *testing.T) {
	ctx := context.Background()
	const no = "ERR_ACCESS_DENIED"
	pages := func(p renderPermissions) *renderPool {
		return testRenderPoolWith(t, "", func(o *renderOptions) { o.timeout, o.permissions = 10*time.Second, p })
	}
	p := pages(renderPermissions{})
	if major, minor := nodeVersion(p.opts.node); major < 22 || major == 22 && minor < 13 {
		t.Skip("this Node has no permission model")
	}
	if out := p.render(ctx, "/sandbox", nil, nil, testLoad); out.html != strings.Join([]string{no, no, no, no, no}, " ") {
		t.Fatalf("limited: %+v", out)
	}
	if out := p.render(ctx, "/env", nil, nil, testLoad); out.page || !strings.Contains(out.err, "TYLIX_RENDER_ALLOW_READ") {
		t.Fatalf("the error names the setting: %+v", out)
	}
	if out := pages(renderPermissions{allowRead: []string{"content"}}).render(ctx, "/sandbox", nil, nil, testLoad); out.html != strings.Join([]string{no, no, no, no, "allowed"}, " ") {
		t.Fatalf("content readable: %+v", out)
	}
	if out := pages(renderPermissions{off: true}).render(ctx, "/sandbox", nil, nil, testLoad); !strings.HasPrefix(out.html, "allowed ") || !strings.HasSuffix(out.html, " allowed allowed allowed") {
		t.Fatalf("off: %+v", out)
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
	got := string(f.RenderedDocument("<link>", []Global{{"SSR", "true"}}, "<p>hi</p>", "<style>x</style>"))
	want := "<!DOCTYPE html>\n<html>\n<head lang=\"x\"><script type=\"application/json\" id=\"tylix-globals\">{\"SSR\":true}</script><script>" + GlobalsScript + "</script>\n  <title>Café</title>\n<link><style>x</style><link rel=\"manifest\">\n</head>\n<body class=\"a\">\n  <div id=\"root\"><p>hi</p></div>\n</body>\n</html>\n"
	if got != want {
		t.Fatalf("rendered document:\n%q\nwant\n%q", got, want)
	}
}

func renderPid(t *testing.T, p *renderPool) string {
	t.Helper()
	out := p.render(context.Background(), "/pid", nil, nil, testLoad)
	if !out.page {
		t.Fatalf("/pid: %+v", out)
	}
	return out.html
}

func metricValue(t *testing.T, text, name string) int64 {
	t.Helper()
	for _, line := range strings.Split(text, "\n") {
		if rest, ok := strings.CutPrefix(line, name+" "); ok {
			n, err := strconv.ParseInt(rest, 10, 64)
			if err == nil {
				return n
			}
		}
	}
	t.Fatalf("no %s in\n%s", name, text)
	return 0
}

func TestParseSize(t *testing.T) {
	for in, want := range map[string]int64{"1048576": 1 << 20, "512M": 512 << 20, "512mb": 512 << 20, "2G": 2 << 30, "64k": 64 << 10} {
		if got, ok := parseSize(in); !ok || got != want {
			t.Errorf("parseSize(%q) = %d, %v; want %d", in, got, ok, want)
		}
	}
	for _, in := range []string{"lots", "", "-1"} {
		if _, ok := parseSize(in); ok {
			t.Errorf("parseSize(%q) accepted", in)
		}
	}
}

func TestRenderPoolRecyclesAfterMaxRenders(t *testing.T) {
	p := testRenderPoolWith(t, "", func(o *renderOptions) {
		o.workers, o.maxRenders, o.timeout = 1, 2, 10*time.Second
	})
	first := renderPid(t, p)
	if renderPid(t, p) != first {
		t.Fatal("the second render went to another worker")
	}
	// The third render goes to a new worker; the old one is let go.
	second := renderPid(t, p)
	if second == first {
		t.Fatal("the worker was not recycled")
	}
	if renderPid(t, p) != second {
		t.Fatal("the new worker was replaced too soon")
	}
	text := p.metrics()
	if n := metricValue(t, text, `tylix_ssr_workers_replaced_total{reason="max_renders"}`); n != 1 {
		t.Fatalf("recycled %d times", n)
	}
	if n := metricValue(t, text, `tylix_ssr_renders_total{result="ok"}`); n != 4 {
		t.Fatalf("ok renders %d", n)
	}
	if n := metricValue(t, text, "tylix_ssr_render_duration_seconds_count"); n != 4 {
		t.Fatalf("histogram count %d", n)
	}
	// The old worker exits: its stdin closed with nothing open on it.
	if _, err := os.Stat("/proc/self"); err == nil {
		gone := false
		for range 50 {
			if _, err := os.Stat("/proc/" + first); os.IsNotExist(err) {
				gone = true
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
		if !gone {
			t.Fatalf("worker %s is still running", first)
		}
	}
}

func TestRenderPoolReplacesAnUnresponsiveWorker(t *testing.T) {
	p := testRenderPoolWith(t, "", func(o *renderOptions) {
		o.workers, o.timeout = 1, 400*time.Millisecond
		o.pingEvery, o.pingTimeout = 150*time.Millisecond, 300*time.Millisecond
	})
	p.warm()
	p.opts.timeout = 10 * time.Second
	before := renderPid(t, p)
	p.opts.timeout = 400 * time.Millisecond
	// A render that blocks the event loop: it times out, the next ping goes
	// unanswered, and a new worker takes over.
	if out := p.render(context.Background(), "/hang", nil, nil, testLoad); out.page {
		t.Fatalf("hang: %+v", out)
	}
	after := ""
	for range 40 {
		time.Sleep(100 * time.Millisecond)
		if out := p.render(context.Background(), "/pid", nil, nil, testLoad); out.page && out.html != before {
			after = out.html
			break
		}
	}
	if after == "" {
		t.Fatal("the hung worker was not replaced")
	}
	text := p.metrics()
	if n := metricValue(t, text, `tylix_ssr_workers_replaced_total{reason="unresponsive"}`); n != 1 {
		t.Fatalf("unresponsive %d", n)
	}
	if n := metricValue(t, text, `tylix_ssr_renders_total{result="fallback"}`); n < 1 {
		t.Fatalf("fallbacks %d", n)
	}
	if n := metricValue(t, text, "tylix_ssr_workers_ready"); n != 1 {
		t.Fatalf("ready workers %d", n)
	}
}

func TestRenderPoolRecyclesAboveMaxRSS(t *testing.T) {
	p := testRenderPoolWith(t, "", func(o *renderOptions) {
		o.workers, o.timeout, o.maxRSS, o.pingEvery = 1, 10*time.Second, 1, time.Hour
	})
	first := renderPid(t, p)
	// A health check records the memory and recycles the worker.
	p.check()
	if renderPid(t, p) == first {
		t.Fatal("the worker was not recycled")
	}
	if n := metricValue(t, p.metrics(), `tylix_ssr_workers_replaced_total{reason="max_rss"}`); n != 1 {
		t.Fatalf("recycled %d times", n)
	}
}

// A hosted frontend with SSR, served by the real server: /ready is
// "degraded" (still 200) with no worker, and /metrics counts the fallback.
func TestReadyDegradedAndMetricsWithoutNode(t *testing.T) {
	dir := t.TempDir()
	frontendDir := filepath.Join(dir, ".tylix", "frontend")
	if err := os.MkdirAll(frontendDir, 0o755); err != nil {
		t.Fatal(err)
	}
	manifest := testManifest(t, map[string]any{"ssr": true, "serverBuild": "x", "errors": false, "protected": []string{}})
	if err := os.WriteFile(filepath.Join(frontendDir, "manifest.json"), manifest, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(frontendDir, "index.html"), []byte(testShell), 0o644); err != nil {
		t.Fatal(err)
	}
	app := WithEnv(env.FromMap(map[string]string{
		"TYLIX_NODE": "/nonexistent/node", "TYLIX_SSR_WORKER": "/nonexistent/renderWorker.js",
		"METRICS": "true", "METRICS_TOKEN": "s3cret", "NODE_ENV": "production",
	})).AppDir(dir)
	h, err := app.Handler()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if app.renderer != nil {
			app.renderer.close()
		}
	})
	get := func(path, token string, html bool) (int, string) {
		req := httptest.NewRequest("GET", path, nil)
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		if html {
			req.Header.Set("Accept", "text/html")
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code, rec.Body.String()
	}

	status, body := get("/ready", "", false)
	if status != 200 || !strings.Contains(body, `"status":"degraded"`) || !strings.Contains(body, `"ssr":{"ok":false`) || !strings.Contains(body, "client-rendered") {
		t.Fatalf("/ready: %d %s", status, body)
	}
	if status, page := get("/posts", "", true); status != 200 || !strings.Contains(page, `<div id="root"></div>`) {
		t.Fatalf("/posts: %d %s", status, page)
	}
	if status, _ := get("/metrics", "", false); status != 403 {
		t.Fatalf("/metrics without a token: %d", status)
	}
	if status, _ := get("/metrics", "wrong", false); status != 403 {
		t.Fatalf("/metrics with the wrong token: %d", status)
	}
	status, text := get("/metrics", "s3cret", false)
	if status != 200 {
		t.Fatalf("/metrics: %d %s", status, text)
	}
	if n := metricValue(t, text, `tylix_ssr_renders_total{result="fallback"}`); n != 1 {
		t.Fatalf("fallbacks %d", n)
	}
	if n := metricValue(t, text, "tylix_ssr_workers_ready"); n != 0 {
		t.Fatalf("ready workers %d", n)
	}
}

func TestLocaleCookie(t *testing.T) {
	for header, want := range map[string]string{
		"a=1; tylix_locale=pt-BR; b=2": "pt-BR",
		"tylix_locale=fr":              "fr",
		"my_tylix_locale=fr":           "",
		`tylix_locale="><script>`:      "",
		"":                             "",
	} {
		r := httptest.NewRequest("GET", "/", nil)
		if header != "" {
			r.Header.Set("Cookie", header)
		}
		if got := localeCookie(r); got != want {
			t.Errorf("localeCookie(%q) = %q, want %q", header, got, want)
		}
	}
}
