// Package tylix is the Tylix Go backend (rfcs/0002-go-and-java-backends.md):
// an app's routes, then its pages from the page bundle, public/ files, and
// the responses around them (error pages, 404s, security headers, request
// ids, body limits, JSON compression, maintenance mode), the way the Node
// server (@tylix/core's Server and `tylix start`) does them. The HTTP
// conformance module, contract/http, checks every response against Node's
// byte for byte.
//
//	func main() {
//		tylix.New().
//			Routes(func(r *tylix.Router) {
//				tylix.Get(r, "/api/posts/:id", show)
//			}).
//			Run()
//	}
//
//	func show(c *tylix.Ctx) (*Post, error) {
//		post, ok := find(c.Param("id"))
//		if !ok {
//			return nil, tylix.Abort(404)
//		}
//		return post, nil
//	}
//
// Handlers are plain functions returning a value (written as JSON exactly
// as JSON.stringify writes it, see package ordered) and an error: an
// *HTTPError keeps its status, anything else is a 500 whose details are
// logged, not shown. Browsers get the app's error pages, API clients JSON.
package tylix
