// Route rules: settings declared per route and applied by every backend
// (RT10, contract/router/README.md "Route rules").
//
//   router: {
//     rules: [
//       { path: '/api/uploads', methods: ['POST'], bodyLimit: '20mb', rateLimit: '10/m' },
//       { path: '/docs/**', cache: 'public, max-age=300' },
//       { path: '/api/auth/**', rateLimit: { max: 20, window: '1m' } },
//       { path: '/posts/**', cache: { server: '30s', stale: '5m' } },
//     ],
//   }
//
// A rule's `path` is a coverage pattern, as in frontend.protected:
// "/x" exactly, "/x/*" one segment below, "/x/**" /x and everything below,
// ":name" any one non-empty segment. Trailing slashes are ignored, so
// "/api/uploads/" can't step around a limit. For each setting, the first
// rule that matches and sets it wins.
//
// No imports: the CLI, core's Server and the tools all read it.

export const RULE_KEYS = ['path', 'methods', 'cache', 'rateLimit', 'bodyLimit']
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
const UNITS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }
const SIZES = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 }
// The most a rule may raise the body limit to: past this, a stream is the
// right tool, not a buffered body.
export const MAX_BODY_LIMIT = 1024 ** 3

// "20mb", "512kb", 1048576 -> bytes; null when it isn't a size.
export function parseSize(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null
  if (typeof value !== 'string') return null
  const m = /^\s*(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?\s*$/i.exec(value)
  if (!m) return null
  const bytes = Math.floor(Number(m[1]) * SIZES[(m[2] ?? 'b').toLowerCase()])
  return bytes > 0 && Number.isSafeInteger(bytes) ? bytes : null
}

// "10s", "1m", "2h", "1d", 60000 -> milliseconds; null otherwise.
export function parseWindow(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null
  if (typeof value !== 'string') return null
  const m = /^\s*(\d+)?\s*(s|m|h|d)\s*$/.exec(value)
  if (!m) return null
  const ms = Number(m[1] ?? 1) * UNITS[m[2]]
  return ms > 0 ? ms : null
}

// "20/m", "5/10s", { max: 20, window: '1m' } -> { max, windowMs }; null otherwise.
export function parseRate(value) {
  let max
  let windowMs
  if (typeof value === 'string') {
    const at = value.indexOf('/')
    if (at === -1) return null
    max = Number(value.slice(0, at).trim())
    windowMs = parseWindow(value.slice(at + 1))
  } else if (value && typeof value === 'object' && !Array.isArray(value)) {
    max = value.max
    windowMs = parseWindow(value.window ?? value.windowMs)
  } else {
    return null
  }
  if (!Number.isSafeInteger(max) || max < 1 || !windowMs) return null
  return { max, windowMs }
}

// { server: '30s', stale: '5m', control: 'private, no-cache' } -> what the
// rule sets: { serverCache: { ttlMs, staleMs }, cache }. null when it can't
// be used.
function parsePageCache(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  if (Object.keys(value).some((k) => !['server', 'stale', 'control'].includes(k))) return null
  const ttlMs = parseWindow(value.server)
  const staleMs = value.stale === undefined ? 0 : parseWindow(value.stale)
  if (!ttlMs || ttlMs < 1000 || staleMs === null) return null
  // The cache counts in whole seconds.
  const whole = (ms) => Math.ceil(ms / 1000) * 1000
  const out = { serverCache: { ttlMs: whole(ttlMs), staleMs: whole(staleMs) } }
  if (value.control !== undefined) {
    if (typeof value.control !== 'string' || !HEADER_VALUE.test(value.control)) return null
    out.cache = value.control.trim()
  }
  return out
}

// Header values: printable ASCII and spaces, no line breaks.
const HEADER_VALUE = /^[\x20-\x7e]+$/

function patternProblem(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) return 'rule-path'
  if (/[?#\s]/.test(path)) return 'rule-path'
  const segments = path.replace(/\/+$/, '').split('/').slice(1)
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i]
    if ((s === '*' || s === '**') && i !== segments.length - 1) return 'rule-path'
    if (s.includes('*') && s !== '*' && s !== '**') return 'rule-path'
    if (s === ':') return 'rule-path'
  }
  return null
}

