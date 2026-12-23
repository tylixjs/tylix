package tylix

// A hosted frontend's document (React, Vue, Svelte, Angular), served the
// way `tylix start` serves it: contract/frontend/README.md, from the
// manifest and shell `tylix build` writes to .tylix/frontend/.
//
// The app loads them with its folder (AppDir) or pack and answers browser
// navigations no route or file took with the document: the session from
// the app's own GET /api/me (run in-process), the frontend.protected
// redirect, and error statuses as the frontend's own error page. Pages
// render in the browser; server rendering comes with the render worker
// (rfcs/0003, F3).

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"go.tylix.dev/router"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"go.tylix.dev/ordered"
	"go.tylix.dev/pages"
	"go.tylix.dev/trace"
)

// FrontendDir is where `tylix build` writes the manifest and shell, in the
// app folder.
const FrontendDir = ".tylix/frontend"

// FrontendManifestVersion is the manifest format this server reads.
const FrontendManifestVersion = 1

const ssrOutlet = "<!--ssr-outlet-->"

// FrontendManifest is .tylix/frontend/manifest.json.
type FrontendManifest struct {
	Version int    `json:"version"`
	Driver  string `json:"driver"`
	Shell   string `json:"shell"`
	// Byte offset just after <head ...>.
	Head int `json:"head"`
	// Byte offset of </head>.
	HeadEnd int `json:"headEnd"`
	// Byte offset just after <body ...>.
	Body int `json:"body"`
	// Byte offset of <!--ssr-outlet-->, when the shell has one.
	Outlet *int `json:"outlet"`
	// What the outlet becomes when the page isn't server rendered.
	Fallback  string   `json:"fallback"`
	SSR       bool     `json:"ssr"`
	Protected []string `json:"protected"`
	Login     string   `json:"login"`
	// app/views/pages/errors exists: error statuses get the document.
	Errors        bool            `json:"errors"`
	ChannelsPort  json.RawMessage `json:"channelsPort"`
	LoadingScreen *string         `json:"loadingScreen"`
	ExtraHead     string          `json:"extraHead"`
	// ScriptHashes are the inline scripts every document has ('sha256-…',
	// sorted): the shell's, the loading screen's, the extra head's and
	// GlobalsScript. nil for builds by 3.1 or earlier, whose inline scripts
	// aren't known.
	ScriptHashes []string `json:"scriptHashes"`
	// With SSR: the digest of dist/server the render worker must report
	// (contract/frontend/render.md).
	ServerBuild *string `json:"serverBuild"`
	// The Tylix router's page table (frontend.router: "tylix") in match
	// order, or nil when the app routes itself.
	Pages []FrontendPage `json:"pages"`
	// router.strictNotFound: a URL no page has answers 404.
	StrictNotFound bool `json:"strictNotFound"`
	// router.redirects, `to` already a path.
	Redirects []router.Redirect `json:"redirects"`
}

// FrontendPage is a page in the manifest's table.
type FrontendPage struct {
	ID   string `json:"id"`
	Path string `json:"path"`
	// Links are <link> tags for the page's own scripts and styles.
	Links string `json:"links"`
}

// Frontend is a built hosted frontend: its manifest and shell.
type Frontend struct {
	Manifest FrontendManifest
	shell    []byte
	// The page table as a matcher, when the manifest has one.
	pages     *router.Router
	redirects *router.Redirects
	// Dir is the app folder ("." for a pack): where dist/server is for SSR.
	Dir string
}

// NewFrontend checks a manifest against its shell.
func NewFrontend(manifestJSON, shell []byte) (*Frontend, error) {
	var m FrontendManifest
	if err := json.Unmarshal(manifestJSON, &m); err != nil {
		return nil, fmt.Errorf("%s/manifest.json: %w", FrontendDir, err)
	}
	if m.Version != FrontendManifestVersion {
		return nil, fmt.Errorf("%s/manifest.json is format version %d; this server reads %d. Run `tylix build` again.", FrontendDir, m.Version, FrontendManifestVersion)
	}
	if m.Login == "" {
		m.Login = "/login"
	}
	fits := m.Head >= 0 && m.Head <= m.HeadEnd && m.HeadEnd < m.Body && m.Body <= len(shell)
	if fits && m.Outlet != nil {
		at := *m.Outlet
		fits = at >= m.Body && at+len(ssrOutlet) <= len(shell) && string(shell[at:at+len(ssrOutlet)]) == ssrOutlet
	}
	if !fits {
		return nil, fmt.Errorf("%s/manifest.json doesn't match %s/%s. Run `tylix build` again.", FrontendDir, FrontendDir, m.Shell)
	}
	f := &Frontend{Manifest: m, shell: shell, Dir: ".", redirects: router.NewRedirects(m.Redirects)}
	if m.Pages != nil {
		patterns := make([]string, len(m.Pages))
		for i, p := range m.Pages {
			patterns[i] = p.Path
		}
		table, err := router.New(patterns...)
		if err != nil {
			return nil, fmt.Errorf("%s/manifest.json has a bad page table (%v). Run `tylix build` again.", FrontendDir, err)
		}
		f.pages = table
	}
	return f, nil
}

