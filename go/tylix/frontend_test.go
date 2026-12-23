package tylix

import (
	"encoding/json"
	"strings"
	"testing"

	"go.tylix.dev/ordered"
)

const testShell = "<!DOCTYPE html>\n<html>\n<head lang=\"x\">\n  <title>Café</title>\n</head>\n<body class=\"a\">\n  <div id=\"root\"><!--ssr-outlet--></div>\n</body>\n</html>\n"

func testManifest(t *testing.T, extra map[string]any) []byte {
	t.Helper()
	head := strings.Index(testShell, `<head lang="x">`) + len(`<head lang="x">`)
	body := strings.Index(testShell, `<body class="a">`) + len(`<body class="a">`)
	m := map[string]any{
		"version": 1, "driver": "react", "shell": "index.html",
		"head": head, "headEnd": strings.Index(testShell, "</head>"), "body": body, "outlet": strings.Index(testShell, ssrOutlet),
		"fallback": "", "ssr": false, "protected": []string{"/dashboard/**"}, "login": "/login",
		"errors": true, "channelsPort": nil, "loadingScreen": `<div id="ls"></div>`, "extraHead": `<link rel="manifest">`,
	}
	for k, v := range extra {
		m[k] = v
	}
	data, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestFrontendDocumentAtTheOffsets(t *testing.T) {
	f, err := NewFrontend(testManifest(t, nil), []byte(testShell))
	if err != nil {
		t.Fatal(err)
	}
	got := string(f.Document("", []Global{{"A", "1"}, {"B", `{"b":2}`}}))
	want := "<!DOCTYPE html>\n<html>\n<head lang=\"x\"><script type=\"application/json\" id=\"tylix-globals\">{\"A\":1,\"B\":{\"b\":2}}</script><script>" + GlobalsScript + "</script>\n  <title>Café</title>\n<link rel=\"manifest\">\n</head>\n<body class=\"a\">\n  <div id=\"ls\"></div>\n  <div id=\"root\"></div>\n</body>\n</html>\n"
	if got != want {
		t.Fatalf("document:\n%q\nwant\n%q", got, want)
	}
	angular, err := NewFrontend(testManifest(t, map[string]any{"fallback": "<app-root></app-root>", "loadingScreen": nil, "extraHead": ""}), []byte(testShell))
	if err != nil {
		t.Fatal(err)
	}
	html := string(angular.Document("", nil))
	if !strings.Contains(html, `<div id="root"><app-root></app-root></div>`) || !strings.Contains(html, "<head lang=\"x\">\n  <title>") {
		t.Fatalf("angular document: %q", html)
	}
}

func TestFrontendRefusesAManifestThatDoesNotFit(t *testing.T) {
	if _, err := NewFrontend(testManifest(t, map[string]any{"version": 2}), []byte(testShell)); err == nil || !strings.Contains(err.Error(), "version 2") {
		t.Fatalf("version 2: %v", err)
	}
	if _, err := NewFrontend(testManifest(t, map[string]any{"outlet": 3}), []byte(testShell)); err == nil {
		t.Fatal("a misplaced outlet is accepted")
	}
	if _, err := NewFrontend(testManifest(t, nil), []byte("<html>")); err == nil {
		t.Fatal("a short shell is accepted")
	}
}

func TestFrontendProtectedPatterns(t *testing.T) {
	cases := []struct {
		patterns []string
		path     string
		want     bool
	}{
		{[]string{"/dashboard/**"}, "/dashboard", true},
		{[]string{"/dashboard/**"}, "/dashboard/", true},
		{[]string{"/dashboard/**"}, "/dashboard/a/b", true},
		{[]string{"/dashboard/**"}, "/dashboards", false},
		{[]string{"/**"}, "/anything", true},
		{[]string{"/x/*"}, "/x/a", true},
		{[]string{"/x/*"}, "/x", false},
		{[]string{"/x/*"}, "/x/a/b", false},
		{[]string{"/x"}, "/x/", true},
		{[]string{"/x"}, "/x/a", false},
		{[]string{"x"}, "/x", false},
		{nil, "/x", false},
		// Page paths: a ":name" segment is any one segment.
		{[]string{"/posts/:id/edit"}, "/posts/7/edit", true},
		{[]string{"/posts/:id/edit"}, "/posts/7/edit/", true},
		{[]string{"/posts/:id/edit"}, "/posts//edit", false},
		{[]string{"/posts/:id/edit"}, "/posts/7/8/edit", false},
		{[]string{"/posts/:id"}, "/posts", false},
	}
	for _, c := range cases {
		if got := IsProtectedPath(c.patterns, c.path); got != c.want {
			t.Errorf("IsProtectedPath(%v, %q) = %v", c.patterns, c.path, got)
		}
	}
}

func TestFrontendPagesAndRedirectsFromTheManifest(t *testing.T) {
	f, err := NewFrontend(testManifest(t, map[string]any{
		"pages":          []map[string]string{{"id": "index", "path": "/"}, {"id": "posts.$id", "path": "/posts/:id"}},
		"strictNotFound": true,
		"redirects":      []map[string]any{{"from": "/old/:id", "to": "/posts/:id", "status": 301}, {"from": "/feed", "to": "/posts"}},
	}), []byte(testShell))
	if err != nil {
		t.Fatal(err)
	}
	for path, want := range map[string]bool{"/": false, "/posts/7": false, "/posts/%E0%A4%A": false, "/posts": true} {
		if got := f.NotFound(path); got != want {
			t.Errorf("NotFound(%q) = %v", path, got)
		}
	}
	if status, location, ok := f.RedirectFor("/old/7", "?a=1"); !ok || status != 301 || location != "/posts/7?a=1" {
		t.Errorf("/old/7: %d %q %v", status, location, ok)
	}
	if status, location, ok := f.RedirectFor("/feed", ""); !ok || status != 302 || location != "/posts" {
		t.Errorf("/feed: %d %q %v", status, location, ok)
	}
	if _, _, ok := f.RedirectFor("/posts", ""); ok {
		t.Error("/posts redirects")
	}
	// A manifest from before pages: no table, nothing is a 404.
	old, err := NewFrontend(testManifest(t, nil), []byte(testShell))
	if err != nil {
		t.Fatal(err)
	}
	if old.NotFound("/anything") {
		t.Error("an old manifest answers 404")
	}
}

func TestFrontendScriptValuesAndURLsAreEscapedLikeNode(t *testing.T) {
	user, err := ordered.Decode([]byte(`{"user":{"name":"</script>&\u2028\u2029é"}}`))
	if err != nil {
		t.Fatal(err)
	}
	if got, want := SerializeForScript(user), `{"user":{"name":"\u003c/script\u003e\u0026\u2028\u2029é"}}`; got != want {
		t.Errorf("SerializeForScript = %s, want %s", got, want)
	}
	if got, want := SerializeForScript(ordered.New("user", nil)), `{"user":null}`; got != want {
		t.Errorf("SerializeForScript = %s, want %s", got, want)
	}
	if got, want := EncodeURIComponent("/dashboard/s/?tab=a&b=c%20d é"), "%2Fdashboard%2Fs%2F%3Ftab%3Da%26b%3Dc%2520d%20%C3%A9"; got != want {
		t.Errorf("EncodeURIComponent = %s, want %s", got, want)
	}
	if got := EncodeURIComponent("-_.!~*'()"); got != "-_.!~*'()" {
		t.Errorf("EncodeURIComponent unreserved = %s", got)
	}
}

func TestFrontendChannelsPortFollowsNode(t *testing.T) {
	f, err := NewFrontend(testManifest(t, nil), []byte(testShell))
	if err != nil {
		t.Fatal(err)
	}
	for env, want := range map[string]string{"": "6001", " 7003 ": "7003", "abc": "6001", "0": "6001", "1.5": "1.5"} {
		if got := f.ChannelsPortGlobal(env); got != (Global{"CHANNELS_PORT", want}) {
			t.Errorf("ChannelsPortGlobal(%q) = %v", env, got)
		}
	}
	fixed, err := NewFrontend(testManifest(t, map[string]any{"channelsPort": 7100}), []byte(testShell))
	if err != nil {
		t.Fatal(err)
	}
	if got := fixed.ChannelsPortGlobal("7003"); got.JSON != "7100" {
		t.Errorf("fixed port: %v", got)
	}
}
