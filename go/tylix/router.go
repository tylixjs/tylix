package tylix

import (
	"errors"
	"fmt"
	"net/http"
	"reflect"
	"strings"

	"go.tylix.dev/pages"
	"go.tylix.dev/validate"
)

// Router holds an app's routes, written as in Node: /posts/:id. When
// several routes match a path, the one registered first wins, as in
// Node's router (register /posts/new before /posts/:id). Registering the
// same method and path twice panics at startup.
//
//	tylix.Get(r, "/api/posts/:id", show)
//	tylix.Post(r, "/api/posts", create).Use(requireAuth)
type Router struct {
	routes      []*Route
	middlewares []Middleware
}

// Route is a registered route.
type Route struct {
	Method     string
	Pattern    string
	parts      []string
	order      int
	middleware []Middleware
	handle     func(c *Ctx) (any, error)
	raw        http.Handler
	// The handler function, for where a returned error came from (APP_DEBUG).
	handler uintptr

	// For the description (api.go).
	responseType reflect.Type
	bodyType     reflect.Type
	validation   validate.Schema // a typed body's rules (PostJSON, ...)
	auth         bool
	permissions  []string
	untyped      bool

	upload *UploadRules // what a route with Upload accepts
}

// Next runs the rest of a middleware chain: the next middleware, and in
// the end the route's handler. It returns what they return.
type Next func() (any, error)

// Middleware runs around a route's handler, as (req, res, next) does in
// Node: call next to go on, or return without calling it to answer
// yourself (an error, or a value written as JSON).
//
//	func requireTeam(c *tylix.Ctx, next tylix.Next) (any, error) {
//		if c.Param("team") == "" {
//			return nil, tylix.Abort(404)
//		}
//		return next()
//	}
type Middleware func(c *Ctx, next Next) (any, error)

// Use adds middleware every route runs first, in the order added (Node's
// router.use). It applies to routes registered before it too.
func (r *Router) Use(mw ...Middleware) *Router {
	r.middlewares = append(r.middlewares, mw...)
	return r
}

// Use adds middleware this route runs after the router's, in the order
// added (the handlers before the last one in Node's router.get(path,
// ...handlers)).
func (rt *Route) Use(mw ...Middleware) *Route {
	rt.middleware = append(rt.middleware, mw...)
	return rt
}

var errNextTwice = errors.New("next() called multiple times in one middleware chain")

// run calls the route's middleware chain and handler.
func (r *Router) run(route *Route, c *Ctx) (any, error) {
	chain := make([]Middleware, 0, len(r.middlewares)+len(route.middleware))
	chain = append(append(chain, r.middlewares...), route.middleware...)
	index := -1
	var dispatch func(i int) (any, error)
	dispatch = func(i int) (any, error) {
		if i <= index {
			return nil, errNextTwice
		}
		index = i
		if i == len(chain) {
			// The guards let it through: now its files are read.
			if c.unread {
				if c.early = c.srv.readUpload(c, route.upload); c.early != nil {
					return nil, nil
				}
				c.unread = false
			}
			return route.handle(c)
		}
		return chain[i](c, func() (any, error) { return dispatch(i + 1) })
	}
	return dispatch(0)
}

// Handler is a route handler: the value it returns is the response body,
// written as JSON (see package ordered for the exact bytes).
type Handler[T any] func(c *Ctx) (T, error)

func (r *Router) add(method, pattern string, route *Route) *Route {
	if !strings.HasPrefix(pattern, "/") {
		panic(fmt.Sprintf("tylix: route %s %q must start with /", method, pattern))
	}
	for _, existing := range r.routes {
		if existing.Method == method && existing.Pattern == pattern {
			panic(fmt.Sprintf("tylix: route %s %s is registered twice", method, pattern))
		}
	}
	route.Method, route.Pattern, route.order = method, pattern, len(r.routes)
	route.parts = strings.Split(pattern, "/")
	r.routes = append(r.routes, route)
	return route
}

func handle[T any](r *Router, method, pattern string, h Handler[T]) *Route {
	return r.add(method, pattern, &Route{responseType: reflect.TypeFor[T](), handler: reflect.ValueOf(h).Pointer(), handle: func(c *Ctx) (any, error) {
		v, err := h(c)
		return v, err
	}})
}

// Get registers a GET route (HEAD requests use it too, unless a HEAD route
// matches).
func Get[T any](r *Router, pattern string, h Handler[T]) *Route {
	return handle(r, http.MethodGet, pattern, h)
}

// Post registers a POST route.
func Post[T any](r *Router, pattern string, h Handler[T]) *Route {
	return handle(r, http.MethodPost, pattern, h)
}

// Put registers a PUT route.
func Put[T any](r *Router, pattern string, h Handler[T]) *Route {
	return handle(r, http.MethodPut, pattern, h)
}

// Patch registers a PATCH route.
func Patch[T any](r *Router, pattern string, h Handler[T]) *Route {
	return handle(r, http.MethodPatch, pattern, h)
}

// Delete registers a DELETE route.
func Delete[T any](r *Router, pattern string, h Handler[T]) *Route {
	return handle(r, http.MethodDelete, pattern, h)
}

// Handle registers a plain net/http handler, for what the Tylix handlers
// don't cover. The server still adds its headers, request ids, body limit
// and maintenance mode around it; its response is outside the contract.
// Params are available from tylix.Params(r).
func (r *Router) Handle(method, pattern string, h http.Handler) *Route {
	return r.add(strings.ToUpper(method), pattern, &Route{raw: h})
}

// match is the route for a method and raw path with its params (still
// percent-encoded), or nil. A HEAD request without a HEAD route uses the
// GET one.
func (r *Router) match(method, path string) (*Route, [][2]string) {
	route, params := r.find(method, path)
	if route == nil && method == http.MethodHead {
		route, params = r.find(http.MethodGet, path)
	}
	return route, params
}

func (r *Router) find(method, path string) (*Route, [][2]string) {
	parts := strings.Split(path, "/")
	for _, route := range r.routes {
		if route.Method != method || len(route.parts) != len(parts) {
			continue
		}
		var found [][2]string
		ok := true
		for i, p := range route.parts {
			if name, isParam := strings.CutPrefix(p, ":"); isParam {
				// A parameter matches any non-empty segment.
				if parts[i] == "" {
					ok = false
					break
				}
				found = append(found, [2]string{name, parts[i]})
			} else if p != parts[i] {
				ok = false
				break
			}
		}
		if ok {
			return route, found
		}
	}
	return nil, nil
}

// decodeParams decodes route params as decodeURIComponent does.
func decodeParams(raw [][2]string) ([][2]string, error) {
	out := make([][2]string, len(raw))
	for i, p := range raw {
		v, err := pages.DecodeURIComponent(p[1])
		if err != nil {
			return nil, err
		}
		out[i] = [2]string{p[0], v}
	}
	return out, nil
}