// tylix.config's router.rules -> { rules, problems }. `rules` hold the
// valid ones, one per path, in order: { path, methods, cache, rateLimit:
// { max, windowMs }, bodyLimit, serverCache: { ttlMs, staleMs }, index },
// with `index` the position in the
// config (several paths share one). `problems`: [{ index, code, message }].
export function normalizeRouteRules(input) {
  const rules = []
  const problems = []
  if (input === undefined || input === null) return { rules, problems }
  if (!Array.isArray(input)) {
    problems.push({ index: -1, code: 'rules-type', message: 'router.rules must be a list of rules.' })
    return { rules, problems }
  }
  input.forEach((raw, index) => {
    const fail = (code, message) => problems.push({ index, code, message: `router.rules[${index}]: ${message}` })
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('rule-type', 'a rule is an object with a path.')
    const unknown = Object.keys(raw).filter((k) => !RULE_KEYS.includes(k))
    if (unknown.length) return fail('rule-key', `unknown key ${unknown.map((k) => `"${k}"`).join(', ')} (rules take ${RULE_KEYS.join(', ')}).`)
    const paths = Array.isArray(raw.path) ? raw.path : [raw.path]
    if (paths.length === 0) return fail('rule-path', 'no path.')
    for (const p of paths) if (patternProblem(p)) return fail('rule-path', `"${p}" is not a path pattern ("/x", "/x/:id", "/x/*" or "/x/**").`)

    let methods = null
    if (raw.methods !== undefined) {
      const list = Array.isArray(raw.methods) ? raw.methods : [raw.methods]
      methods = list.map((m) => String(m).toUpperCase())
      const bad = methods.find((m) => !METHODS.has(m))
      if (bad || methods.length === 0) return fail('rule-method', `"${bad ?? ''}" is not a method (${[...METHODS].join(', ')}).`)
      // HEAD is GET without a body: a GET rule covers it.
      if (methods.includes('GET') && !methods.includes('HEAD')) methods.push('HEAD')
    }

    const out = {}
    if (raw.cache !== undefined) {
      if (typeof raw.cache === 'string' && HEADER_VALUE.test(raw.cache)) {
        out.cache = raw.cache.trim()
      } else {
        const page = parsePageCache(raw.cache)
        if (!page) return fail('rule-cache', `cache is a Cache-Control value ("public, max-age=300"), or { server: "30s", stale: "5m" } to keep rendered pages on the server (at least 1s).`)
        Object.assign(out, page)
      }
    }
    if (raw.rateLimit !== undefined) {
      const rate = parseRate(raw.rateLimit)
      if (!rate) return fail('rule-rate', `rateLimit is "count/window" ("20/m", "5/10s") or { max, window }.`)
      out.rateLimit = rate
    }
    if (raw.bodyLimit !== undefined) {
      const bytes = parseSize(raw.bodyLimit)
      if (!bytes) return fail('rule-body', `bodyLimit is a size ("20mb", "512kb") or a number of bytes.`)
      if (bytes > MAX_BODY_LIMIT) return fail('rule-body', 'bodyLimit is at most 1gb.')
      out.bodyLimit = bytes
    }
    if (Object.keys(out).length === 0) return fail('rule-empty', 'the rule sets nothing (cache, rateLimit or bodyLimit).')
    for (const p of paths) rules.push({ path: p, methods, ...out, index })
  })
  return { rules, problems }
}

// Not /\/+$/, which is tried again at every "/" of a long row of them: the
// path of a request is anyone's to choose.
export function trimSlashes(path) {
  let end = path.length
  while (end > 1 && path[end - 1] === '/') end--
  return path.slice(0, end)
}