// RedirectFor is router.redirects for a GET or HEAD request no route or
// file took: its status and Location, the query string kept.
func (f *Frontend) RedirectFor(path, search string) (int, string, bool) {
	return f.redirects.Find(path, search)
}

// NotFound reports, with router.strictNotFound, that no page has this
// (raw) path.
func (f *Frontend) NotFound(path string) bool {
	if !f.Manifest.StrictNotFound || f.pages == nil {
		return false
	}
	_, _, ok := f.pages.FindRaw(path)
	return !ok
}

// LinksFor are the <link> tags of the page at this (raw) path, "" for none:
// its files then load with the document, not after the app's first script.
func (f *Frontend) LinksFor(path string) string {
	if f.pages == nil {
		return ""
	}
	i, _, ok := f.pages.FindRaw(path)
	if !ok || i >= len(f.Manifest.Pages) {
		return ""
	}
	return f.Manifest.Pages[i].Links
}

// FrontendFromDir reads <appDir>/.tylix/frontend: nil, nil when `tylix
// build` didn't write one.
func FrontendFromDir(appDir string) (*Frontend, error) {
	dir := filepath.Join(appDir, FrontendDir)
	manifest, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("%s/manifest.json: %w", FrontendDir, err)
	}
	name, err := frontendShellName(manifest)
	if err != nil {
		return nil, err
	}
	shell, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		return nil, fmt.Errorf("%s/%s: %w", FrontendDir, name, err)
	}
	f, err := NewFrontend(manifest, shell)
	if err != nil {
		return nil, err
	}
	f.Dir = appDir
	return f, nil
}

// FrontendFromPack reads frontend/ in a release pack: nil, nil when the app
// has none.
func FrontendFromPack(p *pages.Pack) (*Frontend, error) {
	manifest, err := p.Read("frontend/manifest.json")
	if err != nil {
		return nil, fmt.Errorf("The embedded frontend manifest can't be read: %w", err)
	}
	if manifest == nil {
		return nil, nil
	}
	name, err := frontendShellName(manifest)
	if err != nil {
		return nil, err
	}
	shell, err := p.Read("frontend/" + name)
	if err != nil {
		return nil, fmt.Errorf("The embedded frontend shell can't be read: %w", err)
	}
	if shell == nil {
		return nil, fmt.Errorf("The pack has no frontend/%s. Run `tylix build` again.", name)
	}
	return NewFrontend(manifest, shell)
}

