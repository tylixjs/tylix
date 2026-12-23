package tylix

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"sync"

	"go.tylix.dev/documents"
	"go.tylix.dev/ordered"
	"go.tylix.dev/pages"
)

// Ctx is one request, as a handler sees it.
type Ctx struct {
	// Request is the request. Its body has been read already: use Body
	// and RawBody.
	Request *http.Request
	// Info is what the server worked out about the request.
	Info    RequestInfo
	params  [][2]string
	query   *ordered.Object
	cookies *ordered.Object
	raw     []byte
	body    any
	status  int
	header  http.Header
	srv     *server
	user    *AuthUser
	// An upload (Route.Upload): its files, whether the body is still to be
	// read, where its deadline is set, and the answer when it was refused.
	files  []*UploadedFile
	unread bool
	writer http.ResponseWriter
	early  *response
	// ctx replaces the request's context: in a transaction, and in a job,
	// seeder or task (which have no Request).
	ctx context.Context
}

// Context is the request's context, cancelled when the client goes away
// (in a job, seeder or task: the worker's).
func (c *Ctx) Context() context.Context {
	if c.ctx != nil {
		return c.ctx
	}
	if c.Request == nil {
		return context.Background()
	}
	return c.Request.Context()
}

// Param is a route param, percent-decoded ("" when the route has none of
// that name).
func (c *Ctx) Param(name string) string {
	for _, p := range c.params {
		if p[0] == name {
			return p[1]
		}
	}
	return ""
}

// ParamInt64 is a route param as an integer, or a 404 error when it isn't
// one (a malformed id is a page that doesn't exist).
func (c *Ctx) ParamInt64(name string) (int64, error) {
	n, err := strconv.ParseInt(c.Param(name), 10, 64)
	if err != nil {
		return 0, Abort(404)
	}
	return n, nil
}

// Params are the route params in route order.
func (c *Ctx) Params() [][2]string { return c.params }

// Query is a query string value ("" when missing): req.query[name] in
// Node, so the last of repeated names wins.
func (c *Ctx) Query(name string) string {
	v, _ := c.query.String(name)
	return v
}

// QueryValues is the whole query string as Node's req.query: names in the
// order they first appear, each with its last value, decoded as
// URLSearchParams decodes them.
func (c *Ctx) QueryValues() *ordered.Object { return c.query }

// Cookie is a cookie's value, percent-decoded, and whether the request has
// it: req.cookies[name] in Node.
func (c *Ctx) Cookie(name string) (string, bool) {
	return c.cookies.String(name)
}

// Cookies is every cookie as Node's req.cookies.
func (c *Ctx) Cookies() *ordered.Object { return c.cookies }

// Body is the request body as JSON, like req.body in Node: the parsed
// value (*ordered.Object, []any, string, json.Number, bool or nil) for a
// JSON request, an empty *ordered.Object for an empty or non-JSON one.
// Invalid JSON never reaches a handler (the server answers 400).
func (c *Ctx) Body() any { return c.body }

// RawBody is the exact bytes the client sent (webhook signatures are
// computed over these). Empty without a body.
func (c *Ctx) RawBody() []byte { return c.raw }

// Status sets the response status (default 200).
func (c *Ctx) Status(status int) { c.status = status }

// Header is the response headers to send with the handler's value.
func (c *Ctx) Header() http.Header { return c.header }

// parseQuery is parseQuery in @tylix/core: URLSearchParams, then
// Object.fromEntries (the last value of a repeated name wins).
func parseQuery(target string) *ordered.Object {
	out := &ordered.Object{}
	_, query, ok := strings.Cut(target, "?")
	if !ok {
		return out
	}
	for _, pair := range strings.Split(query, "&") {
		if pair == "" {
			continue
		}
		name, value, _ := strings.Cut(pair, "=")
		out.Set(formDecode(name), formDecode(value))
	}
	return out
}

// parseCookies is parseCookies in @tylix/core: the last value of a name
// wins, and a value with a bad % escape is kept as sent.
func parseCookies(r *http.Request) *ordered.Object {
	out := &ordered.Object{}
	header := strings.Join(r.Header.Values("Cookie"), "; ")
	if header == "" {
		return out
	}
	for _, pair := range strings.Split(header, ";") {
		key, value, ok := strings.Cut(pair, "=")
		key = strings.TrimSpace(key)
		if !ok || key == "" {
			continue
		}
		value = strings.TrimSpace(value)
		if decoded, err := pages.DecodeURIComponent(value); err == nil {
			value = decoded
		} // else kept as sent, as in Node
		out.Set(key, value)
	}
	return out
}

// Documents renders PDFs and Excel workbooks (App.Documents):
//
//	pdf, err := c.Documents().PDF(c.Context(), map[string]any{"title": "Invoice", "content": content})
func (c *Ctx) Documents() *documents.Renderer {
	if c.srv == nil || c.srv.documents == nil {
		return fallbackDocuments()
	}
	return c.srv.documents
}

// For a Ctx made outside a server (tests): one renderer, never several.
var fallbackDocuments = sync.OnceValue(func() *documents.Renderer { return documents.New(documents.Options{}) })
