// @tylix/router/match: the one path matcher for Tylix. The rules are the
// contract in contract/router/README.md, pinned by contract/router/
// vectors.json; core's server Router, page routes and (in time) the
// browser all match through this file. Pure: no DOM, no Node APIs beyond
// URLSearchParams, no dependencies.
//
//   const matcher = createMatcher([
//     { id: 'posts.index', path: '/posts' },
//     { id: 'posts.$id', path: '/posts/:id' },
//   ])
//   matcher.match('/posts/7')            // { route, params: { id: '7' } }
//   matcher.match('/posts/%E0%A4%A')     // { route, params: null, error: 'bad-escape' }
//   matcher.match('/nope')               // null
//   matcher.href('posts.$id', { id: 7 }) // '/posts/7'
//
// The rules, in short:
// - A path is split on "/". Segments are compared raw (still
//   percent-encoded) and case-sensitively; nothing is normalized, so
//   "/posts/" and "//posts" are other paths than "/posts".
// - ":name" matches any non-empty segment. Everything else matches only
//   its own text.
// - Routes are an ordered list: of the routes that fit a path, the
//   earliest wins. Folder pages are ordered by rankPages().
// - Params are percent-decoded after matching. A bad escape in a matched
//   route's param is { error: 'bad-escape' } (servers answer 400); it
//   never falls through to a later route and never throws.

// ---- the tree ----
//
// Routes kept in a tree of segments, so a lookup walks the path's segments
// instead of trying every route: the cost grows with the path's length,
// not the number of routes. When several routes fit, the one with the
// lowest order wins, which is exactly "the earliest in the list".

function treeNode() {
  return { statics: new Map(), param: null, entry: null }
}

export class RouteTree {
  constructor() {
    this.root = treeNode()
    this.size = 0
  }

  // `order`: lower wins. Defaults to the order of insertion.
  add(pattern, value, order = this.size) {
    let node = this.root
    for (const segment of String(pattern).split('/')) {
      if (segment.startsWith(':')) {
        node.param ??= treeNode()
        node = node.param
      } else {
        let next = node.statics.get(segment)
        if (!next) {
          next = treeNode()
          node.statics.set(segment, next)
        }
        node = next
      }
    }
    // A second route of the same shape can never win against the first.
    if (!node.entry || order < node.entry.order) node.entry = { value, order }
    this.size++
    return this
  }

  // { value, values } for the lowest-order route that fits, where
  // `values` are its params' raw segments in pattern order; or null.
  find(pathname) {
    if (typeof pathname !== 'string') return null
    const found = findIn(this.root, pathname.split('/'), 0, [])
    return found ? { value: found.entry.value, values: found.values } : null
  }
}

function findIn(node, segments, i, captured) {
  if (i === segments.length) return node.entry ? { entry: node.entry, values: captured.slice() } : null
  let best = null
  const next = node.statics.get(segments[i])
  if (next) best = findIn(next, segments, i + 1, captured)
  // A param matches any non-empty segment.
  if (node.param && segments[i] !== '') {
    captured.push(segments[i])
    const viaParam = findIn(node.param, segments, i + 1, captured)
    captured.pop()
    if (viaParam && (!best || viaParam.entry.order < best.entry.order)) best = viaParam
  }
  return best
}

// ---- patterns ----

// The names of a pattern's params, in order: "/a/:x/b/:y" -> ["x", "y"].
export function paramNames(pattern) {
  return String(pattern)
    .split('/')
    .filter((s) => s.startsWith(':'))
    .map((s) => s.slice(1))
}

// { name: decoded } for raw segment values, or null when one has a bad
// percent escape.
export function decodeParams(names, values) {
  const params = {}
  for (let i = 0; i < names.length; i++) {
    try {
      params[names[i]] = decodeURIComponent(values[i])
    } catch {
      return null
    }
  }
  return params
}

// ---- the matcher ----

export class RouterError extends Error {
  constructor(problems) {
    super(`Invalid route table:\n${problems.map((p) => `  routes[${p.index}] ${p.message}`).join('\n')}`)
    this.name = 'RouterError'
    this.problems = problems
  }
}

