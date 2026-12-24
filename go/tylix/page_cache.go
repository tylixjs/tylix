package tylix

// The page cache (contract/pages/README.md, "Page cache"): with a route
// rule `cache: { server: '30s', stale: '5m' }`, a server-rendered page is
// rendered once and kept in the app's store, so every worker and server
// answers it. As packages/cli/src/server/pageCache.js does.
//
// Kept pages are the same for everybody, so they are rendered as nobody:
// the page's loads carry no cookies, no Authorization and no user agent,
// and its language is only the locale that was picked for the visitor. A
// request with a login never reads or writes the cache.

import (
	"bytes"
	lru "container/list"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"go.tylix.dev/ordered"
	"go.tylix.dev/pages"
	"go.tylix.dev/router"
)

const (
	// A longer URL is rendered each time.
	maxCachedURL = 512
	// Bigger pages aren't kept.
	maxCachedHTML = 4 * 1024 * 1024
	cacheNameURL  = 150
	// What the pages this process keeps may take together. Every address has
	// a page of its own, and anybody can make up addresses (/posts?x=1,
	// /posts?x=2...): without an end to it they fill the store.
	maxKept = 256 * 1024 * 1024
	// For the entry around a page.
	perKeptPage = 1024
)

// keptPages is what this process has put in the store and is still there.
type keptPages struct {
	mu     sync.Mutex
	max    int
	size   int
	pages  map[string]keptPage
	swept  time.Time
	warned bool
}

type keptPage struct {
	size  int
	until time.Time
}

var kept = newKeptPages(maxKept)

func newKeptPages(max int) *keptPages {
	return &keptPages{max: max, pages: map[string]keptPage{}}
}

// hasRoom is whether another page may be kept under this name; full is true
// the first time there is no room.
func (k *keptPages) hasRoom(name string, now time.Time) (room, full bool) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if _, there := k.pages[name]; there || k.size < k.max {
		return true, false
	}
	if now.Sub(k.swept) >= time.Second {
		k.swept = now
		for name, page := range k.pages {
			if !page.until.After(now) {
				delete(k.pages, name)
				k.size -= page.size
			}
		}
	}
	if k.size < k.max {
		return true, false
	}
	full = !k.warned
	k.warned = true
	return false, full
}

func (k *keptPages) add(name string, length int, until time.Time) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.size += length + perKeptPage - k.pages[name].size
	k.pages[name] = keptPage{length + perKeptPage, until}
}

// pageCacheRule is the route rule for this request's page when it may be
// answered from the cache, else nil. In production only: in development a
// page shows the data as it is now.
func (s *server) pageCacheRule(r *http.Request, info *RequestInfo) *router.ServerCache {
	if !s.config.Production || s.services == nil || s.services.cache == nil {
		return nil
	}
	rule := s.rules.Find(r.Method, info.Path).ServerCache
	if rule == nil || !mayCachePage(r, info.URL) {
		return nil
	}
	return rule
}

// mayCachePage is whether a request's page may come from the cache: no
// login.
func mayCachePage(r *http.Request, url string) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return false
	}
	if len(url) > maxCachedURL || r.Header.Get("Authorization") != "" {
		return false
	}
	for _, line := range r.Header.Values("Cookie") {
		for _, pair := range strings.Split(line, ";") {
			name, value, _ := strings.Cut(strings.TrimSpace(pair), "=")
			if (name == "tylix_access_token" || name == "tylix_refresh_token") && value != "" {
				return false
			}
		}
	}
	return true
}

// pageCacheName is page:<path and query>:<hash>, so Clear("page:/posts")
// drops the pages below /posts. The hash holds the document before it was
// rendered: a new build never answers an old page.
func pageCacheName(url, origin, locale string, source []byte, build string) string {
	shown := strings.Map(func(c rune) rune {
		if c > 0x20 && c < 0x7f {
			return c
		}
		return '?'
	}, url)
	if len(shown) > cacheNameURL {
		shown = shown[:cacheNameURL]
	}
	sum := sha256.Sum256(source)
	hash := sha256.Sum256([]byte(strings.Join([]string{"1", origin, url, locale, hex.EncodeToString(sum[:]), build}, "\n")))
	return "page:" + shown + ":" + hex.EncodeToString(hash[:16])
}