func frontendShellName(manifest []byte) (string, error) {
	var m struct {
		Shell *string `json:"shell"`
	}
	if err := json.Unmarshal(manifest, &m); err != nil {
		return "", fmt.Errorf("%s/manifest.json: %w", FrontendDir, err)
	}
	name := "index.html"
	if m.Shell != nil {
		name = *m.Shell
	}
	if strings.ContainsAny(name, `/\`) || strings.HasPrefix(name, ".") {
		return "", fmt.Errorf("%s/manifest.json: bad shell name %q", FrontendDir, name)
	}
	return name, nil
}

// IsProtected reports whether frontend.protected covers path.
func (f *Frontend) IsProtected(path string) bool {
	return IsProtectedPath(f.Manifest.Protected, path)
}

// LoginLocation is where a guest asking for target (path and query) is
// sent.
func (f *Frontend) LoginLocation(target string) string {
	return f.Manifest.Login + "?next=" + EncodeURIComponent(target)
}

// Document is the shell with scripts after <head ...>, the page's links
// ([Frontend.LinksFor]) and the extra head before </head>, the loading screen after <body ...> and the fallback in
// the outlet (a client-rendered page).
func (f *Frontend) Document(links string, globals []Global) []byte {
	return f.assemble(links, globals, nil)
}

// RenderedDocument is the document of a server-rendered page: html in the
// outlet, head before </head> (ahead of the extra head), no loading
// screen.
func (f *Frontend) RenderedDocument(links string, globals []Global, html, head string) []byte {
	return f.assemble(links, globals, &[2]string{html, head})
}

// Global is one entry of the globals block after <head ...>
// (contract/frontend/README.md, "The globals"): its NAME (the page gets
// window.__TYLIX_<NAME>__) and its JSON, escaped by SerializeForScript.
type Global struct {
	Name, JSON string
}

// GlobalsScript follows the globals block: the same for every document,
// so a Content-Security-Policy allows it by its hash. It copies the block
// to window.__TYLIX_<NAME>__.
const GlobalsScript = `(function(){var e=document.getElementById("tylix-globals");if(!e)return;var d=JSON.parse(e.textContent);for(var k in d)window["__TYLIX_"+k+"__"]=d[k]})()`

func (f *Frontend) assemble(links string, globals []Global, rendered *[2]string) []byte {
	m, shell := &f.Manifest, f.shell
	var out bytes.Buffer
	out.Grow(len(shell) + 8192)
	out.Write(shell[:m.Head])
	if len(globals) > 0 {
		out.WriteString(`<script type="application/json" id="tylix-globals">{`)
		for i, g := range globals {
			if i > 0 {
				out.WriteByte(',')
			}
			out.WriteString(`"` + g.Name + `":`)
			out.WriteString(g.JSON)
		}
		out.WriteString("}</script><script>")
		out.WriteString(GlobalsScript)
		out.WriteString("</script>")
	}
	out.Write(shell[m.Head:m.HeadEnd])
	out.WriteString(links)
	if rendered != nil {
		out.WriteString(rendered[1])
	}
	if m.ExtraHead != "" {
		out.WriteString(m.ExtraHead)
		out.WriteByte('\n')
	}
	out.Write(shell[m.HeadEnd:m.Body])
	if m.LoadingScreen != nil && *m.LoadingScreen != "" && rendered == nil {
		out.WriteString("\n  ")
		out.WriteString(*m.LoadingScreen)
	}
	if m.Outlet != nil {
		at := *m.Outlet
		out.Write(shell[m.Body:at])
		if rendered != nil {
			out.WriteString(rendered[0])
		} else {
			out.WriteString(m.Fallback)
		}
		out.Write(shell[at+len(ssrOutlet):])
	} else {
		out.Write(shell[m.Body:])
	}
	return out.Bytes()
}

// ChannelsPortGlobal is the CHANNELS_PORT global: the manifest's port,
// else channelsPortEnv (CHANNELS_PORT) as a number, else 6001.
func (f *Frontend) ChannelsPortGlobal(channelsPortEnv string) Global {
	port := ""
	if raw := bytes.TrimSpace(f.Manifest.ChannelsPort); len(raw) > 0 && string(raw) != "null" {
		if v, err := ordered.Decode(raw); err == nil {
			port = SerializeForScript(v)
		}
	}
	if port == "" {
		port = jsNumber(channelsPortEnv)
	}
	if port == "" {
		port = "6001"
	}
	return Global{"CHANNELS_PORT", port}
}

// jsNumber is `Number(value) || ...` as Node writes it: "" for an empty
// value, zero or something that isn't a number.
func jsNumber(value string) string {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return ""
	}
	n, err := strconv.ParseFloat(trimmed, 64)
	if err != nil || math.IsInf(n, 0) || math.IsNaN(n) || n == 0 {
		return ""
	}
	return ordered.FormatNumber(n)
}

// IsProtectedPath is the frontend.protected match (session.js
// isProtectedPath): "/x", "/x/*", "/x/**", trailing slashes ignored.
func IsProtectedPath(patterns []string, pathname string) bool {
	if len(patterns) == 0 {
		return false
	}
	path := pathname
	if len(path) > 1 {
		path = strings.TrimRight(path, "/")
	}
	for _, pattern := range patterns {
		if !strings.HasPrefix(pattern, "/") {
			continue
		}
		if base, ok := strings.CutSuffix(pattern, "/**"); ok {
			if base == "" || base == "/" || path == base || strings.HasPrefix(path, base+"/") {
				return true
			}
			continue
		}
		if base, ok := strings.CutSuffix(pattern, "/*"); ok {
			if rest, ok := strings.CutPrefix(path, base+"/"); ok && rest != "" && !strings.Contains(rest, "/") {
				return true
			}
			continue
		}
		want := strings.TrimRight(pattern, "/")
		if want == "" {
			want = "/"
		}
		if segmentsMatch(want, path) {
			return true
		}
	}
	return false
}

// segmentsMatch: "/posts/:id/edit" against "/posts/7/edit". A ":name"
// segment matches any one non-empty segment, the rest must be equal
// (session.js).
func segmentsMatch(pattern, path string) bool {
	if !strings.Contains(pattern, "/:") {
		return path == pattern
	}
	want := strings.Split(pattern, "/")
	have := strings.Split(path, "/")
	if len(want) != len(have) {
		return false
	}
	for i, w := range want {
		if len(w) > 1 && w[0] == ':' {
			if have[i] == "" {
				return false
			}
		} else if w != have[i] {
			return false
		}
	}
	return true
}

// SerializeForScript is JSON safe inside <script>: <, >, &, U+2028 and
// U+2029 as \uXXXX (session.js serializeForScript).
func SerializeForScript(value any) string {
	data, err := ordered.Marshal(value)
	if err != nil {
		return "null"
	}
	var out strings.Builder
	out.Grow(len(data) + 16)
	for _, c := range string(data) {
		switch c {
		case '<', '>', '&', 0x2028, 0x2029:
			fmt.Fprintf(&out, "\\u%04x", c)
		default:
			out.WriteRune(c)
		}
	}
	return out.String()
}

// EncodeURIComponent is JavaScript's encodeURIComponent (on valid UTF-8).
func EncodeURIComponent(text string) string {
	const unreserved = "-_.!~*'()"
	const hex = "0123456789ABCDEF"
	var out strings.Builder
	out.Grow(len(text) * 3)
	for i := 0; i < len(text); i++ {
		b := text[i]
		if b < 0x80 && (b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || strings.IndexByte(unreserved, b) >= 0) {
			out.WriteByte(b)
		} else {
			out.WriteByte('%')
			out.WriteByte(hex[b>>4])
			out.WriteByte(hex[b&0xf])
		}
	}
	return out.String()
}

// ---- Serving it ---------------------------------------------------------------

// hasCredentials: a page request carries credentials worth checking, a
// non-empty tylix_access_token cookie or an Authorization header
// (session.js).
func hasCredentials(r *http.Request) bool {
	if r.Header.Get("Authorization") != "" {
		return true
	}
	for _, line := range r.Header.Values("Cookie") {
		for _, pair := range strings.Split(line, ";") {
			if v, ok := strings.CutPrefix(strings.TrimSpace(pair), "tylix_access_token="); ok && v != "" {
				return true
			}
		}
	}
	return false
}

// The visitor's headers an in-process GET gets: a hosted frontend's load()
// (contract/frontend/render.md), and a .tyx page's fetch, which a browser
// would also send with its language and user agent (contract/pages).
var (
	visitorHeaders     = []string{"Cookie", "Authorization"}
	pageVisitorHeaders = []string{"Cookie", "Authorization", "Accept-Language", "User-Agent"}
)

// inProcessGet runs GET url through the app's own routes (no logging,
// maintenance or compression), as the visitor of r: the forward headers,
// Accept: application/json. A failure is answered as an API client gets it
// (JSON); no route is a JSON 404. Set-Cookie is never passed on.
func (s *server) inProcessGet(ctx context.Context, r *http.Request, info *RequestInfo, url string, forward []string) (int, []byte) {
	path, _, _ := strings.Cut(url, "?")
	call := *info
	call.Method, call.Path, call.URL, call.WantsHTML = http.MethodGet, path, url, false
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return http.StatusBadRequest, []byte(`{"error":"Bad request"}`)
	}
	req.RemoteAddr, req.TLS, req.Host = r.RemoteAddr, r.TLS, r.Host
	req.Header.Set("Accept", "application/json")
	for _, name := range forward {
		for _, v := range r.Header.Values(name) {
			req.Header.Add(name, v)
		}
	}
	route, params := s.router.match(http.MethodGet, path)
	if route == nil {
		return http.StatusNotFound, []byte(`{"error":"Not found"}`)
	}
	ctx, span := trace.Start(ctx, "GET "+route.Pattern, "http.request.method", http.MethodGet, "http.route", route.Pattern)
	defer span.End()
	req = req.WithContext(ctx)
	if route.raw != nil {
		decoded, err := decodeParams(params)
		if err != nil {
			return http.StatusBadRequest, []byte(`{"error":"Bad request"}`)
		}
		rec := httptest.NewRecorder()
		route.raw.ServeHTTP(rec, req.WithContext(context.WithValue(req.Context(), paramsKey{}, decoded)))
		return rec.Code, rec.Body.Bytes()
	}
	res := s.runRoute(nil, req, &call, route, params)
	if res.failure != nil {
		res = s.renderFailure(&call, req, res.failure)
	}
	return res.status, res.body
}

// pageSession is the visitor's session for a page guard: the app's own
// GET /api/me, in-process with the request's credentials.
func (s *server) pageSession(r *http.Request, info *RequestInfo) (pages.SessionState, *ordered.Object) {
	status, body := s.inProcessGet(r.Context(), r, info, "/api/me", visitorHeaders)
	switch status {
	case http.StatusOK:
		if user, err := ordered.DecodeObject(body); err == nil && user != nil {
			return pages.SessionUser, user
		}
	case http.StatusUnauthorized:
		return pages.SessionSignedOut, nil
	}
	return pages.SessionUnknown, nil
}

// sessionUser runs the app's own GET /api/me in-process with the page
// request's credentials: its body when it answers 200 with an object.
func (s *server) sessionUser(r *http.Request, info *RequestInfo) any {
	status, body := s.inProcessGet(r.Context(), r, info, "/api/me", visitorHeaders)
	if status != http.StatusOK {
		return nil
	}
	user, err := ordered.Decode(body)
	if err != nil {
		return nil
	}
	if _, ok := user.(*ordered.Object); !ok {
		return nil
	}
	return user
}

// hostedDocument is the standard hosted-frontend document
// (contract/frontend/README.md, "Building the document"): server rendered
// through the render workers when the build has SSR
// (contract/frontend/render.md), else client rendered.
// errObj is the error to show, or nil. It returns nil when the server's
// own page should be used (an error, and the app has no
// app/views/pages/errors).
func (s *server) hostedDocument(r *http.Request, info *RequestInfo, errObj *ordered.Object) *response {
	f := s.frontend
	m := &f.Manifest
	if errObj != nil && !m.Errors {
		return nil
	}
	// A URL with a broken %-escape can't be routed by anyone: a 400 (the
	// error document, when the app has one).
	if errObj == nil {
		if _, err := pages.DecodeURIComponent(info.Path); err != nil {
			return failureResponse(&failure{badRequest: true})
		}
	}
	var session *ordered.Object
	if s.frontendAuth {
		var user any
		if hasCredentials(r) {
			user = s.sessionUser(r, info)
		}
		session = ordered.New("user", user)
	}
	signedIn := false
	if session != nil {
		u, _ := session.Get("user")
		signedIn = u != nil
	}
	if errObj == nil && !signedIn && info.Path != m.Login && f.IsProtected(info.Path) {
		res := &response{status: http.StatusFound, header: http.Header{}}
		res.header.Set("Location", f.LoginLocation(info.URL))
		res.header.Set("Cache-Control", "no-store")
		return res
	}
	// router.strictNotFound: a URL no page has is a 404, whatever the
	// render says.
	notFound := errObj == nil && f.NotFound(info.Path)
	links := ""
	if errObj == nil {
		links = f.LinksFor(info.Path)
	}
	// The globals block (contract/frontend/README.md, "The globals").
	scripts := []Global{f.ChannelsPortGlobal(s.channelsPortEnv)}
	if session != nil {
		scripts = append(scripts, Global{"SESSION", SerializeForScript(session)})
	}
	if errObj != nil {
		scripts = append(scripts, Global{"ERROR", SerializeForScript(errObj)})
	}
	if s.renderer != nil {
		// The page cache: only a page the server rendered, for a visitor
		// who isn't signed in.
		if errObj == nil && !signedIn && !notFound {
			if res := s.keptDocument(r, info, session, links, scripts); res != nil {
				return res
			}
		}
		load := func(ctx context.Context, url string) (int, []byte) {
			return s.inProcessGet(ctx, r, info, url, visitorHeaders)
		}
		out := s.renderer.render(r.Context(), info.URL, session, errObj, load)
		switch {
		case out.redirect != "" && errObj == nil:
			res := &response{status: http.StatusFound, header: http.Header{}}
			res.header.Set("Location", out.redirect)
			res.header.Set("Cache-Control", "no-store")
			return res
		case out.page:
			scripts = append(scripts, Global{"SSR", "true"}, Global{"DATA", out.data})
			status := out.status
			if notFound {
				status = http.StatusNotFound
			}
			res := htmlResponse(status, "text/html; charset=utf-8", f.RenderedDocument(links, scripts, out.html, out.head))
			res.header.Set("Cache-Control", "no-store")
			return res
		case out.err != "" && !out.quiet:
			s.log.Error("Server rendering failed for "+info.URL+"; sending the client-rendered page instead: "+out.err, "request_id", info.ID)
		}
	}
	status := http.StatusOK
	if notFound {
		status = http.StatusNotFound
	}
	res := htmlResponse(status, "text/html; charset=utf-8", f.Document(links, scripts))
	res.header.Set("Cache-Control", "no-store")
	return res
}