// Whether a coverage pattern takes this raw path (no query string).
export function rulePathMatches(pattern, rawPath) {
  const path = trimSlashes(rawPath)
  const p = trimSlashes(pattern)
  if (p.endsWith('/**') || p === '/**') {
    const base = p.slice(0, -3)
    return base === '' || path === base || path.startsWith(base + '/')
  }
  const want = p.split('/')
  const have = path.split('/')
  if (want.length !== have.length) return false
  return want.every((segment, i) => {
    if (segment === '*' || (segment.length > 1 && segment.startsWith(':'))) return have[i] !== ''
    return segment === have[i]
  })
}

// What the rules give this request: { cache, serverCache, rateLimit, bodyLimit }, each
// from the first rule that matches and sets it (absent when none does).
// `rateLimit` carries the rule's `index`: requests count per rule and
// client. `target` may carry a query string, which is ignored.
export function matchRouteRules(rules, method, target) {
  const out = {}
  if (!rules || rules.length === 0) return out
  const q = target.search(/[?#]/)
  const path = q === -1 ? target : target.slice(0, q)
  const verb = String(method).toUpperCase()
  for (const rule of rules) {
    if (rule.methods && !rule.methods.includes(verb)) continue
    if (!rulePathMatches(rule.path, path)) continue
    if (out.cache === undefined && rule.cache !== undefined) out.cache = rule.cache
    if (out.serverCache === undefined && rule.serverCache !== undefined) out.serverCache = rule.serverCache
    if (out.rateLimit === undefined && rule.rateLimit !== undefined) out.rateLimit = { ...rule.rateLimit, index: rule.index }
    if (out.bodyLimit === undefined && rule.bodyLimit !== undefined) out.bodyLimit = rule.bodyLimit
  }
  return out
}

// A Cache-Control value that lets a shared cache (a CDN, a proxy) keep the
// response, so one visitor's copy could reach another.
export function isSharedCache(value) {
  return /(^|,)\s*(public|s-maxage\s*=)/i.test(String(value ?? ''))
}

// Problems between rules and the app's routes, for routes:check:
//   pages: [{ path, guarded }], api: [{ method, path, auth }]
// `cache-public-guarded` (error): a shared-cache rule on a page or API route
// that needs a signed-in visitor. A route's own `:name` segments count as
// matching a rule's `:name`, `*` or the same text.
export function checkRuleCoverage(rules, { pages = [], api = [] } = {}) {
  const problems = []
  const seen = new Set()
  for (const rule of rules) {
    if (!isSharedCache(rule.cache)) continue
    const covers = (method, path) => (!rule.methods || rule.methods.includes(method)) && rulePathMatches(rule.path, path)
    for (const page of pages) {
      if (!page.guarded || !covers('GET', page.path)) continue
      const key = `${rule.index} ${page.path}`
      if (seen.has(key)) continue
      seen.add(key)
      problems.push({
        index: rule.index,
        code: 'cache-public-guarded',
        message: `router.rules[${rule.index}]: cache "${rule.cache}" lets a shared cache keep ${page.path}, which needs a signed-in visitor. Use "private, ..." or "no-store".`,
      })
    }
    for (const route of api) {
      if (!route.auth || (route.method !== 'GET' && route.method !== 'HEAD') || !covers(route.method, route.path)) continue
      const key = `${rule.index} ${route.path}`
      if (seen.has(key)) continue
      seen.add(key)
      problems.push({
        index: rule.index,
        code: 'cache-public-guarded',
        message: `router.rules[${rule.index}]: cache "${rule.cache}" lets a shared cache keep GET ${route.path}, which needs a signed-in visitor. Use "private, ..." or "no-store".`,
      })
    }
  }
  return problems
}

// .tylix/routes.json, which tylix build writes for the Rust and Go servers.
export const ROUTE_RULES_VERSION = 1
export function routeRulesFile(rules) {
  return {
    version: ROUTE_RULES_VERSION,
    // `index` is the rule's place in the config: requests count per index
    // and client, so the paths of one rule share a rate limit.
    rules: rules.map(({ path, methods, cache, serverCache, rateLimit, bodyLimit, index }) =>
      JSON.parse(JSON.stringify({ path, methods: methods ?? undefined, cache, serverCache, rateLimit, bodyLimit, index })),
    ),
  }
}
