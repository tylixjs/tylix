package tylix

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode"

	"go.tylix.dev/channels"
	"go.tylix.dev/documents"
	"go.tylix.dev/env"
	"go.tylix.dev/ordered"
	"go.tylix.dev/pages"
	"go.tylix.dev/router"
	"go.tylix.dev/storage"
	"go.tylix.dev/trace"
)

// DefaultMode is the mode (NODE_ENV) when neither the shell nor .env sets
// one. `tylix build` builds release binaries with
// -ldflags "-X go.tylix.dev/tylix.DefaultMode=production".
var DefaultMode = "development"

// response is a whole response, built before anything is written, so the
// server can add its headers and compress it as Node does.
type response struct {
	status  int
	header  http.Header
	body    []byte
	failure *failure
	// Writes the body instead of body, as it comes (a server-rendered
	// page); the request is logged when it returns.
	stream func(w http.ResponseWriter)
	// The page is sent again and again: its compressed copies are kept,
	// by digest (its SHA-256, from pageETag).
	keepEncoded bool
	digest      string
}

func jsonResponse(status int, body any) *response {
	data, err := ordered.Marshal(body)
	if err != nil {
		return &response{status: 500, header: http.Header{}, failure: &failure{internal: "the response can't be written as JSON: " + err.Error()}}
	}
	res := &response{status: status, header: http.Header{}, body: data}
	res.header.Set("Content-Type", "application/json")
	return res
}

func htmlResponse(status int, contentType string, body []byte) *response {
	res := &response{status: status, header: http.Header{}, body: body}
	res.header.Set("Content-Type", contentType)
	return res
}

func failureResponse(f *failure) *response {
	return &response{status: f.status(), header: http.Header{}, failure: f}
}

func setIfAbsent(h http.Header, name, value string) {
	if _, ok := h[http.CanonicalHeaderKey(name)]; !ok {
		h.Set(name, value)
	}
}

// ReadinessCheck is a check /ready runs: it passes by returning nil within
// 2 s.
type ReadinessCheck func(ctx context.Context) error

type namedCheck struct {
	name  string
	check ReadinessCheck
}

// App is a Tylix app: its routes, pages and static files, served the way
// the Node server serves them.
type App struct {
	env           *env.Env
	config        ServerConfig
	configurators []func(*ServerConfig)
	router        Router
	pack          *pages.Pack
	pages         *pages.Bundle
	assets        *pages.Assets
	frontend      *Frontend
	checks        []namedCheck
	errs          []string
	maintenance   string
	logger        *slog.Logger
	baseDir       string
	auth          bool
	services      *services
	documents     *documents.Renderer
	renderer      *renderPool
	args          []string

	jobs         *Jobs
	channels     *channels.Channels
	seeders      Seeders
	schedule     Schedule
	workerServer *server

	permissionRules []namedRule
	oauthProviders  []OAuthProvider
	hooks           authHooks
}

// New is an app configured from the environment and the .env files in the
// current folder, and the tylix.config `tylix dev` / `tylix build`
// resolved (.tylix/config.json; a pack's embedded copy replaces it).
func New() *App {
	e, err := env.Load(".", DefaultMode)
	if err != nil {
		a := WithEnv(env.FromMap(nil))
		a.errs = append(a.errs, "Reading .env: "+err.Error())
		return a
	}
	a := WithEnv(e)
	if config, err := env.LoadConfig("."); err != nil {
		a.errs = append(a.errs, err.Error())
	} else if config != nil {
		a.applyConfig(config)
	}
	return a
}

// WithEnv is an app configured from e.
func WithEnv(e *env.Env) *App {
	return &App{env: e, config: ConfigFromEnv(e), assets: &pages.Assets{}, maintenance: MaintenanceFile, baseDir: "."}
}

func (a *App) applyConfig(config *env.Config) {
	a.env = a.env.WithConfig(config)
	a.config = ConfigFromEnv(a.env)
	for _, f := range a.configurators {
		f(&a.config)
	}
}

// Env is the app's settings.
func (a *App) Env() *env.Env { return a.env }

// Config is the server settings.
func (a *App) Config() ServerConfig { return a.config }

// Configure changes the server settings.
func (a *App) Configure(f func(*ServerConfig)) *App {
	f(&a.config)
	a.configurators = append(a.configurators, f)
	return a
}

// Pack serves the pages and files in a pack embedded in the binary
// (//go:embed tylix.pack), then public/ on disk for files the app writes
// at runtime.
func (a *App) Pack(data []byte) *App {
	p, err := pages.OpenPack(data)
	return a.withPack(p, err, "public")
}

// PackFile is Pack for a pack read at runtime.
func (a *App) PackFile(file, publicDir string) *App {
	p, err := pages.ReadPackFile(file)
	return a.withPack(p, err, publicDir)
}

func (a *App) withPack(p *pages.Pack, err error, publicDir string) *App {
	if err != nil {
		a.errs = append(a.errs, "The embedded pack can't be read: "+err.Error())
		return a
	}
	if data, err := p.Read("config.json"); err != nil {
		a.errs = append(a.errs, "The embedded config can't be read: "+err.Error())
	} else if data != nil {
		if config, err := env.ParseConfig(data); err != nil {
			a.errs = append(a.errs, err.Error())
		} else {
			a.applyConfig(config)
		}
	}
	a.pack = p
	if bundle, err := pages.FromPack(p); err != nil {
		a.errs = append(a.errs, err.Error())
	} else {
		a.pages = bundle
	}
	if frontend, err := FrontendFromPack(p); err != nil {
		a.errs = append(a.errs, err.Error())
	} else {
		a.frontend = frontend
	}
	a.assets = pages.AssetsFromPack(p, publicDir)
	return a
}

// PackHandle is the pack the app serves, or nil.
func (a *App) PackHandle() *pages.Pack { return a.pack }

