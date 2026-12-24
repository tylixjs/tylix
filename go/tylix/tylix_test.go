package tylix

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"go.tylix.dev/env"
	"go.tylix.dev/ordered"
)

// A server whose /api/echo answers with the raw target and body it saw.
func echoServer(t *testing.T) string {
	t.Helper()
	app := WithEnv(env.FromMap(map[string]string{"NODE_ENV": "production", "LOG_LEVEL": "silent"}))
	app.Routes(func(r *Router) {
		echo := func(c *Ctx) (*ordered.Object, error) {
			return ordered.New("target", c.Info.URL, "raw", string(c.RawBody())), nil
		}
		Post(r, "/api/echo", echo)
		Get(r, "/api/echo", echo)
	})
	h, err := app.Handler()
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: h}
	go srv.Serve(Listener(ln, h))
	t.Cleanup(func() { srv.Close() })
	return ln.Addr().String()
}

func TestPipelinedRequestsKeepTheirFraming(t *testing.T) {
	addr := echoServer(t)
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	// Bodies that look like request lines with bad escapes must pass as
	// they are; only real request lines are rewritten.
	fake := "GET /%zz HTTP/1.1\r\n\r\n"
	chunks := fmt.Sprintf("%x\r\n%s\r\n3;ext=1\r\nabc\r\n0\r\nTrailer: x\r\n\r\n", len(fake), fake)
	requests := "POST /api/echo HTTP/1.1\r\nHost: t\r\nContent-Length: " + fmt.Sprint(len(fake)) + "\r\n\r\n" + fake +
		"POST /api/echo?a=%ZZ HTTP/1.1\r\nHost: t\r\nTransfer-Encoding: chunked\r\n\r\n" + chunks +
		"GET /api/echo?q=%E0%A4%A HTTP/1.1\nHost: t\n\n" +
		"GET /api/echo HTTP/1.1\r\nHost: t\r\nX-Tylix-Target-forged: /api/evil\r\nConnection: close\r\n\r\n"
	if _, err := io.WriteString(conn, requests); err != nil {
		t.Fatal(err)
	}
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	reader := bufio.NewReader(conn)
	want := []string{
		`{"target":"/api/echo","raw":"GET /%zz HTTP/1.1\r\n\r\n"}`,
		`{"target":"/api/echo?a=%ZZ","raw":"GET /%zz HTTP/1.1\r\n\r\nabc"}`,
		`{"target":"/api/echo?q=%E0%A4%A","raw":""}`,
		`{"target":"/api/echo","raw":""}`,
	}
	for i, w := range want {
		res, err := http.ReadResponse(reader, nil)
		if err != nil {
			t.Fatalf("response %d: %v", i, err)
		}
		body, _ := io.ReadAll(res.Body)
		if res.StatusCode != 200 || string(body) != w {
			t.Errorf("response %d: %d %s\nwant %s", i, res.StatusCode, body, w)
		}
	}
}