// cachedPage is the kept page and whether it was there already; ok is
// false when there is none: the request is then rendered as one without a
// rule. A store that fails never stops a page.
func (s *server) cachedPage(ctx context.Context, rule *router.ServerCache, name string, render func() (string, bool)) (html string, hit, ok bool) {
	by := newUUID()
	seconds := func(ms int64) time.Duration { return time.Duration((ms+999)/1000) * time.Second }
	// Other requests may wait for this render: it goes on when this
	// client leaves.
	value, err := s.services.cache.RememberValueStale(context.WithoutCancel(ctx), name, seconds(rule.TTLMs), seconds(rule.StaleMs), func() (any, error) {
		room, full := kept.hasRoom(name, time.Now())
		if full {
			s.log.Warn("The page cache is full: pages that are not in it are rendered for each request, until older ones expire.")
		}
		if !room {
			return nil, nil
		}
		html, ok := render()
		if !ok || len(html) > maxCachedHTML {
			return nil, nil
		}
		kept.add(name, len(html), time.Now().Add(time.Duration(rule.TTLMs+rule.StaleMs)*time.Millisecond))
		return ordered.New("html", html, "by", by), nil
	})
	if err != nil {
		s.log.Warn("The page cache failed for " + name + ": " + err.Error())
		return "", false, false
	}
	page, isPage := value.(*ordered.Object)
	if !isPage || page == nil {
		return "", false, false
	}
	text, _ := page.Get("html")
	html, ok = text.(string)
	renderedBy, _ := page.Get("by")
	return html, renderedBy != by, ok
}

// keptResponse is a kept page's answer. Browsers ask again each time (the
// ETag answers 304), unless the rule has a Cache-Control of its own.
func keptResponse(contentType, html string, hit bool) *response {
	res := htmlResponse(200, contentType, []byte(html))
	res.header.Set("Cache-Control", "private, no-cache")
	if hit {
		res.header.Set("Cache-Status", "Tylix; hit")
	} else {
		res.header.Set("Cache-Status", "Tylix; fwd=miss")
	}
	res.keepEncoded = true
	return res
}

// prerendered is a page `tylix build` rendered, the same for everybody
// (contract/pages/README.md, "Prerendered pages"), when this request would
// get it rendered; else nil.
func (s *server) prerendered(page *pages.Match, info *RequestInfo, r *http.Request) *response {
	if s.pageRenderer == nil || len(page.Prerendered) == 0 || info.URL != page.Route || navigationFetch(r) {
		return nil
	}
	file := page.Prerendered[0].File
	if len(page.Prerendered) > 1 {
		var locales []string
		for _, doc := range page.Prerendered {
			locales = append(locales, doc.Locale)
		}
		locale := chooseLocale(locales, localeCookie(r), r.Header.Get("Accept-Language"))
		for _, doc := range page.Prerendered {
			if doc.Locale == locale {
				file = doc.File
				break
			}
		}
	}
	html, err := s.pages.Prerendered(file)
	if err != nil {
		s.log.Error("Prerendered page not sent: "+err.Error(), "requestId", info.ID)
		return nil
	}
	res := htmlResponse(200, "text/html", html)
	res.header.Set("Cache-Control", "private, no-cache")
	res.keepEncoded = true
	return res
}

// navigationFetch is a fetch, not a browser loading the page: client
// navigation's, which gets the plain document.
func navigationFetch(r *http.Request) bool {
	mode := r.Header.Get("Sec-Fetch-Mode")
	return r.Header.Get("X-Tylix-Navigation") != "" || (mode != "" && mode != "navigate")
}