// AppDir serves an app folder from disk: its .tylix/pages (when built),
// public/, a hosted frontend's build (.tylix/frontend and dist/client) and its
// resolved tylix.config (.tylix/config.json). The maintenance file, resources/mail and a relative SQLite
// DATABASE_FILENAME are looked for there too.
func (a *App) AppDir(dir string) *App {
	a.baseDir = dir
	// The folder's resolved tylix.config (router.rules, frontend.protected,
	// ...), when tylix dev or tylix build wrote one.
	if dir != "." {
		if config, err := env.LoadConfig(dir); err != nil {
			a.errs = append(a.errs, err.Error())
		} else if config != nil {
			a.applyConfig(config)
		}
	}
	a.maintenance = filepath.Join(dir, MaintenanceFile)
	pagesDir := filepath.Join(dir, ".tylix", "pages")
	if _, err := os.Stat(filepath.Join(pagesDir, "manifest.json")); err == nil {
		if bundle, err := pages.FromDir(pagesDir); err != nil {
			a.errs = append(a.errs, err.Error())
		} else {
			a.pages = bundle
		}
	}
	a.assets = pages.AssetsFromDir(dir)
	if frontend, err := FrontendFromDir(dir); err != nil {
		a.errs = append(a.errs, err.Error())
	} else {
		a.frontend = frontend
	}
	return a
}

// MaintenanceFile sets the file whose presence takes the site offline
// ("tylix off"). The default is storage/framework/maintenance.json in the
// current folder, or in the folder given to AppDir.
func (a *App) MaintenanceFile(file string) *App {
	a.maintenance = file
	return a
}

// Routes adds routes. App routes are matched before pages and files.
func (a *App) Routes(fns ...func(*Router)) *App {
	for _, f := range fns {
		f(&a.router)
	}
	return a
}

// ReadinessCheck adds a check /ready runs.
func (a *App) ReadinessCheck(name string, check ReadinessCheck) *App {
	a.checks = append(a.checks, namedCheck{name, check})
	return a
}

// Logger sets where the server logs (default: Logging's choice from
// LOG_LEVEL and LOG_FORMAT).
func (a *App) Logger(l *slog.Logger) *App {
	a.logger = l
	return a
}

// Fail records a problem that stops the server from starting.
func (a *App) Fail(message string) *App {
	a.errs = append(a.errs, message)
	return a
}

type server struct {
	config ServerConfig
	// The Content-Security-Policy headers (csp.go), with the page
	// bundle's script hashes.
	cspHeaders   [][2]string
	router       *Router
	pages        *pages.Bundle
	assets       *pages.Assets
	static       staticFiles
	checks       []namedCheck
	started      time.Time
	maintenance  *maintenance
	load         load
	recorded     *serverMetrics // nil without METRICS=true
	log          *slog.Logger
	targetHeader string
	services     *services
	documents    *documents.Renderer
	baseDir      string
	storage      func() (storage.Storage, error)
	sweepTemp    sync.Once

	// A hosted frontend (contract/frontend), whether the app has auth (a
	// GET /api/me route) and CHANNELS_PORT.
	frontend        *Frontend
	frontendAuth    bool
	channelsPortEnv string
	renderer        *renderPool // SSR: the render workers
	// Native .tyx pages rendered on the server too (the bundle's ssr): the
	// same pool as renderer.
	pageRenderer *renderPool
	// router.rules (contract/router/README.md, "Route rules") and the
	// requests counted against them.
	rules      *router.RouteRules
	ruleCounts ruleCounts
}

// Handler is the finished server as an http.Handler. Serve it with a
// listener from Listener, so request targets Go's parser refuses still
// reach it; without that, those requests get Go's own 400.
func (a *App) Handler() (http.Handler, error) {
	if len(a.errs) > 0 {
		return nil, errors.New(strings.Join(a.errs, "\n"))
	}
	logger := a.logger
	if logger == nil {
		logger = Logging(a.env, a.config.Production)
	}
	if err := a.buildServices(logger); err != nil {
		return nil, err
	}
	me, _ := a.router.match(http.MethodGet, "/api/me")
	var renderer *renderPool
	if a.frontend != nil && a.frontend.Manifest.SSR {
		build := ""
		if a.frontend.Manifest.ServerBuild != nil {
			build = *a.frontend.Manifest.ServerBuild
		}
		// Started now, so the first page is rendered too.
		renderer = newRenderPool(newRenderOptions(a.frontend.Dir, build, a.env.Get), logger)
		renderer.warm()
		a.renderer = renderer
	}
	var pageRenderer *renderPool
	if renderer == nil && a.pages != nil && a.pages.Manifest().SSR {
		// Native .tyx pages: page render workers (contract/pages/render.md).
		pageRenderer = newRenderPool(newPageRenderOptions(a.baseDir, a.pages.Manifest().BuiltWith.Compiler, a.env.Get), logger)
		pageRenderer.warm()
		renderer = pageRenderer
		a.renderer = renderer
	}
	rules, err := rulesFromConfig(a.env.Config())
	if err != nil {
		return nil, err
	}
	// The inline scripts of what the app serves; a bundle or frontend build
	// without them predates the strict policy.
	var pageHashes []string
	cspReady := true
	if a.pages != nil {
		if csp := a.pages.Manifest().CSP; csp != nil {
			pageHashes = append(pageHashes, csp.ScriptHashes...)
		} else {
			cspReady = false
		}
	}
	if a.frontend != nil {
		if hashes := a.frontend.Manifest.ScriptHashes; hashes != nil {
			pageHashes = append(pageHashes, hashes...)
		} else {
			cspReady = false
		}
	}
	if !cspReady && a.config.CSPMode == CSPEnforce && a.config.CSPStrict == CSPStrictEnforce && a.config.CSP == DefaultCSP {
		logger.Warn(cspNotReadyWarning)
	}
	s := &server{
		cspHeaders:      cspHeaders(a.config, pageHashes, cspReady),
		rules:           rules,
		services:        a.services,
		documents:       a.Documents(),
		baseDir:         a.baseDir,
		storage:         sync.OnceValues(func() (storage.Storage, error) { return storage.New(a.baseDir, a.env.Get) }),
		config:          a.config,
		router:          &a.router,
		pages:           a.pages,
		assets:          a.assets,
		checks:          a.checks,
		started:         time.Now(),
		maintenance:     newMaintenance(a.maintenance),
		log:             logger,
		frontend:        a.frontend,
		frontendAuth:    me != nil && me.Pattern == "/api/me",
		channelsPortEnv: a.env.Get("CHANNELS_PORT"),
		renderer:        renderer,
		pageRenderer:    pageRenderer,
	}
	if a.config.Metrics {
		s.recorded = newServerMetrics(s)
	}
	return s, nil
}

