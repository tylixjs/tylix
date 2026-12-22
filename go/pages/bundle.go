package pages

import (
	"container/list"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"

	"go.tylix.dev/ordered"
	"go.tylix.dev/router"
)

// cacheBytes is how much page HTML a bundle keeps in memory (as `tylix
// start` does).
const cacheBytes = 64 << 20

// BundleErrorKind says what is wrong with a bundle.
type BundleErrorKind int

const (
	// ManifestError: the manifest isn't valid JSON or isn't a manifest.
	ManifestError BundleErrorKind = iota
	// VersionError: a format version this package doesn't read.
	VersionError
	// SlotError: a file has no props slot where the manifest says.
	SlotError
	// MissingError: a file the manifest names isn't in the bundle.
	MissingError
)

// BundleError is why a bundle can't be used. Its text tells the developer
// what to do, as the other backends' does.
type BundleError struct {
	Kind    BundleErrorKind
	Detail  string
	Version int
	File    string
	Offset  int
}

func (e *BundleError) Error() string {
	switch e.Kind {
	case VersionError:
		return fmt.Sprintf("the page bundle is format version %d, this server reads versions %d to %d", e.Version, MinBundleVersion, BundleVersion)
	case SlotError:
		return fmt.Sprintf(".tylix/pages/%s has no props slot at byte %d. Run `tylix build` again.", e.File, e.Offset)
	case MissingError:
		return fmt.Sprintf(".tylix/pages/%s is missing. Run `tylix build` again.", e.File)
	default:
		return fmt.Sprintf(".tylix/pages/manifest.json: %s. Run `tylix build` again.", e.Detail)
	}
}

type cached struct {
	name string
	html []byte
}

// Bundle is a page bundle, ready to serve. It is safe for concurrent use.
type Bundle struct {
	manifest  *Manifest
	routes    compiledRoutes
	redirects *router.Redirects
	notFound  []compiledNotFound
	dir       string
	pack      *Pack

	mu    sync.Mutex
	pages map[string]*list.Element
	order *list.List // least recently used first
	bytes int
}

// safeName is a bundle file name from the manifest as a path inside the
// bundle; names that would leave it are refused.
func safeName(name string) (string, bool) {
	if name == "" || strings.HasPrefix(name, "/") || strings.Contains(name, "\\") || strings.Contains(name, "\x00") {
		return "", false
	}
	for _, part := range strings.Split(name, "/") {
		if part == "" || part == "." || part == ".." {
			return "", false
		}
	}
	return filepath.FromSlash(path.Clean(name)), true
}

// FromDir reads .tylix/pages from disk. Every file's slot is checked now,
// so a broken bundle fails at startup, not on some later request.
func FromDir(dir string) (*Bundle, error) {
	text, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err != nil {
		return nil, err
	}
	m, err := parseManifest(text)
	if err != nil {
		return nil, err
	}
	for name, fe := range m.Files {
		rel, ok := safeName(name)
		if !ok {
			return nil, &BundleError{Kind: ManifestError, Detail: "bad file name " + strconv.Quote(name)}
		}
		f, err := os.Open(filepath.Join(dir, rel))
		if errors.Is(err, fs.ErrNotExist) {
			return nil, &BundleError{Kind: MissingError, File: name}
		}
		if err != nil {
			return nil, err
		}
		found := make([]byte, len(m.Slot))
		_, readErr := f.ReadAt(found, int64(fe.Slot))
		f.Close()
		if fe.Slot < 0 || readErr != nil || string(found) != m.Slot {
			return nil, &BundleError{Kind: SlotError, File: name, Offset: fe.Slot}
		}
	}
	for _, asset := range m.Assets {
		for _, name := range asset.Files() {
			rel, ok := safeName(name)
			if !ok {
				return nil, &BundleError{Kind: ManifestError, Detail: "bad file name " + strconv.Quote(name)}
			}
			if info, err := os.Stat(filepath.Join(dir, rel)); err != nil || !info.Mode().IsRegular() {
				return nil, &BundleError{Kind: MissingError, File: name}
			}
		}
	}
	for _, page := range m.Pages {
		for _, doc := range page.Prerendered {
			rel, ok := safeName(doc.File)
			if !ok {
				return nil, &BundleError{Kind: ManifestError, Detail: "bad file name " + strconv.Quote(doc.File)}
			}
			if info, err := os.Stat(filepath.Join(dir, rel)); err != nil || !info.Mode().IsRegular() {
				return nil, &BundleError{Kind: MissingError, File: doc.File}
			}
		}
	}
	return newBundle(m, dir, nil), nil
}