// nobody is the request a kept page's loads are made for. It outlives the
// visitor's: a stale page is rendered after it was answered.
func nobody(r *http.Request, info *RequestInfo) (*http.Request, *RequestInfo) {
	req := r.Clone(context.WithoutCancel(r.Context()))
	req.Header, req.RemoteAddr = http.Header{}, "127.0.0.1:0"
	call := *info
	call.IP = "127.0.0.1"
	return req, &call
}

// watchedLoads is a page's load for a kept page, and whether one of its
// answers was 429 or 5xx: a page with a passing failure in it isn't kept.
func watchedLoads(load pageLoad) (pageLoad, *atomic.Bool) {
	failed := &atomic.Bool{}
	return func(ctx context.Context, url string) (int, []byte) {
		status, body := load(ctx, url)
		if status == http.StatusTooManyRequests || status >= 500 {
			failed.Store(true)
		}
		return status, body
	}, failed
}

// keptPage is a native page from the page cache, rendered as nobody when
// it isn't there; nil when this request has to be rendered for its
// visitor.
func (s *server) keptPage(html []byte, info *RequestInfo, r *http.Request) *response {
	rule := s.pageCacheRule(r, info)
	if rule == nil {
		return nil
	}
	origin := s.pageOrigin(r)
	locale := visitorLocale(html, localeCookie(r), r.Header.Get("Accept-Language"))
	req, call := nobody(r, info)
	load, failed := watchedLoads(s.pageLoader(req, call))
	page, hit, ok := s.cachedPage(r.Context(), rule, pageCacheName(info.URL, origin, locale, html, ""), func() (string, bool) {
		out := s.pageRenderer.renderPage(req.Context(), call.URL, origin, "", locale, locale, html, load, nil)
		return out.html, out.page && !failed.Load()
	})
	if !ok {
		return nil
	}
	return keptResponse("text/html", page, hit)
}

// keptDocument is a hosted frontend's document from the page cache, as
// keptPage: scripts are the globals of a visitor who isn't signed in.
func (s *server) keptDocument(r *http.Request, info *RequestInfo, session *ordered.Object, links string, scripts []Global) *response {
	rule := s.pageCacheRule(r, info)
	if rule == nil {
		return nil
	}
	f := s.frontend
	build := ""
	if f.Manifest.ServerBuild != nil {
		build = *f.Manifest.ServerBuild
	}
	req, call := nobody(r, info)
	load, failed := watchedLoads(func(ctx context.Context, url string) (int, []byte) { return s.inProcessGet(ctx, req, call, url, nil) })
	name := pageCacheName(info.URL, s.pageOrigin(r), "", f.Document(links, scripts), build)
	page, hit, ok := s.cachedPage(r.Context(), rule, name, func() (string, bool) {
		out := s.renderer.render(req.Context(), call.URL, session, nil, load)
		if !out.page || out.redirect != "" || out.status != http.StatusOK || failed.Load() {
			return "", false
		}
		globals := append(append([]Global{}, scripts...), Global{"SSR", "true"}, Global{"DATA", out.data})
		return string(f.RenderedDocument(links, globals, out.html, out.head)), true
	})
	if !ok {
		return nil
	}
	return keptResponse("text/html; charset=utf-8", page, hit)
}

// ---- the visitor's locale ----

var (
	htmlTag         = regexp.MustCompile(`(?i)<html(?:\s[^>]*)?>`)
	localesAttr     = regexp.MustCompile(`(?i)\sdata-tylix-locales="([^"]*)"`)
	localePrefix    = regexp.MustCompile(`(?i)\sdata-tylix-locale-prefix="(?:except-default|all)"`)
	localeName      = regexp.MustCompile(`^[A-Za-z0-9-]{1,35}$`)
	languageQuality = regexp.MustCompile(`^\s*q=([\d.]+)`)
)