func (s *server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	started := time.Now()
	info := requestInfo(r, s.rawTarget(r), s.config.TrustProxy)

	defer s.load.add()()

	// The request as a span, part of the caller's trace when it sent a
	// traceparent; logRequest adds how it ended.
	if trace.Enabled() && !maintenanceExempt[info.Path] {
		ctx, span := trace.StartKind(r.Context(), trace.Server, r.Header.Get("Traceparent"), r.Method,
			"http.request.method", r.Method, "url.path", info.Path, "tylix.request_id", info.ID)
		defer span.End()
		info.span, r = span, r.WithContext(ctx)
	}

	applied := s.rules.Find(r.Method, info.Path)
	var res *response
	if s.load.over(s.config.MaxInFlight) && !maintenanceExempt[info.Path] {
		res = s.overloaded(&info)
	} else if s.crossSiteWrite(r) {
		res = jsonResponse(403, ordered.New("error", "Cross-site request blocked."))
	} else if down := s.maintenance.holds(&info, r); down != nil {
		// "tylix off": the site is offline and this visitor isn't let
		// through. Its sign-in form has 10 s to arrive.
		conn := http.NewResponseController(w)
		timed := r.ContentLength != 0 && conn.SetReadDeadline(time.Now().Add(10*time.Second)) == nil
		res = s.maintenance.respond(down, &info, r)
		if timed {
			_ = conn.SetReadDeadline(time.Time{})
		}
	} else if ok, retry := s.allowedByRule(r.Context(), applied, &info); !ok {
		// A rule's rate limit is used up for this client.
		res = tooManyRequests(retry)
	} else if route, params := s.router.match(r.Method, info.Path); route != nil {
		info.route = route.Pattern
		if route.raw != nil {
			s.serveRaw(w, r, &info, route, params, started)
			return
		}
		res = s.runRoute(w, r, &info, route, params)
	} else {
		res = s.fallback(&info, r)
	}
	if res.failure != nil {
		res = s.renderFailure(&info, r, res.failure)
	}
	s.applySecurityHeaders(&info, res.header)
	// A rule's Cache-Control replaces whatever the route or server set.
	if applied.Cache != nil && (r.Method == http.MethodGet || r.Method == http.MethodHead) &&
		((res.status >= 200 && res.status < 300) || res.status == 304) {
		res.header.Set("Cache-Control", *applied.Cache)
	}
	pageETag(res, r, s.config.CompressMinBytes)
	compressBody(res, r, s.config.CompressMinBytes)
	compressStream(res, r, s.config.CompressMinBytes)

	h := w.Header()
	for k, v := range res.header {
		h[k] = v
	}
	if res.stream != nil {
		w.WriteHeader(res.status)
		if r.Method != http.MethodHead {
			res.stream(w)
		}
		s.logRequest(&info, res.status, time.Since(started))
		return
	}
	s.logRequest(&info, res.status, time.Since(started))
	if res.status != 204 && res.status != 304 && h.Get("Content-Length") == "" {
		h.Set("Content-Length", strconv.Itoa(len(res.body)))
	}
	w.WriteHeader(res.status)
	if r.Method != http.MethodHead {
		_, _ = w.Write(res.body)
	}
}

func (s *server) runRoute(w http.ResponseWriter, r *http.Request, info *RequestInfo, route *Route, raw [][2]string) (res *response) {
	// A bad % escape in a param is the client's fault: 400, as Node's
	// URIError.
	params, err := decodeParams(raw)
	if err != nil {
		return failureResponse(&failure{badRequest: true})
	}
	cookies := parseCookies(r)
	c := &Ctx{
		Request: r, Info: *info, params: params, query: parseQuery(info.URL), cookies: cookies,
		body: &ordered.Object{}, status: 200, header: http.Header{}, srv: s, writer: w,
	}
	if route.upload != nil && r.ContentLength != 0 {
		_, c.unread = multipartBoundary(r.Header.Get("Content-Type"))
	}
	if c.unread {
		defer func() {
			c.dropFiles()
			// A guard answered, and the files are still on the wire. (Not
			// res.header: a failure's response is made anew.)
			if c.unread {
				w.Header().Set("Connection", "close")
			}
		}()
	} else {
		var early *response
		if c.raw, c.body, early = s.readBody(w, r, info.Path); early != nil {
			return early
		}
	}
	defer func() {
		if p := recover(); p != nil {
			if err, ok := p.(error); ok && errors.Is(err, http.ErrAbortHandler) {
				panic(p)
			}
			s.log.Debug("panic", "stack", string(debug.Stack()))
			f := &failure{internal: fmt.Sprint(p)}
			if s.config.Debug {
				f.trace = panicTrace(p)
			}
			res = failureResponse(f)
		}
	}()
	value, err := s.router.run(route, c)
	if c.early != nil {
		return c.early
	}
	if reply, ok := value.(*Reply); ok && err == nil && reply != nil {
		res = reply.response()
	} else if invalid := (*ValidationError)(nil); errors.As(err, &invalid) {
		res = jsonResponse(http.StatusUnprocessableEntity, ordered.New("errors", invalid.Errors))
	} else if err != nil {
		f := failureOf(err)
		if s.config.Debug && f.http == nil && f.json == nil {
			f.trace = errorTrace(err, route.handler)
		}
		res = failureResponse(f)
	} else {
		res = jsonResponse(c.status, value)
	}
	// Headers the handler set go on the response, whatever it is (Set-Cookie
	// adds to the reply's own); the Content-Type of an answer stays its own.
	for k, v := range c.header {
		if _, set := res.header[k]; set && k == "Content-Type" {
			continue
		}
		res.header[k] = append(res.header[k], v...)
	}
	return res
}

// serveRaw runs a plain net/http handler with the server's headers set
// first.
func (s *server) serveRaw(w http.ResponseWriter, r *http.Request, info *RequestInfo, route *Route, raw [][2]string, started time.Time) {
	params, err := decodeParams(raw)
	if err != nil {
		res := s.renderFailure(info, r, &failure{badRequest: true})
		s.applySecurityHeaders(info, res.header)
		for k, v := range res.header {
			w.Header()[k] = v
		}
		w.WriteHeader(res.status)
		_, _ = w.Write(res.body)
		s.logRequest(info, res.status, time.Since(started))
		return
	}
	s.applySecurityHeaders(info, w.Header())
	rec := &statusRecorder{ResponseWriter: w, status: 200}
	route.raw.ServeHTTP(rec, r.WithContext(context.WithValue(r.Context(), paramsKey{}, params)))
	s.logRequest(info, rec.status, time.Since(started))
}

type paramsKey struct{}

