package pages

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.tylix.dev/ordered"
)

func page(route, file string) PageEntry {
	return PageEntry{Route: route, File: file}
}

func TestFirstMatchWinsAndParamsDecode(t *testing.T) {
	routes := compileRoutes([]PageEntry{page("/posts/new", "posts/new.html"), page("/posts/:id", "posts/[id].html"), page("/", "Home.html")})
	if m, _ := matchPage(routes, "/posts/new"); m == nil || m.File != "posts/new.html" {
		t.Errorf("static route: %+v", m)
	}
	m, _ := matchPage(routes, "/posts/a%20b")
	if id, _ := m.Props.String("id"); id != "a b" {
		t.Errorf("param: %q", id)
	}
	if m, _ := matchPage(routes, "/"); m == nil || m.File != "Home.html" {
		t.Errorf("root: %+v", m)
	}
	for _, p := range []string{"/posts/", "/Posts/1", "/posts/1/"} {
		if m, err := matchPage(routes, p); m != nil || err != nil {
			t.Errorf("%s matched %+v (%v)", p, m, err)
		}
	}
	if _, err := matchPage(routes, "/posts/%E0%A4%A"); err != ErrBadParam {
		t.Errorf("bad escape: %v", err)
	}
}

func TestClosestNotFound(t *testing.T) {
	entries := compileNotFound([]NotFoundEntry{{"/", "_not-found.html"}, {"/docs", "docs/_not-found.html"}, {"/teams/:team", "teams/[team]/_not-found.html"}})
	for path, want := range map[string]string{"/nope": "_not-found.html", "/DOCS/x": "docs/_not-found.html", "/teams/a/b": "teams/[team]/_not-found.html", "/teams": "_not-found.html", "/%E0%A4%A": ""} {
		if got, _ := pickNotFound(entries, path); got != want {
			t.Errorf("%s: got %q, want %q", path, got, want)
		}
	}
}

func TestDecodeURIComponent(t *testing.T) {
	for in, want := range map[string]string{"plain": "plain", "a%20b": "a b", "%2F%2f": "//", "%C3%BC": "ü", "+": "+", "%F0%9F%98%80": "😀"} {
		if got, err := DecodeURIComponent(in); err != nil || got != want {
			t.Errorf("%s: got %q (%v)", in, got, err)
		}
	}
	for _, bad := range []string{"%", "%E0%A4%A", "%zz", "%C3", "%C0%AF", "%ED%A0%80", "%FF", "a%2"} {
		if _, err := DecodeURIComponent(bad); err == nil {
			t.Errorf("%s accepted", bad)
		}
	}
}

func TestPropsEscapeEveryLessThan(t *testing.T) {
	got := SerializeProps(ordered.New("a", "</ScRiPt><!-- -->"))
	if want := `{"a":"\u003c/ScRiPt>\u003c!-- -->"}`; got != want {
		t.Errorf("got %s, want %s", got, want)
	}
	if SerializeProps(nil) != "{}" {
		t.Error("nil props")
	}
}

func TestRelativePathsStayInside(t *testing.T) {
	for in, want := range map[string]string{"/a/b.txt": "a/b.txt", "/a/../b.txt": "b.txt", "//a.txt": "a.txt", "/../etc/passwd": "", "/a/": "", "/": "", "/a\x00b": ""} {
		if got, _ := relativeFile(in); got != want {
			t.Errorf("%q: got %q, want %q", in, got, want)
		}
	}
}

func TestContentTypesFollowNode(t *testing.T) {
	for name, want := range map[string]string{"tailwind.css": "text/css", "a/b.WOFF2": "application/octet-stream", ".htaccess": "application/octet-stream", "x.html": "text/html; charset=utf-8"} {
		if got := ContentTypeFor(name); got != want {
			t.Errorf("%s: %s", name, got)
		}
	}
}