func matchLocale(wanted string, locales []string) string {
	if wanted == "" {
		return ""
	}
	for _, l := range locales {
		if strings.EqualFold(l, wanted) {
			return l
		}
	}
	base, _, _ := strings.Cut(wanted, "-")
	for _, l := range locales {
		if strings.EqualFold(l, base) {
			return l
		}
	}
	for _, l := range locales {
		if b, _, _ := strings.Cut(l, "-"); strings.EqualFold(b, base) {
			return l
		}
	}
	return ""
}

// visitorLocale is the locale a document is rendered in for a visitor
// (visitorLocale in @tylix/compiler): their tylix_locale cookie, then
// Accept-Language by its q-values, then the default. "" when the document
// has no translations, or its URL names the locale.
func visitorLocale(document []byte, cookie, acceptLanguage string) string {
	head := document
	if end := bytes.Index(document, []byte("</head>")); end >= 0 {
		head = document[:end]
	}
	tag := htmlTag.Find(head)
	found := localesAttr.FindSubmatch(tag)
	if found == nil || localePrefix.Match(tag) {
		return ""
	}
	var locales []string
	for _, l := range strings.Fields(string(found[1])) {
		if localeName.MatchString(l) {
			locales = append(locales, l)
		}
	}
	if len(locales) == 0 {
		return ""
	}
	return chooseLocale(locales, cookie, acceptLanguage)
}

// chooseLocale is which of locales (the default first) a visitor gets.
func chooseLocale(locales []string, cookie, acceptLanguage string) string {
	if localeName.MatchString(cookie) {
		if l := matchLocale(cookie, locales); l != "" {
			return l
		}
	}
	type language struct {
		tag string
		q   float64
	}
	var wanted []language
	for _, part := range strings.Split(acceptLanguage, ",") {
		params := strings.Split(strings.TrimSpace(part), ";")
		tag, q := strings.TrimSpace(params[0]), 1.0
		for _, p := range params[1:] {
			if m := languageQuality.FindStringSubmatch(p); m != nil {
				parsed, err := strconv.ParseFloat(m[1], 64)
				if err != nil {
					parsed = 0
				}
				q = parsed
				break
			}
		}
		if localeName.MatchString(tag) && q > 0 {
			wanted = append(wanted, language{tag, q})
		}
	}
	sort.SliceStable(wanted, func(i, j int) bool { return wanted[i].q > wanted[j].q })
	for _, w := range wanted {
		if l := matchLocale(w.tag, locales); l != "" {
			return l
		}
	}
	return locales[0]
}

// ---- compressed copies ----

// encodedCopies keeps the compressed copies of pages sent again and again
// (response.keepEncoded: from the page cache, or the same for everybody),
// by the page's SHA-256 and the encoding, so each is compressed once. The
// least recently used go when they take more than encodedBytes.
type encodedCopies struct {
	mu     sync.Mutex
	copies map[string]*lru.Element
	order  lru.List
	bytes  int
}

type encodedCopy struct {
	key  string
	body []byte
}

const encodedBytes = 32 * 1024 * 1024

var pageCopies = newEncodedCopies()

func newEncodedCopies() *encodedCopies {
	return &encodedCopies{copies: map[string]*lru.Element{}}
}

func (e *encodedCopies) get(key string) []byte {
	e.mu.Lock()
	defer e.mu.Unlock()
	el := e.copies[key]
	if el == nil {
		return nil
	}
	e.order.MoveToFront(el)
	return el.Value.(encodedCopy).body
}

func (e *encodedCopies) keep(key string, body []byte) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.copies[key] != nil || len(body) > encodedBytes/8 {
		return
	}
	e.copies[key] = e.order.PushFront(encodedCopy{key, body})
	e.bytes += len(body)
	for e.bytes > encodedBytes {
		oldest := e.order.Remove(e.order.Back()).(encodedCopy)
		delete(e.copies, oldest.key)
		e.bytes -= len(oldest.body)
	}
}