// Params are the route params of a request a plain handler (Router.Handle)
// serves, percent-decoded, in route order.
func Params(r *http.Request) [][2]string {
	p, _ := r.Context().Value(paramsKey{}).([][2]string)
	return p
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (s *statusRecorder) WriteHeader(status int) {
	s.status = status
	s.ResponseWriter.WriteHeader(status)
}

func (s *statusRecorder) Unwrap() http.ResponseWriter { return s.ResponseWriter }

// crossSiteWrite: browsers label cross-origin requests (Sec-Fetch-Site /
// Origin), so a browser write from another site is refused. Requests with
// neither header (curl, webhooks) are not browser CSRF and pass.
func (s *server) crossSiteWrite(r *http.Request) bool {
	switch r.Method {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
	default:
		return false
	}
	site, origin := r.Header.Get("Sec-Fetch-Site"), r.Header.Get("Origin")
	if site == "" && origin == "" {
		return false
	}
	if site == "same-origin" || site == "none" {
		return false
	}
	if isOAuthFormCallback(r.Method, r.URL.Path) {
		return false
	}
	if origin == "" {
		return true
	}
	parsed, ok := originOf(origin)
	if !ok {
		return true
	}
	if s.config.TrustedOrigins[parsed] {
		return false
	}
	_, host, _ := strings.Cut(parsed, "://")
	return host != requestHost(r, s.config.TrustProxy)
}

// isOAuthFormCallback: "Sign in with Apple" posts its answer. That route
// only sends the browser on to the GET callback, which checks the state
// cookie.
func isOAuthFormCallback(method, path string) bool {
	provider, ok := strings.CutPrefix(path, "/api/auth/oauth/")
	provider, callback := strings.CutSuffix(provider, "/callback")
	return method == http.MethodPost && ok && callback && provider != "" && !strings.Contains(provider, "/")
}

func (s *server) applySecurityHeaders(info *RequestInfo, h http.Header) {
	setIfAbsent(h, "X-Request-Id", info.ID)
	setIfAbsent(h, "X-Content-Type-Options", "nosniff")
	setIfAbsent(h, "Referrer-Policy", "strict-origin-when-cross-origin")
	setIfAbsent(h, "X-Frame-Options", "DENY")
	setIfAbsent(h, "Permissions-Policy", "camera=(), microphone=(), geolocation=()")
	// allow-popups keeps OAuth and payment popups working.
	setIfAbsent(h, "Cross-Origin-Opener-Policy", "same-origin-allow-popups")
	if s.config.ResourcePolicy != "" {
		setIfAbsent(h, "Cross-Origin-Resource-Policy", s.config.ResourcePolicy)
	}
	if info.Secure {
		setIfAbsent(h, "Strict-Transport-Security", s.config.HSTS)
	}
	for _, header := range s.cspHeaders {
		setIfAbsent(h, header[0], header[1])
	}
	// API responses carry private data: never cached.
	if strings.HasPrefix(info.URL, "/api/") {
		setIfAbsent(h, "Cache-Control", "no-store")
	}
}

// renderPage is a page from the bundle with props in its slot, or nil
// (logged) when it can't be read.
func (s *server) renderPage(file string, props *ordered.Object, info *RequestInfo) []byte {
	if s.pages == nil {
		return nil
	}
	html, err := s.pages.Render(file, props)
	if err != nil {
		s.log.Error("Page failed to render: "+err.Error(), "request_id", info.ID, "file", file)
		return nil
	}
	return html
}

// appErrorPage is the app's errors/<status> page with the six error
// props, or nil.
func (s *server) appErrorPage(info *RequestInfo, status int, page *StatusPage) []byte {
	if s.pages == nil {
		return nil
	}
	file, ok := s.pages.ErrorPageFor(status)
	if !ok {
		return nil
	}
	code := page.Code
	if code == "" {
		code = itoa(status)
	}
	props := ordered.New("status", status, "code", code, "title", page.Title, "message", page.Message, "requestId", page.RequestID, "path", info.Path)
	return s.renderPage(file, props, info)
}

// statusPage is sendStatusPage: the app's error page for the status, else
// the built-in one. Never cached.
func (s *server) statusPage(info *RequestInfo, status int, page *StatusPage) *response {
	html := s.appErrorPage(info, status, page)
	if html == nil {
		html = []byte(page.Render())
	}
	res := htmlResponse(status, "text/html; charset=utf-8", html)
	res.header.Set("Cache-Control", "no-store")
	return res
}

func (s *server) logFailure(info *RequestInfo, message string) {
	s.log.Error(info.Method+" "+info.Path+" failed: "+message, "request_id", info.ID, "method", info.Method, "path", info.Path)
}

func samePagePath(url string) string {
	if strings.HasPrefix(url, "/") && !strings.HasPrefix(url, "//") && !strings.HasPrefix(url, `/\`) {
		return url
	}
	return "/"
}

// failureError is the error a hosted frontend's document shows for a
// failure on a browser navigation (sendStatusPage's info): its status, the
// error object and the headers to keep. ok is false for a JSON error.
func (s *server) failureError(info *RequestInfo, f *failure) (status int, errObj *ordered.Object, headers [][2]string, ok bool) {
	var code, title, message, requestID string
	switch {
	case f.http != nil:
		status = f.http.status
		shown, hasShown := f.http.ShownMessage()
		title, message = DescribeStatus(status, shown, hasShown)
		code = itoa(status)
		if status >= 500 {
			requestID = info.ID
		}
		headers = f.http.headers
	case f.badRequest:
		status, code, title = 400, "400", "Bad request"
		message = "The address of this page isn't valid. Check the link and try again."
	case f.json != nil:
		return 0, nil, nil, false
	default:
		status, code, title, requestID = 500, "500", "Something went wrong", info.ID
		message = "The server hit an unexpected error. Please try again in a moment."
		if s.config.Debug {
			message = f.internal
		}
	}
	errObj = ordered.New("status", status, "code", code, "title", title, "message", message, "requestId", requestID, "path", info.Path)
	return status, errObj, headers, true
}

func (s *server) renderFailure(info *RequestInfo, r *http.Request, f *failure) *response {
	// A hosted frontend shows errors on browser navigations with its own
	// error page (its document with the error embedded).
	if s.frontend != nil && info.WantsHTML {
		if status, errObj, headers, ok := s.failureError(info, f); ok {
			if res := s.hostedDocument(r, info, errObj); res != nil {
				switch {
				case f.http != nil && status >= 500:
					s.logFailure(info, f.http.Error())
				case f.http == nil && !f.badRequest:
					s.logFailure(info, f.internal)
				}
				res.status = status
				for _, h := range headers {
					setIfAbsent(res.header, h[0], h[1])
				}
				return res
			}
		}
	}
	switch {
	case f.http != nil:
		e := f.http
		status := e.status
		if status >= 500 {
			s.logFailure(info, e.Error())
		}
		shown, hasShown := e.ShownMessage()
		var res *response
		if info.WantsHTML {
			title, message := DescribeStatus(status, shown, hasShown)
			page := NewStatusPage(title, message)
			page.Tone = ToneError
			if status == 404 {
				page.Tone = ToneNotFound
			}
			page.Code = itoa(status)
			if status >= 500 {
				page.RequestID = info.ID
			}
			res = s.statusPage(info, status, page)
		} else {
			title, _ := DescribeStatus(status, "", false)
			if hasShown {
				title = shown
			}
			res = jsonResponse(status, ordered.New("error", title))
		}
		// Set before the page in Node, so the page's own Content-Type and
		// Cache-Control win.
		for _, h := range e.headers {
			setIfAbsent(res.header, h[0], h[1])
		}
		return res
	case f.badRequest:
		if info.WantsHTML {
			page := NewStatusPage("Bad request", "The address of this page isn't valid. Check the link and try again.")
			page.Code = "400"
			return s.statusPage(info, 400, page)
		}
		return jsonResponse(400, ordered.New("error", "Bad request"))
	case f.json != nil:
		return jsonResponse(f.json.Status, f.json.Body)
	}
	s.logFailure(info, f.internal)
	if info.WantsHTML {
		message := "The server hit an unexpected error. Please try again in a moment."
		if s.config.Debug {
			message = f.internal
		}
		page := NewStatusPage("Something went wrong", message)
		page.Code = "500"
		page.RequestID = info.ID
		page.Actions = [][2]string{{"Try again", samePagePath(info.URL)}, {"Go home", "/"}}
		return s.statusPage(info, 500, page)
	}
	shown := f.internal
	if s.config.Production && !s.config.Debug {
		shown = "Internal server error"
	}
	if s.config.Debug && f.trace != nil {
		return jsonResponse(500, ordered.New("error", shown, "debug", f.trace.payload(f.internal)))
	}
	return jsonResponse(500, ordered.New("error", shown))
}

// serverRenderPage is a page with ssr: its document, with the page
// rendered into it by a page render worker, for a browser loading it (or a
// crawler). Client navigation's fetch gets the plain document, as does any
// request when the render fails. Never cached by a shared cache: it can
// hold the visitor's own data.
//
// The response streams (contract/pages/render.md): the worker sends the top
// of the document before it renders, and it goes out at once, so the
// browser fetches the stylesheets and scripts while the page waits for its
// data; then the page, and each {{#await}} block as it settles, each as it
// comes. The rest follows when the render is done, or the plain document
// from where the last part ended when it fails.
// pageLoader is what a page render worker's load calls: the app's own
// routes, in-process, as the visitor of r, and the shared assets.
func (s *server) pageLoader(r *http.Request, info *RequestInfo) pageLoad {
	return func(ctx context.Context, url string) (int, []byte) {
		if strings.HasPrefix(url, assetsPath) {
			data, _, err := s.pages.Asset(url, "")
			if err != nil || data == nil {
				return 404, nil
			}
			return 200, data
		}
		return s.inProcessGet(ctx, r, info, url, pageVisitorHeaders)
	}
}

// pageOrigin is the origin a page renders at.
func (s *server) pageOrigin(r *http.Request) string {
	scheme := "http"
	if s.config.TrustProxy && r.Header.Get("X-Forwarded-Proto") == "https" {
		scheme = "https"
	}
	if r.Host == "" {
		return "http://localhost"
	}
	return scheme + "://" + r.Host
}

// navigationData answers GET /_tylix/nav?url=<path>
// (contract/pages/navigation-data.md): with ssr, the page at url rendered
// for this visitor, keeping only { page, loads }. Not a page: 404; no
// data: 204.
func (s *server) navigationData(info *RequestInfo, r *http.Request) *response {
	finish := func(res *response) *response {
		res.header.Set("Cache-Control", "private, no-cache")
		return res
	}
	notFound := func() *response { return finish(jsonResponse(404, ordered.New("error", "Not found"))) }
	search := ""
	if at := strings.IndexByte(info.URL, '?'); at >= 0 {
		search = info.URL[at:]
	}
	target := ""
	for _, q := range router.ParseQuery(search) {
		if q.Key == "url" && len(q.Values) > 0 {
			target = q.Values[0]
			break
		}
	}
	if !navigationTarget(target) {
		return finish(jsonResponse(400, ordered.New("error", "url must be a path on this site.")))
	}
	path, _, _ := strings.Cut(target, "?")
	// A redirect answers that URL first, as for a request.
	if _, _, ok := s.pages.RedirectFor(path, ""); ok {
		return notFound()
	}
	found, ok, err := s.pages.LocatePage(path, "")
	if err != nil || !ok || found.Status != 0 {
		return notFound()
	}
	page := found.Page
	// Server-Timing: page builds the document, render runs it with its
	// loads (as Node and Rust).
	started := time.Now()
	html := s.renderPage(page.File, page.Props, info)
	if html == nil {
		return notFound()
	}
	built := time.Now()
	out := s.pageRenderer.renderPage(r.Context(), target, s.pageOrigin(r), r.UserAgent(), r.Header.Get("Accept-Language"), localeCookie(r), html, s.pageLoader(r, info), nil)
	timing := serverTiming([]timingPhase{{"page", built.Sub(started)}, {"render", time.Since(built)}})
	plain := finish
	finish = func(res *response) *response {
		res = plain(res)
		res.header.Set("Server-Timing", timing)
		return res
	}
	if out.page {
		if data := payloadData(out.html); data != nil {
			return finish(jsonResponse(200, data))
		}
	}
	return finish(&response{status: 204, header: http.Header{}})
}

type timingPhase struct {
	name string
	dur  time.Duration
}

// serverTiming: page 12.3ms, render 40ms → "page;dur=12.3, render;dur=40.0".
func serverTiming(phases []timingPhase) string {
	parts := make([]string, len(phases))
	for i, p := range phases {
		parts[i] = fmt.Sprintf("%s;dur=%.1f", p.name, float64(p.dur.Microseconds())/1000)
	}
	return strings.Join(parts, ", ")
}

// navigationTarget: a /_tylix/nav url is a path on this site.
func navigationTarget(target string) bool {
	if !strings.HasPrefix(target, "/") || strings.HasPrefix(target, "//") {
		return false
	}
	for _, c := range target {
		if c == 92 || unicode.IsSpace(c) {
			return false
		}
	}
	return true
}

// payloadData is { page, loads } from a server-rendered document's payload
// (<script type="application/json" id="tylix-ssr">), or nil; as Node's payloadData.
func payloadData(html string) *ordered.Object {
	const mark = `<script type="application/json" id="tylix-ssr">`
	start := strings.Index(html, mark)
	if start < 0 {
		return nil
	}
	start += len(mark)
	end := strings.Index(html[start:], "</script>")
	if end < 0 {
		return nil
	}
	payload, err := ordered.DecodeObject([]byte(html[start : start+end]))
	if err != nil || payload == nil {
		return nil
	}
	pageName, _ := payload.Get("page")
	loads, _ := payload.Get("loads")
	if _, ok := loads.([]any); !ok {
		loads = []any{}
	}
	return ordered.New("page", pageName, "loads", loads)
}

func (s *server) serverRenderPage(html []byte, info *RequestInfo, r *http.Request) *response {
	page := func(body []byte) *response {
		res := htmlResponse(200, "text/html", body)
		res.header.Set("Cache-Control", "private, no-cache")
		return res
	}
	if navigationFetch(r) {
		return page(html)
	}
	if res := s.keptPage(html, info, r); res != nil {
		return res
	}
	if r.Method != http.MethodGet {
		return page(html)
	}
	load := s.pageLoader(r, info)
	origin := s.pageOrigin(r)
	type pagePart struct {
		head   []byte
		resume int
	}
	// The head, the page, at most 64 {{#await}} pieces (renderOnServer.js),
	// so the render never waits on a slow client.
	parts := make(chan pagePart, 72)
	outcomes := make(chan renderOutcome, 1)
	go func() {
		outcomes <- s.pageRenderer.renderPage(r.Context(), info.URL, origin, r.UserAgent(), r.Header.Get("Accept-Language"), localeCookie(r), html, load,
			func(head []byte, resume int) { parts <- pagePart{head, resume} })
	}()
	// What follows the top: the rendered rest, or the plain document from
	// resume on (the whole of it when nothing was sent yet).
	finish := func(out renderOutcome, resume int) []byte {
		if out.page {
			return []byte(out.html)
		}
		if out.err != "" && !out.quiet {
			s.log.Error("Server rendering of "+info.Path+" failed; the page renders in the browser instead: "+out.err, "requestId", info.ID)
		}
		return html[resume:]
	}
	var part *pagePart
	var out renderOutcome
	finished := false
	select {
	case p := <-parts:
		part = &p
	case out = <-outcomes:
		finished = true
		// A part is sent before renderPage returns.
		select {
		case p := <-parts:
			part = &p
		default:
		}
	}
	if part == nil {
		// A page whose required load failed answers with the app's error
		// page, as Abort would.
		if out.abort != 0 {
			var e *HTTPError
			if out.abortMessage != "" {
				e = Abort(out.abort, out.abortMessage)
			} else {
				e = Abort(out.abort)
			}
			return s.renderFailure(info, r, &failure{http: e})
		}
		return page(finish(out, 0))
	}
	res := page(nil)
	res.header.Set("X-Accel-Buffering", "no")
	res.stream = func(w http.ResponseWriter) {
		flusher := http.NewResponseController(w)
		resume := part.resume
		write := func(p pagePart) {
			_, _ = w.Write(p.head)
			_ = flusher.Flush()
			resume = p.resume
		}
		write(*part)
		for !finished {
			select {
			case p := <-parts:
				write(p)
			case out = <-outcomes:
				finished = true
			}
		}
		// Parts are sent before renderPage returns: any left are in the
		// channel.
		for {
			select {
			case p := <-parts:
				write(p)
				continue
			default:
			}
			break
		}
		_, _ = w.Write(finish(out, resume))
	}
	return res
}

// bundleAsset is a shared script file of a format 2 bundle
// (/_tylix/assets/...), compressed as the build did when the request
// accepts it. Its name carries a hash of its contents: cached for good.
func (s *server) bundleAsset(path string, h http.Header) *response {
	if s.pages == nil || !strings.HasPrefix(path, "/_tylix/assets/") {
		return nil
	}
	data, encoding, err := s.pages.Asset(path, h.Get("Accept-Encoding"))
	if err != nil || data == nil {
		return nil
	}
	res := htmlResponse(200, "text/javascript; charset=utf-8", data)
	res.header.Set("Cache-Control", "public, max-age=31536000, immutable")
	res.header.Set("Vary", "Accept-Encoding")
	if encoding != "" {
		res.header.Set("Content-Encoding", encoding)
	}
	res.header.Set("Content-Length", strconv.Itoa(len(data)))
	return res
}

func (s *server) pwaFile(path string) *response {
	if s.pages == nil || s.pages.Manifest().PWA == nil {
		return nil
	}
	pwa := s.pages.Manifest().PWA
	var file, contentType, cache string
	switch path {
	case "/manifest.webmanifest":
		file, contentType, cache = pwa.Manifest, "application/manifest+json; charset=utf-8", "no-cache"
		if s.config.Production {
			cache = "public, max-age=3600"
		}
	case pwa.WorkerURL:
		file, contentType, cache = pwa.Worker, "text/javascript; charset=utf-8", "no-cache, no-store, must-revalidate"
	case "/_tylix/offline":
		if pwa.Offline == "" {
			return nil
		}
		file, contentType = pwa.Offline, "text/html; charset=utf-8"
	default:
		return nil
	}
	data, err := s.pages.ReadFile(file)
	if err != nil || data == nil {
		return nil
	}
	res := htmlResponse(200, contentType, data)
	if cache != "" {
		res.header.Set("Cache-Control", cache)
	}
	if path == pwa.WorkerURL {
		res.header.Set("Service-Worker-Allowed", pwa.Scope)
	}
	return res
}

func (s *server) ready(ctx context.Context) *response {
	if s.load.draining.Load() {
		res := jsonResponse(503, ordered.New("status", "draining", "checks", ordered.New()))
		res.header.Set("Cache-Control", "no-store")
		return res
	}
	results := make([]*ordered.Object, len(s.checks))
	var wg sync.WaitGroup
	for i, c := range s.checks {
		wg.Add(1)
		go func() {
			defer wg.Done()
			started := time.Now()
			ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
			defer cancel()
			done := make(chan error, 1)
			go func() {
				defer func() {
					if p := recover(); p != nil {
						done <- fmt.Errorf("%v", p)
					}
				}()
				done <- c.check(ctx)
			}()
			var err error
			select {
			case err = <-done:
			case <-ctx.Done():
				err = errors.New("timed out after 2000ms")
			}
			ms := time.Since(started).Milliseconds()
			if err != nil {
				results[i] = ordered.New("ok", false, "ms", ms, "error", err.Error())
			} else {
				results[i] = ordered.New("ok", true, "ms", ms)
			}
		}()
	}
	wg.Wait()
	ok, checks := true, &ordered.Object{}
	for i, c := range s.checks {
		if v, _ := results[i].Get("ok"); v != true {
			ok = false
		}
		checks.Set(c.name, results[i])
	}
	status, word := 200, "ready"
	// No render worker up: pages still work, client-rendered, so the app
	// stays in rotation ("degraded", still 200).
	if s.renderer != nil {
		if workers, why := s.renderer.readiness(); why == "" {
			checks.Set("ssr", ordered.New("ok", true, "ms", 0, "workers", workers))
		} else {
			checks.Set("ssr", ordered.New("ok", false, "ms", 0, "error", why))
			word = "degraded"
		}
	}
	if !ok {
		status, word = 503, "unavailable"
	}
	res := jsonResponse(status, ordered.New("status", word, "checks", checks))
	res.header.Set("Cache-Control", "no-store")
	return res
}

// fallback is everything no app route took: PWA files, pages, /health and
// /ready, public/ files, then a 404 (the closest _not-found page, the
// app's 404 page or the built-in one for browsers; JSON for the rest).
func (s *server) fallback(info *RequestInfo, r *http.Request) *response {
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		if res := s.bundleAsset(info.Path, r.Header); res != nil {
			return res
		}
		if res := s.pwaFile(info.Path); res != nil {
			return res
		}
		// router.redirects (contract/router): before pages, the query string
		// kept.
		// /_tylix/nav: a page's data for client navigation, with ssr.
		if info.Path == "/_tylix/nav" && s.pages != nil && s.pageRenderer != nil {
			return s.navigationData(info, r)
		}
		if s.pages != nil {
			search := ""
			if at := strings.IndexByte(info.URL, '?'); at >= 0 {
				search = info.URL[at:]
			}
			if status, location, ok := s.pages.RedirectFor(info.Path, search); ok {
				return &response{status: status, header: http.Header{"Location": {location}}}
			}
		}
		if s.pages != nil {
			search := ""
			if at := strings.IndexByte(info.URL, '?'); at >= 0 {
				search = info.URL[at:]
			}
			found, ok, err := s.pages.LocatePage(info.Path, search)
			if err != nil {
				return failureResponse(&failure{badRequest: true})
			}
			// i18n.prefix: the URL with (or without) the locale.
			if ok && found.Status != 0 {
				return &response{status: found.Status, header: http.Header{"Location": {found.Location}}}
			}
			if page := found.Page; ok && page != nil {
				// The page's `permissions` block, on client navigation
				// (contract/pages/guards.md).
				if len(page.Permissions) > 0 && s.pages.Manifest().PermissionsEnforced && r.Header.Get("X-Tylix-Navigation") != "" {
					state, user := s.pageSession(r, info)
					if status, body, ok := pages.GuardCheck(state, user, page.Permissions, info.URL); !ok {
						res := jsonResponse(status, body)
						res.header.Set("Cache-Control", "no-store")
						return res
					}
				}
				if res := s.prerendered(page, info, r); res != nil {
					return res
				}
				html := s.renderPage(page.File, page.Props, info)
				if html == nil {
					return failureResponse(&failure{internal: "page " + page.File + " failed to render"})
				}
				if s.pageRenderer != nil {
					return s.serverRenderPage(html, info, r)
				}
				// The same for every visitor: compressed once.
				res := htmlResponse(200, "text/html", html)
				res.keepEncoded = true
				return res
			}
		}
		switch info.Path {
		case "/health":
			uptime := int64(math.Round(time.Since(s.started).Seconds()))
			res := jsonResponse(200, ordered.New("status", "ok", "uptime", uptime))
			res.header.Set("Cache-Control", "no-store")
			return res
		case "/ready":
			return s.ready(r.Context())
		case "/metrics":
			if s.config.Metrics {
				return s.metrics(info, r)
			}
		}
		if res := s.static.respond(s.assets, info, r, s.config.CompressMinBytes, s.config.Production); res != nil {
			return res
		}
		// router.redirects of a hosted frontend: after its files, before the
		// document, for any GET or HEAD (as Node).
		if s.frontend != nil && !strings.HasPrefix(info.Path, "/api/") {
			search := ""
			if at := strings.IndexByte(info.URL, '?'); at >= 0 {
				search = info.URL[at:]
			}
			if status, location, ok := s.frontend.RedirectFor(info.Path, search); ok {
				return &response{status: status, header: http.Header{"Location": {location}, "Cache-Control": {"no-store"}}}
			}
		}
		// A hosted frontend: every other browser navigation gets its
		// document, and its own router decides what to show.
		if s.frontend != nil && info.WantsHTML && !strings.HasPrefix(info.Path, "/api/") {
			return s.hostedDocument(r, info, nil)
		}
	}

	notFound := func() *StatusPage {
		page := NewStatusPage("Page not found", "The page you're looking for doesn't exist or has been moved.")
		page.Tone, page.Code = ToneNotFound, "404"
		return page
	}
	if info.WantsHTML && !strings.HasPrefix(info.Path, "/api/") {
		if s.pages != nil {
			if file, ok := s.pages.NotFoundFor(info.Path); ok {
				html := s.renderPage(file, nil, info)
				if html == nil {
					return failureResponse(&failure{internal: "page " + file + " failed to render"})
				}
				return htmlResponse(404, "text/html", html)
			}
			title, message := DescribeStatus(404, "", false)
			if html := s.appErrorPage(info, 404, NewStatusPage(title, message)); html != nil {
				return htmlResponse(404, "text/html", html)
			}
		}
		return htmlResponse(404, "text/html", []byte(notFound().Render()))
	}
	if info.WantsHTML {
		// A hosted frontend shows it as its own 404 page (the document
		// with the error), as for any error status.
		if s.frontend != nil {
			return failureResponse(&failure{http: NewHTTPError(404)})
		}
		return s.statusPage(info, 404, notFound())
	}
	return jsonResponse(404, ordered.New("error", "Not found"))
}

func (s *server) logRequest(info *RequestInfo, status int, elapsed time.Duration) {
	s.recorded.record(info, status, elapsed)
	if info.route != "" {
		info.span.SetName(info.Method + " " + info.route)
		info.span.Set("http.route", info.route)
	}
	info.span.Set("http.response.status_code", status)
	if status >= 500 {
		info.span.Fail(fmt.Errorf("HTTP %d", status))
	}
	ms := elapsed.Milliseconds()
	if s.config.SlowRequestMS > 0 && ms > s.config.SlowRequestMS {
		s.log.Warn("Slow request", "method", info.Method, "path", info.Path, "status", status, "ms", ms, "request_id", info.ID)
		return
	}
	if maintenanceExempt[info.Path] {
		return
	}
	if s.config.AccessLog == AccessLogAll || s.config.AccessLog == AccessLogAPI && strings.HasPrefix(info.Path, "/api/") {
		s.log.Info(fmt.Sprintf("%s %s %d %dms", info.Method, info.Path, status, ms), "request_id", info.ID)
	}
}

// Listener is a TCP listener for the app's server: it lets request targets
// Go's parser refuses reach the handler (see Handler). h must be the
// app's Handler.
func Listener(ln net.Listener, h http.Handler) net.Listener {
	s, ok := h.(*server)
	if !ok {
		return ln
	}
	if s.targetHeader == "" {
		s.targetHeader = newTargetHeader()
	}
	a, _ := ln.Addr().(*net.TCPAddr)
	return &rawTargetListener{Listener: ln, header: s.targetHeader, mapV4: a != nil && a.IP.To4() == nil && a.IP.IsUnspecified()}
}

// Serve listens on PORT (the next free one with AUTO_PORT) until ctx is
// done, then finishes the open requests. onListen gets the port bound.
func (a *App) Serve(ctx context.Context, onListen func(port int)) error {
	h, err := a.Handler()
	if err != nil {
		return err
	}
	config := a.config
	port, attempts := config.Port, 0
	var ln net.Listener
	for {
		ln, err = net.Listen("tcp", net.JoinHostPort(config.Host, strconv.Itoa(port)))
		if err == nil {
			break
		}
		inUse := errors.Is(err, syscall.EADDRINUSE)
		if inUse && config.AutoPort && port != 0 && attempts < config.PortAttempts {
			h.(*server).log.Warn(fmt.Sprintf("Port %d is already in use, trying %d...", port, port+1))
			attempts++
			port++
			continue
		}
		hint := ""
		if inUse && !config.AutoPort {
			hint = " Set AUTO_PORT=true to use the next free port, or change PORT."
		}
		return fmt.Errorf("port %d: %w.%s", port, err, hint)
	}
	srv := &http.Server{
		Handler:                      h,
		DisableGeneralOptionsHandler: true,
		// From a request's first byte; a connection waiting for its next
		// request has IdleTimeout.
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       config.KeepAliveTimeout,
		// net/http allows 4096 bytes more than it is told.
		MaxHeaderBytes: max(config.MaxHeaderBytes-4096, 1),
		ErrorLog:       slog.NewLogLogger(h.(*server).log.Handler(), slog.LevelWarn),
	}
	if onListen != nil {
		onListen(ln.Addr().(*net.TCPAddr).Port)
	}
	done := make(chan error, 1)
	go func() { done <- srv.Serve(Listener(ln, h)) }()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
	}
	// /ready answers 503 and responses close their connection from now on;
	// new connections are still accepted for SHUTDOWN_DELAY_MS, the time a
	// load balancer needs to notice.
	h.(*server).load.draining.Store(true)
	srv.SetKeepAlivesEnabled(false)
	time.Sleep(config.ShutdownDelay)
	shutdown, cancel := context.WithTimeout(context.Background(), config.ShutdownTimeout)
	defer cancel()
	err = srv.Shutdown(shutdown)
	trace.Flush()
	_ = a.Documents().Close()
	if a.renderer != nil {
		a.renderer.close()
	}
	return err
}

// Documents renders PDFs and Excel workbooks with the same renderer as
// Node (package documents), through a Node worker started the first time
// one is rendered: the app needs Node and node_modules/@tylix/cli next to
// it, or TYLIX_RENDERER (which `tylix dev` and `tylix start` set).
func (a *App) Documents() *documents.Renderer {
	if a.documents == nil {
		a.documents = documents.New(documents.Options{Dir: a.baseDir})
	}
	return a.documents
}

// The commands a Tylix binary takes (contract/describe).
var binaryCommands = []string{"queue:work", "schedule:work", "channels:work", "db:seed"}

// Args sets the command line Run reads (default: os.Args[1:]). Fixtures
// that take their own flags first pass the rest here.
func (a *App) Args(args []string) *App {
	a.args = args
	return a
}

// Run is the binary's main: with TYLIX_DESCRIBE=1 it prints the
// description and exits 0; with a command (queue:work, db:seed, ...) it
// runs it; otherwise it serves until SIGINT or SIGTERM, then finishes the
// open requests and returns. It exits 1 when the server can't start or a
// command fails, and 2 on an unknown command (contract/describe).
func (a *App) Run() {
	if os.Getenv("TYLIX_DESCRIBE") == "1" {
		out, err := ordered.Marshal(a.Describe())
		if err != nil {
			fmt.Fprintln(os.Stderr, "✘ Describing the routes:", err)
			os.Exit(1)
		}
		fmt.Println(string(out))
		os.Exit(0)
	}
	args := a.args
	if args == nil {
		args = os.Args[1:]
	}
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		code := a.runCommand(args[0], args[1:])
		_ = a.Documents().Close()
		os.Exit(code)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	mode := "development"
	if a.config.Production {
		mode = "production"
	}
	err := a.Serve(ctx, func(port int) {
		fmt.Printf("Tylix (Go) %s server listening on http://localhost:%d\n", mode, port)
	})
	if err != nil && !errors.Is(err, http.ErrServerClosed) {
		fmt.Fprintln(os.Stderr, "✘ Failed to start:", err)
		os.Exit(1)
	}
}

// localeCookie is the tylix_locale cookie (a page's setLocale()), for the
// render worker: letters, digits and "-" only, at most 35 characters.
func localeCookie(r *http.Request) string {
	c, err := r.Cookie("tylix_locale")
	if err != nil || c.Value == "" || len(c.Value) > 35 {
		return ""
	}
	for _, b := range []byte(c.Value) {
		if !(b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || b == '-') {
			return ""
		}
	}
	return c.Value
}