// `routes`: [{ path, id?, ...anything }], earliest first. Problems that
// make a table wrong (validateRoutes, severity "error") throw a
// RouterError; unreachable routes are allowed, as folder apps have always
// allowed them (`tylix routes:check` reports them).
export function createMatcher(routes) {
  if (!Array.isArray(routes)) throw new TypeError('createMatcher(routes): routes must be an array')
  const errors = validateRoutes(routes).filter((p) => p.severity === 'error')
  if (errors.length) throw new RouterError(errors)

  const tree = new RouteTree()
  const byId = new Map()
  // Paths without params also go in a Map: a lookup that finds one there
  // skips the tree, unless a route with params comes before it.
  const exact = new Map()
  let firstParam = Infinity
  const compiled = routes.map((route, index) => {
    const entry = { route, names: paramNames(route.path), index }
    tree.add(route.path, entry, index)
    if (entry.names.length === 0) {
      if (!exact.has(route.path)) exact.set(route.path, entry)
    } else if (index < firstParam) {
      firstParam = index
    }
    if (route.id != null) byId.set(route.id, route)
    return entry
  })

  return {
    routes,
    // { route, params } | { route, params: null, error: 'bad-escape' } | null
    match(pathname) {
      const hit = exact.get(pathname)
      if (hit && hit.index < firstParam) return { route: hit.route, params: {} }
      const found = tree.find(pathname)
      if (!found) return null
      const { route, names } = found.value
      const params = decodeParams(names, found.values)
      return params ? { route, params } : { route, params: null, error: 'bad-escape' }
    },
    // A route ID or a "/pattern", with its params and an optional search.
    href(target, params = {}, search) {
      let pattern = target
      if (typeof target !== 'string' || !target.startsWith('/')) {
        const route = byId.get(target)
        if (!route) throw new Error(`href(): no route "${target}"`)
        pattern = route.path
      }
      return buildPath(pattern, params, search)
    },
    get size() {
      return compiled.length
    },
  }
}

// "/posts/:id" + { id: 7 } -> "/posts/7". Each param is percent-encoded
// (encodeURIComponent); a missing or empty one throws. `search` is an
// object (stringifyQuery) or a string with or without its "?".
export function buildPath(pattern, params = {}, search) {
  const missing = []
  const path = String(pattern)
    .split('/')
    .map((segment) => {
      if (!segment.startsWith(':')) return segment
      const name = segment.slice(1)
      const value = params?.[name]
      if (value === undefined || value === null || value === '') {
        missing.push(name)
        return ''
      }
      return encodeURIComponent(String(value))
    })
    .join('/')
  if (missing.length) throw new Error(`${pattern} needs ${missing.map((m) => `"${m}"`).join(', ')}`)
  if (search == null || search === '') return path
  if (typeof search === 'string') return path + (search.startsWith('?') ? search : `?${search}`)
  return path + stringifyQuery(search)
}

// ---- locations ----

// A request target or URL -> { pathname, search, hash, query }. "search"
// keeps its "?" and "hash" its "#" (empty when absent). Never throws.
export function parseLocation(target) {
  let rest = typeof target === 'string' ? target : ''
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*/.exec(rest)
  if (scheme) rest = rest.slice(scheme[0].length)
  let hash = ''
  const hashAt = rest.indexOf('#')
  if (hashAt !== -1) {
    hash = rest.slice(hashAt)
    rest = rest.slice(0, hashAt)
  }
  let search = ''
  const queryAt = rest.indexOf('?')
  if (queryAt !== -1) {
    search = rest.slice(queryAt)
    rest = rest.slice(0, queryAt)
  }
  if (search === '?') search = ''
  if (hash === '#') hash = ''
  return { pathname: rest === '' ? '/' : rest, search, hash, query: parseQuery(search) }
}

// "?a=1&b=2&b=3" -> { a: "1", b: ["2", "3"] }, as application/
// x-www-form-urlencoded reads it ("+" is a space, a bad escape stays as
// written). A key given more than once is a list, in order.
export function parseQuery(search) {
  const query = Object.create(null)
  if (typeof search !== 'string' || search === '' || search === '?') return query
  for (const [key, value] of new URLSearchParams(search.startsWith('?') ? search.slice(1) : search)) {
    const had = query[key]
    if (had === undefined) query[key] = value
    else if (Array.isArray(had)) had.push(value)
    else query[key] = [had, value]
  }
  return query
}

// { page: 2, tag: ["a", "b"], q: null } -> "?page=2&tag=a&tag=b". null and
// undefined are left out; "" when nothing is left.
export function stringifyQuery(query) {
  if (!query || typeof query !== 'object') return ''
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      for (const item of value) if (item !== undefined && item !== null) search.append(key, String(item))
    } else {
      search.append(key, String(value))
    }
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