func write(t *testing.T, root, name, text string) {
	t.Helper()
	path := filepath.Join(root, filepath.FromSlash(name))
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

// A small app: a bundle of two pages, public/ files and an upload.
func app(t *testing.T) string {
	dir := t.TempDir()
	html := func(title string) string {
		return "<!DOCTYPE html><title>" + title + "</title><script>" + strings.Repeat("runtime();", 200) + "new P(" + PropsSlot + ")</script></html>"
	}
	home, post := html("Home"), html("Post")
	slot := func(s string) string { return itoa(strings.Index(s, PropsSlot)) }
	write(t, dir, ".tylix/pages/Home.html", home)
	write(t, dir, ".tylix/pages/posts/[id].html", post)
	write(t, dir, ".tylix/pages/sw.js", "self.x=1")
	write(t, dir, ".tylix/pages/_assets/runtime.abc.js", "function runtime(){}")
	write(t, dir, ".tylix/pages/_assets/runtime.abc.js.br", "BR")
	write(t, dir, ".tylix/pages/_assets/runtime.abc.js.gz", "GZ")
	write(t, dir, ".tylix/pages/manifest.json", `{"version":2,"assets":{"/_tylix/assets/runtime.abc.js":{"file":"_assets/runtime.abc.js","br":"_assets/runtime.abc.js.br","gzip":"_assets/runtime.abc.js.gz"}},"slot":"`+PropsSlot+`","pages":[{"route":"/","file":"Home.html","params":[]},{"route":"/posts/:id","file":"posts/[id].html","params":["id"]}],"notFound":[],"errors":{},"files":{"Home.html":{"slot":`+slot(home)+`},"posts/[id].html":{"slot":`+slot(post)+`}}}`)
	write(t, dir, "public/robots.txt", "User-agent: *")
	write(t, dir, "public/empty.txt", "")
	write(t, dir, "public/uploads/a.txt", "runtime upload")
	write(t, dir, ".tylix/config.json", `{"version":1,"env":{}}`)
	return dir
}

func itoa(n int) string {
	s, _ := ordered.MarshalString(float64(n))
	return s
}

func TestPackRoundTripMatchesDisk(t *testing.T) {
	dir := app(t)
	fromDir, err := FromDir(filepath.Join(dir, ".tylix", "pages"))
	if err != nil {
		t.Fatal(err)
	}
	data, summary, err := BuildPack(dir, PackOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if summary.Pages != 2 || summary.PackedBytes >= summary.RawBytes {
		t.Errorf("summary %+v", summary)
	}
	p, err := OpenPack(data)
	if err != nil {
		t.Fatal(err)
	}
	if p.Contains("public/uploads/a.txt") || !p.Contains("config.json") {
		t.Errorf("names %v", p.Names())
	}
	fromPack, err := FromPack(p)
	if err != nil || fromPack == nil {
		t.Fatalf("FromPack: %v", err)
	}
	props := ordered.New("id", "</script>")
	for _, b := range []*Bundle{fromDir, fromPack} {
		m, _ := b.MatchPage("/posts/x")
		if m == nil || m.File != "posts/[id].html" {
			t.Fatalf("match %+v", m)
		}
	}
	for _, b := range []*Bundle{fromDir, fromPack} {
		for accept, want := range map[string]string{"": "function runtime(){}|", "gzip, deflate, br": "BR|br", "gzip": "GZ|gzip", "brotli": "function runtime(){}|"} {
			got, encoding, err := b.Asset("/_tylix/assets/runtime.abc.js", accept)
			if err != nil || string(got)+"|"+encoding != want {
				t.Errorf("asset with %q: %q %q %v", accept, got, encoding, err)
			}
		}
		if got, _, _ := b.Asset("_assets/runtime.abc.js", ""); got != nil {
			t.Error("an asset is only found by its URL path")
		}
		if got, _, _ := b.Asset("/_tylix/assets/app.abc.js", ""); got != nil {
			t.Error("unknown asset found")
		}
	}
	a, _ := fromDir.Render("posts/[id].html", props)
	b, _ := fromPack.Render("posts/[id].html", props)
	if string(a) != string(b) || !strings.Contains(string(a), `new P({"id":"\u003c/script>"})`) {
		t.Errorf("render differs:\n%s\n%s", a, b)
	}
	assets := AssetsFromPack(p, filepath.Join(dir, "public"))
	for path, want := range map[string]string{"/robots.txt": "User-agent: *", "/uploads/a.txt": "runtime upload", "/empty.txt": ""} {
		got, ok := assets.Get(path)
		if !ok || string(got.Bytes) != want {
			t.Errorf("%s: %v %+v", path, ok, got)
		}
	}
	if _, ok := assets.Get("/nope.txt"); ok {
		t.Error("/nope.txt found")
	}
}

func TestEmptyPackAndGarbage(t *testing.T) {
	data, summary, err := BuildPack(t.TempDir(), PackOptions{Empty: true})
	if err != nil || summary.Files != 0 {
		t.Fatal(err, summary)
	}
	p, err := OpenPack(data)
	if err != nil || len(p.Names()) != 0 || len(p.Mounts()) != 0 {
		t.Fatal(err)
	}
	if b, err := FromPack(p); b != nil || err != nil {
		t.Error("an empty pack has no bundle")
	}
	if _, err := OpenPack([]byte("not a pack at all")); err == nil {
		t.Error("garbage accepted")
	}
	cut := append([]byte("TYLIXPK\x01"), 0xe8, 3, 0, 0, 0, 0, 0, 0)
	if _, err := OpenPack(cut); err == nil {
		t.Error("cut-off index accepted")
	}
}

func TestBrokenBundles(t *testing.T) {
	dir := app(t)
	write(t, dir, ".tylix/pages/Home.html", "no slot here")
	if _, err := FromDir(filepath.Join(dir, ".tylix", "pages")); err == nil || !strings.Contains(err.Error(), "has no props slot") {
		t.Errorf("slot: %v", err)
	}
	os.Remove(filepath.Join(dir, ".tylix", "pages", "Home.html"))
	if _, err := FromDir(filepath.Join(dir, ".tylix", "pages")); err == nil || !strings.Contains(err.Error(), "is missing") {
		t.Errorf("missing: %v", err)
	}
	write(t, dir, ".tylix/pages/manifest.json", `{"version":3}`)
	if _, err := FromDir(filepath.Join(dir, ".tylix", "pages")); err == nil || !strings.Contains(err.Error(), "format version 3") {
		t.Errorf("version: %v", err)
	}
}

func TestMissingAssetFailsAtStartup(t *testing.T) {
	dir := app(t)
	os.Remove(filepath.Join(dir, ".tylix", "pages", "_assets", "runtime.abc.js.gz"))
	if _, err := FromDir(filepath.Join(dir, ".tylix", "pages")); err == nil || !strings.Contains(err.Error(), "_assets/runtime.abc.js.gz is missing") {
		t.Errorf("missing asset: %v", err)
	}
}

func TestFormat1BundlesStillRead(t *testing.T) {
	dir := app(t)
	file := filepath.Join(dir, ".tylix", "pages", "manifest.json")
	text, _ := os.ReadFile(file)
	v1 := strings.Replace(string(text), `"version":2,"assets":{"/_tylix/assets/runtime.abc.js":{"file":"_assets/runtime.abc.js","br":"_assets/runtime.abc.js.br","gzip":"_assets/runtime.abc.js.gz"}},`, `"version":1,`, 1)
	write(t, dir, ".tylix/pages/manifest.json", v1)
	b, err := FromDir(filepath.Join(dir, ".tylix", "pages"))
	if err != nil || len(b.Manifest().Assets) != 0 {
		t.Fatalf("v1: %v", err)
	}
	if _, err := b.Render("Home.html", ordered.New()); err != nil {
		t.Error(err)
	}
}