func TestBadEscapesReachTheHandler(t *testing.T) {
	addr := echoServer(t)
	for _, target := range []string{"/posts/%E0%A4%A", "/%", "/a%2", "/x%zz/y?b=%"} {
		conn, err := net.Dial("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		fmt.Fprintf(conn, "GET %s HTTP/1.1\r\nHost: t\r\nAccept: application/json\r\nConnection: close\r\n\r\n", target)
		res, err := http.ReadResponse(bufio.NewReader(conn), nil)
		conn.Close()
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(res.Body)
		// Ours (JSON), not Go's "400 Bad Request" text.
		if res.Header.Get("Content-Type") != "application/json" || res.Header.Get("X-Request-Id") == "" {
			t.Errorf("%s: %d %q %s", target, res.StatusCode, res.Header.Get("Content-Type"), body)
		}
	}
}

func TestHelpers(t *testing.T) {
	for _, c := range []struct {
		in, want string
		ok       bool
	}{
		{"https://App.Example.com/x?y", "https://app.example.com", true},
		{"http://localhost:80", "http://localhost", true},
		{"http://localhost:3000", "http://localhost:3000", true},
		{"not a url", "", false},
	} {
		if got, ok := originOf(c.in); got != c.want || ok != c.ok {
			t.Errorf("originOf(%q) = %q %v", c.in, got, ok)
		}
	}
	for in, want := range map[string]bool{"gzip, deflate, br": true, "br;q=1": true, "brotli": false, "abr": false} {
		if accepts(in, "br") != want {
			t.Errorf("accepts(%q, br)", in)
		}
	}
	if accepts("xgzip", "gzip") {
		t.Error("xgzip")
	}
	if !isRequestID("abc-123_x.y:z") || isRequestID("has space") || isRequestID(strings.Repeat("a", 129)) {
		t.Error("request ids")
	}
	h := http.Header{}
	h.Set("Accept", "text/html")
	if !wantsHTML("GET", "/x", h) || wantsHTML("GET", "/api/x", h) || wantsHTML("HEAD", "/x", h) {
		t.Error("accept text/html")
	}
	h.Set("Sec-Fetch-Dest", "empty")
	if wantsHTML("GET", "/x", h) {
		t.Error("dest empty")
	}
	h.Set("Sec-Fetch-Mode", "navigate")
	if !wantsHTML("GET", "/x", h) || wantsHTML("POST", "/x", h) {
		t.Error("navigate")
	}
}

func TestRoutesMatchInRegistrationOrder(t *testing.T) {
	var r Router
	noop := func(*Ctx) (any, error) { return nil, nil }
	a := Get(&r, "/posts/:id", noop)
	b := Get(&r, "/posts/new", noop)
	if got, _ := r.match("GET", "/posts/new"); got != a {
		t.Error("the route registered first wins, as in Node")
	}
	if got, _ := r.match("GET", "/posts/new/"); got != nil {
		t.Error("a trailing slash")
	}
	_ = b
	if got, params := r.match("HEAD", "/posts/7"); got != a || params[0] != [2]string{"id", "7"} {
		t.Error("HEAD uses GET routes")
	}
	head := r.Handle("HEAD", "/posts/:id", http.NotFoundHandler())
	if got, _ := r.match("HEAD", "/posts/7"); got != head {
		t.Error("a HEAD route comes first")
	}
	if got, _ := r.match("POST", "/posts/7"); got != nil {
		t.Error("POST matched a GET route")
	}
	if got, _ := r.match("GET", "/posts/"); got != nil {
		t.Error("an empty param")
	}
	defer func() {
		if recover() == nil {
			t.Error("a route registered twice")
		}
	}()
	Get(&r, "/posts/new", noop)
}

func TestMiddlewareChain(t *testing.T) {
	var r Router
	var trail []string
	step := func(name string) Middleware {
		return func(c *Ctx, next Next) (any, error) {
			trail = append(trail, name)
			return next()
		}
	}
	route := Get(&r, "/x", func(*Ctx) (string, error) { trail = append(trail, "handler"); return "ok", nil })
	route.Use(step("route"))
	r.Use(step("global")) // after the route: still runs, and first
	v, err := r.run(route, &Ctx{})
	if v != "ok" || err != nil || strings.Join(trail, ",") != "global,route,handler" {
		t.Errorf("%v %v %v", v, err, trail)
	}
	stop := Get(&r, "/stop", func(*Ctx) (any, error) { return "unreached", nil }).Use(func(*Ctx, Next) (any, error) {
		return nil, Abort(401)
	})
	if _, err := r.run(stop, &Ctx{}); err == nil || err.(*HTTPError).Status() != 401 {
		t.Errorf("a middleware answering: %v", err)
	}
	twice := Get(&r, "/twice", func(*Ctx) (any, error) { return nil, nil }).Use(func(c *Ctx, next Next) (any, error) {
		next()
		return next()
	})
	if _, err := r.run(twice, &Ctx{}); err != errNextTwice {
		t.Errorf("next twice: %v", err)
	}
}

func TestQueryAndCookies(t *testing.T) {
	q := parseQuery("/p?a=1&b=x+y&a=2&c=%ZZ&d=%C3%BC&&e")
	got, _ := ordered.MarshalString(q)
	if want := `{"a":"2","b":"x y","c":"%ZZ","d":"ü","e":""}`; got != want {
		t.Errorf("query %s, want %s", got, want)
	}
	r, _ := http.NewRequest("GET", "/", nil)
	r.Header.Add("Cookie", "theme=dark; flag; =x;  name = a%20b ; theme=light")
	got, _ = ordered.MarshalString(parseCookies(r))
	if got != `{"theme":"light","name":"a b"}` {
		t.Errorf("cookies %s", got)
	}
	r.Header.Set("Cookie", "bad=%E0%A4%A; ok=%41")
	got, _ = ordered.MarshalString(parseCookies(r))
	if want := `{"bad":"%E0%A4%A","ok":"A"}`; got != want {
		t.Errorf("a bad escape is kept as sent, as in Node: %s, want %s", got, want)
	}
}

func TestMaintenanceState(t *testing.T) {
	s := ParseMaintenance([]byte(`{"message":"Back soon","retryAfter":600,"password":"scrypt$x","token":"0123456789abcdef0123456789abcdef","allow":["1.2.3.4",""]}`))
	if s.Message != "Back soon" || s.RetryAfter != 600 || len(s.Allow) != 1 || !s.hasPassword() {
		t.Errorf("%+v", s)
	}
	if b := ParseMaintenance([]byte("{ not json")); b.Message != "" || b.hasPassword() {
		t.Error("broken file")
	}
	if s := ParseMaintenance([]byte(`{"token":"XYZ","retryAfter":-1}`)); s.Token != "" || s.RetryAfter != 0 {
		t.Error("bad token and retryAfter")
	}
	if s := ParseMaintenance([]byte(`{"retryAfter":"120"}`)); s.RetryAfter != 120 {
		t.Error("retryAfter as text")
	}
	form := parseForm("password=open+sesame%21&next=%2Fposts%3Fpage%3D2&password=second")
	if form["password"] != "open sesame!" || form["next"] != "/posts?page=2" || formDecode("100%") != "100%" {
		t.Errorf("form %v", form)
	}
	for in, want := range map[string]string{"//evil.example": "/", "/_maintenance": "/", "/a?b=1": "/a?b=1", `/\x`: "/", "/\t/evil.example": "/", "/a\r\nb": "/ab"} {
		if nextPath(in) != want {
			t.Errorf("nextPath(%q)", in)
		}
	}
	if plainIP("::ffff:10.0.0.1") != "10.0.0.1" || plainIP("::1") != "::1" {
		t.Error("plainIP")
	}
	html := RenderMaintenancePage("<b>", true, `/"x`, "bad")
	for _, want := range []string{`<p class="msg">&lt;b&gt;</p>`, `value="/&quot;x"`, `role="alert">bad</p>`} {
		if !strings.Contains(html, want) {
			t.Errorf("page lacks %s", want)
		}
	}
	if !strings.HasSuffix(html, "</html>\n") {
		t.Error("page end")
	}
}

func TestStatusPage(t *testing.T) {
	p := NewStatusPage("<b>", "a & b")
	p.Tone = ToneNotFound
	html := p.Render()
	for _, want := range []string{"<title>&lt;b&gt;</title>", `<p class="msg">a &amp; b</p>`, "tone-notfound"} {
		if !strings.Contains(html, want) {
			t.Errorf("page lacks %s", want)
		}
	}
	if strings.Contains(html, `class="code"`) || strings.Contains(html, "Reference") || !strings.HasSuffix(html, "</html>") {
		t.Error("empty parts")
	}
	if title, _ := DescribeStatus(418, "", false); title != "Bad request" {
		t.Error(title)
	}
	if title, _ := DescribeStatus(599, "", false); title != "Something went wrong" {
		t.Error(title)
	}
	if _, msg := DescribeStatus(503, "Back soon", true); msg != "Back soon" {
		t.Error(msg)
	}
}

func TestConfigDefaultsFollowNode(t *testing.T) {
	c := ConfigFromEnv(env.FromMap(map[string]string{"NODE_ENV": "production"}))
	if c.CSPMode != CSPReportOnly || c.AutoPort || c.MaxBodyBytes != 1<<20 || c.AccessLog != AccessLogAll {
		t.Errorf("production %+v", c)
	}
	dev := ConfigFromEnv(env.FromMap(nil))
	if dev.CSPMode != CSPOff || !dev.AutoPort || dev.AccessLog != AccessLogAPI {
		t.Errorf("development %+v", dev)
	}
}

// An IPv4 client of a dual-stack socket reads as Node reports it
// ("::ffff:127.0.0.1"), since the client IP is part of the shared login
// throttle keys; a plain IPv4 socket reports "127.0.0.1".
func TestClientIPOfDualStackSocket(t *testing.T) {
	for _, tc := range []struct{ listen, want string }{
		{"[::]:0", "::ffff:127.0.0.1"},
		{"127.0.0.1:0", "127.0.0.1"},
	} {
		app := WithEnv(env.FromMap(map[string]string{"NODE_ENV": "production", "LOG_LEVEL": "silent"}))
		app.Routes(func(r *Router) {
			Get(r, "/api/ip", func(c *Ctx) (*ordered.Object, error) { return ordered.New("ip", c.Info.IP), nil })
		})
		h, err := app.Handler()
		if err != nil {
			t.Fatal(err)
		}
		ln, err := net.Listen("tcp", tc.listen)
		if err != nil {
			t.Skipf("%s: %v", tc.listen, err)
		}
		srv := &http.Server{Handler: h}
		go srv.Serve(Listener(ln, h))
		port := ln.Addr().(*net.TCPAddr).Port
		res, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/api/ip", port))
		if err != nil {
			srv.Close()
			t.Fatal(err)
		}
		body, _ := io.ReadAll(res.Body)
		res.Body.Close()
		srv.Close()
		if want := `{"ip":"` + tc.want + `"}`; string(body) != want {
			t.Errorf("listening on %s: got %s, want %s", tc.listen, body, want)
		}
	}
}