// ---- folder pages ----
//
// A page file (relative to app/pages or app/views/pages, either slash) ->
// its route and route ID:
//   Index.tyx               /                 index
//   posts/Index.tyx         /posts            posts.index
//   posts/[id].tyx          /posts/:id        posts.$id
//   posts/[id]/Edit.tyx     /posts/:id/edit   posts.$id.edit
//   About.tyx               /about            about
// Static segments are lowercased; Home.tyx is /home (the CLI also serves
// it at "/").
const PAGE_EXTENSION = /\.(tyx|tsx|jsx|ts|js|vue|svelte)$/

function pageSegments(file) {
  const parts = String(file).replace(PAGE_EXTENSION, '').split(/[\\/]+/).filter(Boolean)
  return parts.map((segment, i) => {
    const param = /^\[(.+)\]$/.exec(segment)
    if (param) return { param: param[1] }
    return { text: segment.toLowerCase(), index: i === parts.length - 1 && segment === 'Index' }
  })
}

export function pageRoute(file) {
  const parts = pageSegments(file).filter((s) => !s.index)
  return '/' + parts.map((s) => (s.param !== undefined ? `:${s.param}` : s.text)).join('/')
}

export function pageRouteId(file) {
  return pageSegments(file)
    .map((s) => (s.param !== undefined ? `$${s.param}` : s.text))
    .join('.')
}

// Folder pages in discovery order -> the order they are matched in: fewer
// params first, so "/posts/new" wins over "/posts/:id"; the same number of
// params keeps discovery order (file names, sorted by UTF-16 code units,
// depth first). Stable; returns a new array.
export function rankPages(pages) {
  const count = (route) => paramNames(route.path).length
  return pages
    .map((route, i) => ({ route, i, n: count(route) }))
    .sort((a, b) => a.n - b.n || a.i - b.i)
    .map((r) => r.route)
}

// ---- validation ----
//
// [{ index, code, severity, message }]:
//   error    path-type        the path is not a string
//   error    path-absolute    the path doesn't start with "/"
//   error    empty-param      a ":" with no name
//   error    duplicate-param  a param name used twice in one path
//   error    duplicate-id     two routes with the same id
//   warning  unreachable      an earlier route matches every path this one does
export function validateRoutes(routes) {
  const problems = []
  const ids = new Map()
  // The routes so far, to find one that covers the next.
  const earlier = new RouteTree()
  routes.forEach((route, index) => {
    const add = (code, severity, message) => problems.push({ index, code, severity, message })
    const path = route?.path
    if (typeof path !== 'string') {
      add('path-type', 'error', 'has no path')
      return
    }
    if (!path.startsWith('/')) add('path-absolute', 'error', `path "${path}" must start with "/"`)
    const names = paramNames(path)
    if (names.some((n) => n === '')) add('empty-param', 'error', `path "${path}" has a ":" without a name`)
    const seen = new Set()
    for (const name of names) {
      if (name && seen.has(name)) add('duplicate-param', 'error', `path "${path}" uses the param "${name}" twice`)
      seen.add(name)
    }
    if (route.id != null) {
      if (ids.has(route.id)) add('duplicate-id', 'error', `id "${route.id}" is also routes[${ids.get(route.id)}]`)
      else ids.set(route.id, index)
    }
    const cover = coveringEntry(earlier.root, path.split('/'), 0)
    if (cover) {
      add('unreachable', 'warning', `path "${path}" can never match: routes[${cover.value}] ("${routes[cover.value].path}") comes first and matches every path it does`)
    }
    earlier.add(path, index, index)
  })
  return problems
}

// The earliest route in the tree that matches every path `segments` (a
// pattern) matches: a static segment is covered by the same static or by
// a param (unless it is empty, which no param takes); a param segment only
// by a param.
function coveringEntry(node, segments, i) {
  if (i === segments.length) return node.entry
  const segment = segments[i]
  const isParam = segment.startsWith(':')
  let best = null
  if (!isParam) {
    const next = node.statics.get(segment)
    if (next) best = coveringEntry(next, segments, i + 1)
  }
  if (node.param && (isParam || segment !== '')) {
    const viaParam = coveringEntry(node.param, segments, i + 1)
    if (viaParam && (!best || viaParam.order < best.order)) best = viaParam
  }
  return best
}
