// Paths match through @tylix/router's RouteTree (one per method), the
// matcher every Tylix backend shares (contract/router): a lookup walks the
// URL's segments instead of testing every route's pattern in turn. Exact
// paths ("/api/health") skip the tree entirely through a Map.
//
// When several routes match the same URL (say "/users/:id" and
// "/users/me"), the one registered first wins, as it always has.
//
// Each route's middleware chain is built once and reused, and rebuilt
// only when router.use() adds middleware.

import { RouteTree } from '@tylix/router/match'

// A final handler marked with this gets its params as written (still
// percent-encoded) instead of decoded: redirects pass them on unchanged,
// as every backend does (contract/router, "Redirects").
export const RAW_PARAMS = Symbol.for('tylix.rawParams')

const UPLOAD_MARK = Symbol.for('tylix.upload')
const GUARD_MARKS = [Symbol.for('tylix.requireAuth'), Symbol.for('tylix.permission')]

// upload() reads the files when it runs: behind it, a guard would refuse a
// request whose files are already on the disk.
function checkUploadOrder(method, pattern, handlers) {
  const upload = handlers.findIndex((fn) => fn?.[UPLOAD_MARK])
  if (upload === -1) return
  const guard = handlers.slice(upload + 1).some((fn) => GUARD_MARKS.some((mark) => fn?.[mark]))
  if (guard) {
    throw new Error(
      `${method} ${pattern}: upload() comes before the route's guard, so anyone could send files. Register the route in protectedRoutes(), or put the guard first: requireAuth(upload(...), secret).`,
    )
  }
}

function compose(fns) {
  if (fns.length === 1) {
    const [only] = fns
    return (req, res) => only(req, res, () => {})
  }
  return function (req, res) {
    let index = -1
    function dispatch(i) {
      if (i <= index) {
        return Promise.reject(new Error('next() called multiple times in one middleware chain'))
      }
      index = i
      const fn = fns[i]
      if (!fn) return Promise.resolve()
      try {
        return Promise.resolve(fn(req, res, () => dispatch(i + 1)))
      } catch (err) {
        return Promise.reject(err)
      }
    }
    return dispatch(0)
  }
}

export class Router {
  constructor() {
    this.routes = []
    this.middlewares = []
    // "GET /api/health" -> routes without parameters, by method and path.
    this.exact = new Map()
    // "GET" -> the RouteTree of that method's routes with parameters.
    this.trees = new Map()
    this.firstParamOrder = Infinity
    this.version = 0
  }

  // Global middleware, run before every route match, in registration
  // order. e.g. router.use(loggerMiddleware).
  use(fn) {
    this.middlewares.push(fn)
    this.version++ // chains built before this need rebuilding
    return this
  }

  register(method, pattern, ...handlers) {
    if (handlers.length === 0) {
      throw new Error(`Router.${method.toLowerCase()}("${pattern}") needs a handler`)
    }
    checkUploadOrder(method.toUpperCase(), pattern, handlers)
    const segments = pattern.split('/')
    const keys = segments.filter((segment) => segment.startsWith(':')).map((segment) => segment.slice(1))
    const route = {
      method: method.toUpperCase(),
      pattern,
      keys,
      order: this.routes.length,
      routeMiddleware: handlers.slice(0, -1),
      finalHandler: handlers[handlers.length - 1],
      raw: handlers[handlers.length - 1]?.[RAW_PARAMS] === true,
      chain: null,
      chainVersion: -1,
    }
    this.routes.push(route)

    if (keys.length === 0) {
      const id = `${route.method} ${pattern}`
      if (!this.exact.has(id)) this.exact.set(id, route) // the first one wins
      return this
    }

    this.firstParamOrder = Math.min(this.firstParamOrder, route.order)
    let tree = this.trees.get(route.method)
    if (!tree) {
      tree = new RouteTree()
      this.trees.set(route.method, tree)
    }
    tree.add(pattern, route, route.order)
    return this
  }

  get(pattern, ...handlers) {
    return this.register('GET', pattern, ...handlers)
  }

  post(pattern, ...handlers) {
    return this.register('POST', pattern, ...handlers)
  }

  put(pattern, ...handlers) {
    return this.register('PUT', pattern, ...handlers)
  }

  patch(pattern, ...handlers) {
    return this.register('PATCH', pattern, ...handlers)
  }

  delete(pattern, ...handlers) {
    return this.register('DELETE', pattern, ...handlers)
  }

  chainOf(route) {
    if (route.chainVersion !== this.version) {
      route.chain = compose([...this.middlewares, ...route.routeMiddleware, route.finalHandler])
      route.chainVersion = this.version
    }
    return route.chain
  }

  match(method, url) {
    const queryAt = url.indexOf('?')
    const pathname = queryAt === -1 ? url : url.slice(0, queryAt)
    const upper = method.toUpperCase()

    const exact = this.exact.get(`${upper} ${pathname}`)
    let found = exact ? { route: exact, values: [] } : null

    // A parameterised route registered earlier can still win over the
    // exact one, so the tree is checked unless the exact route came before
    // every parameterised route.
    if (!exact || exact.order > this.firstParamOrder) {
      const viaTree = this.trees.get(upper)?.find(pathname)
      if (viaTree && (!found || viaTree.value.order < found.route.order)) found = { route: viaTree.value, values: viaTree.values }
    }
    if (!found) return null

    // decodeURIComponent throws URIError on a bad escape; Server.fail
    // turns that into a 400.
    const params = {}
    found.route.keys.forEach((key, i) => {
      params[key] = found.route.raw ? found.values[i] : decodeURIComponent(found.values[i])
    })
    return { handler: this.chainOf(found.route), params, route: found.route }
  }
}