// FromPack reads the bundle in a pack: nil, nil when the pack has no pages.
func FromPack(p *Pack) (*Bundle, error) {
	text, err := p.Read("pages/manifest.json")
	if err != nil || text == nil {
		return nil, err
	}
	m, err := parseManifest(text)
	if err != nil {
		return nil, err
	}
	for name := range m.Files {
		if !p.Contains("pages/" + name) {
			return nil, &BundleError{Kind: MissingError, File: name}
		}
	}
	for _, asset := range m.Assets {
		for _, name := range asset.Files() {
			if !p.Contains("pages/" + name) {
				return nil, &BundleError{Kind: MissingError, File: name}
			}
		}
	}
	for _, page := range m.Pages {
		for _, doc := range page.Prerendered {
			if !p.Contains("pages/" + doc.File) {
				return nil, &BundleError{Kind: MissingError, File: doc.File}
			}
		}
	}
	return newBundle(m, "", p), nil
}

func newBundle(m *Manifest, dir string, p *Pack) *Bundle {
	return &Bundle{
		manifest:  m,
		routes:    compileRoutes(m.Pages),
		redirects: router.NewRedirects(m.Redirects),
		notFound:  compileNotFound(m.NotFound),
		dir:       dir,
		pack:      p,
		pages:     map[string]*list.Element{},
		order:     list.New(),
	}
}

// Manifest is the bundle's manifest. Don't change it.
func (b *Bundle) Manifest() *Manifest {
	return b.manifest
}

// MatchPage is the page for a request path (no query string): the first
// route that matches, with its params; nil when none does. ErrBadParam
// when a param has a bad % escape.
func (b *Bundle) MatchPage(path string) (*Match, error) {
	return matchPage(b.routes, path)
}

// LocatePage is the page for a request path with i18n.prefix
// (contract/router/README.md, "Locale prefixes"): the page and its
// locale, or a redirect (Status not 0). Without locale settings it is
// MatchPage. ok false: no page.
func (b *Bundle) LocatePage(path, search string) (res router.Localized[*Match], ok bool, err error) {
	var settings *router.LocalePrefix
	if lp := b.manifest.LocalePrefix; lp != nil && len(lp.Locales) > 0 {
		settings = lp
	}
	res, ok = router.MatchLocalized(settings, func(p string) (*Match, bool) {
		if err != nil {
			return nil, false
		}
		m, e := matchPage(b.routes, p)
		if e != nil {
			err = e
			return nil, true
		}
		return m, m != nil
	}, path, search)
	return res, ok, err
}

// RedirectFor is the redirect for a GET or HEAD request no app route took,
// checked before pages: its status and Location (the query string kept).
func (b *Bundle) RedirectFor(path, search string) (status int, location string, ok bool) {
	return b.redirects.Find(path, search)
}

// NotFoundFor is the closest _not-found page for a path, if any.
func (b *Bundle) NotFoundFor(path string) (string, bool) {
	return pickNotFound(b.notFound, path)
}

// ErrorPageFor is the error page for a status: errors/<status>, then
// errors/<N>xx.
func (b *Bundle) ErrorPageFor(status int) (string, bool) {
	s := strconv.Itoa(status)
	if file, ok := b.manifest.Errors[s]; ok {
		return file, true
	}
	file, ok := b.manifest.Errors[s[:1]+"xx"]
	return file, ok
}

// ReadFile is any file in the bundle as it is (the PWA files, say): nil,
// nil when there is no such file.
func (b *Bundle) ReadFile(name string) ([]byte, error) {
	if b.pack != nil {
		return b.pack.Read("pages/" + name)
	}
	rel, ok := safeName(name)
	if !ok {
		return nil, nil
	}
	data, err := os.ReadFile(filepath.Join(b.dir, rel))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	return data, err
}

// Asset is a shared script file by its URL path (/_tylix/assets/...), with
// the encoding it is in: brotli when acceptEncoding names br and the build
// made that copy, else gzip likewise, else as it is (""). nil, "", nil when
// the bundle has no such file.
func (b *Bundle) Asset(urlPath, acceptEncoding string) ([]byte, string, error) {
	entry, ok := b.manifest.Assets[urlPath]
	if !ok {
		return nil, "", nil
	}
	name, encoding := entry.File, ""
	switch {
	case entry.Br != "" && AcceptsEncoding(acceptEncoding, "br"):
		name, encoding = entry.Br, "br"
	case entry.Gzip != "" && AcceptsEncoding(acceptEncoding, "gzip"):
		name, encoding = entry.Gzip, "gzip"
	}
	data, err := b.ReadFile(name)
	return data, encoding, err
}

// AcceptsEncoding is /\bname\b/ on an Accept-Encoding header, the rule
// @tylix/core uses.
func AcceptsEncoding(acceptEncoding, name string) bool {
	word := func(c byte) bool {
		return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_'
	}
	for from := 0; ; {
		at := strings.Index(acceptEncoding[from:], name)
		if at < 0 {
			return false
		}
		at += from
		end := at + len(name)
		if (at == 0 || !word(acceptEncoding[at-1])) && (end == len(acceptEncoding) || !word(acceptEncoding[end])) {
			return true
		}
		from = at + 1
	}
}

func (b *Bundle) pageHTML(name string) ([]byte, error) {
	b.mu.Lock()
	if el, ok := b.pages[name]; ok {
		b.order.MoveToBack(el)
		html := el.Value.(*cached).html
		b.mu.Unlock()
		return html, nil
	}
	b.mu.Unlock()
	// A prerendered page has no slot.
	fe, ok := b.manifest.Files[name]
	if !ok && !strings.HasPrefix(name, "_prerendered/") {
		return nil, &BundleError{Kind: MissingError, File: name}
	}
	html, err := b.ReadFile(name)
	if err != nil {
		return nil, err
	}
	if html == nil {
		return nil, &BundleError{Kind: MissingError, File: name}
	}
	if ok && !hasSlot(html, fe.Slot, b.manifest.Slot) {
		return nil, &BundleError{Kind: SlotError, File: name, Offset: fe.Slot}
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if el, ok := b.pages[name]; ok { // read twice at once: keep one
		return el.Value.(*cached).html, nil
	}
	b.pages[name] = b.order.PushBack(&cached{name, html})
	b.bytes += len(html)
	// The least recently used pages go first; the newest one stays.
	for b.bytes > cacheBytes && b.order.Len() > 1 {
		old := b.order.Remove(b.order.Front()).(*cached)
		delete(b.pages, old.name)
		b.bytes -= len(old.html)
	}
	return html, nil
}

// Prerendered is a prerendered page (Match.Prerendered), as the build wrote
// it. Don't change it.
func (b *Bundle) Prerendered(file string) ([]byte, error) {
	return b.pageHTML(file)
}

// Render is the page file with props in its slot: byte for byte the page
// the compiler makes for those props. nil props are {}.
func (b *Bundle) Render(file string, props *ordered.Object) ([]byte, error) {
	html, err := b.pageHTML(file)
	if err != nil {
		return nil, err
	}
	at := b.manifest.Files[file].Slot
	serialized := SerializeProps(props)
	out := make([]byte, 0, len(html)+len(serialized))
	out = append(out, html[:at]...)
	out = append(out, serialized...)
	return append(out, html[at+len(b.manifest.Slot):]...), nil
}
