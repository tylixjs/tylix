// The app as a graph: which page calls which API route, and where the
// route is written, whatever language the backend is in.
//
//   Node   router.get("/api/posts/:id", …) in app/, and the CRUD routes
//          app/Features/*/feature.json gives a controller
//   Rust   r.get("/api/posts/:id", show) in server/
//   Go     tylix.Get(r, "/api/posts/:id", show) in server/
//
// Everything is read as text; nothing in the project runs. Files are read
// again only when they change, so asking twice costs a directory walk.
import fs from 'node:fs'
import path from 'node:path'

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'target', 'vendor', '.tylix', 'public', 'storage', 'coverage', 'tmp'])
const SOURCE = /\.(tyx|[cm]?[jt]sx?|vue|svelte|rs|go)$/
const NOT_SOURCE = /\.d\.ts$|\.(test|spec)\.[cm]?[jt]sx?$|_test\.go$|\.generated\./
const MAX_BYTES = 1024 * 1024

const NODE_OR_RUST_ROUTE = /\b(?:\w*[rR]outer|r|app)\s*\.\s*(get|post|put|patch|delete)\s*\(\s*(["'`])(\/[^"'`\n]*)\2/g
const GO_ROUTE = /\btylix\.(Get|Post|Put|Patch|Delete)(?:JSON)?(?:\[[^\]]*\])?\(\s*\w+\s*,\s*(["`])(\/[^"`\n]*)\2/g

const CALLS = [
  // useApi("/api/posts", { method: "POST" })
  { re: /\b(useApi|getApi|postApi|putApi|deleteApi|fetch)\s*(?:<[^>()]*>)?\(\s*(["'`])(?=\/)/g, method: (m, after) => FIXED[m[1]] ?? /^\s*,\s*\{[^}]*?\bmethod\s*:\s*["'`](\w+)["'`]/.exec(after)?.[1].toUpperCase() ?? 'GET' },
  // load: posts: GET "/api/posts"
  { re: /\b(GET|POST|PUT|PATCH|DELETE)\s+(["'`])(?=\/)/g, method: (m) => m[1] },
  // signup.submit("/api/signup")
  { re: /\.(submit)\(\s*(["'`])(?=\/)/g, method: (m, after) => /^\s*,\s*\{[^}]*?\bmethod\s*:\s*["'`](\w+)["'`]/.exec(after)?.[1].toUpperCase() ?? 'POST' },
]
const FIXED = { getApi: 'GET', postApi: 'POST', putApi: 'PUT', deleteApi: 'DELETE' }
// form signup from POST /api/signup
const FORM_FROM = /^[ \t]*form\s+[\w$]+\s+from\s+(GET|POST|PUT|PATCH|DELETE)\s+(\/[^\s{]*)/gm

// The literal that starts at `i` (after its quote): { end, path }, each
// ${…} as "*", the query string left out.
function readPath(text, i, quote) {
  let out = ''
  let j = i
  while (j < text.length && text[j] !== quote && text[j] !== '\n') {
    if (quote === '`' && text[j] === '$' && text[j + 1] === '{') {
      let depth = 1
      j += 2
      while (j < text.length && depth > 0) {
        if (text[j] === '{') depth++
        else if (text[j] === '}') depth--
        j++
      }
      out += '*'
    } else out += text[j++]
  }
  return { end: j, path: normalize(out) }
}

const normalize = (p) => p.split(/[?#]/)[0].replace(/(.)\/+$/, '$1')

const commented = (text, offset) => /^\s*(\/\/|\*|\/\*|#)/.test(text.slice(text.lastIndexOf('\n', offset - 1) + 1, offset))

// API calls in a page, component, helper or hosted frontend file:
// [{ method, path, start, end }] (start/end: between the quotes).
export function callsIn(text) {
  const out = []
  for (const { re, method } of CALLS) {
    for (const m of text.matchAll(re)) {
      if (commented(text, m.index)) continue
      const start = m.index + m[0].length
      const { end, path: p } = readPath(text, start, m[2])
      out.push({ method: method(m, text.slice(end + 1, end + 300)), path: p, start, end })
    }
  }
  for (const m of text.matchAll(FORM_FROM)) {
    const start = m.index + m[0].length - m[2].length
    out.push({ method: m[1], path: normalize(m[2]), start, end: start + m[2].length })
  }
  return out.sort((a, b) => a.start - b.start)
}

// Routes a backend file registers: [{ method, path, start, end }].
export function routesIn(text, file) {
  const out = []
  const re = file.endsWith('.go') ? GO_ROUTE : NODE_OR_RUST_ROUTE
  for (const m of text.matchAll(re)) {
    if (commented(text, m.index)) continue
    const end = m.index + m[0].length - 1
    out.push({ method: m[1].toUpperCase(), path: normalize(m[3]), start: end - m[3].length, end })
  }
  return out
}

// How well a call fits a route: more literal segments win, -1 is no fit.
function fit(callPath, routePath) {
  const a = callPath.split('/')
  const b = routePath.split('/')
  let score = 0
  for (let i = 0; i < b.length; i++) {
    if (b[i].startsWith('*') || b[i].startsWith(':...') || /^:\w+\*$/.test(b[i])) return a.length > i ? score : -1
    if (a[i] === undefined) return -1
    if (b[i] === a[i]) score += 2
    else if (b[i].startsWith(':') && a[i] !== '') score += 1
    else if (a[i].includes('*') && new RegExp(`^${a[i].split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(b[i])) score += 1
    else return -1
  }
  return a.length === b.length ? score : -1
}

export function routeForCall(call, routes) {
  let best = null
  let bestScore = -1
  for (const r of routes) {
    if (r.method !== call.method) continue
    const s = fit(call.path, r.path)
    if (s > bestScore) {
      best = r
      bestScore = s
    }
  }
  return best
}

const isFrontend = (rel) => /^app\/(pages|views|useApi|components|capabilities|layouts)\//.test(rel) || /\.(tyx|vue|svelte|jsx|tsx)$/.test(rel)
const isBackend = (rel) => !isFrontend(rel) && (/^app\/.*\.[cm]?[jt]s$/.test(rel) || /^(server|plugins)\//.test(rel))

export function lineOf(text, offset) {
  let line = 0
  for (let i = text.indexOf('\n'); i !== -1 && i < offset; i = text.indexOf('\n', i + 1)) line++
  return line
}

// `diagnoseTyx` outlines the .tyx files; `openText(file)` gives unsaved
// text. `maxAge`: how long (ms) the list of files is trusted without
// looking at the disk again; invalidate() ends it early.
export function createProjectGraph(root, { diagnoseTyx, openText = () => null, maxAge = 2000 } = {}) {
  const cache = new Map() // file -> { key, entry }
  let listed = null // { at, files }
  let built = null // { stamp, graph }
  let version = 0

  function list() {
    if (listed && Date.now() - listed.at < maxAge) return listed.files
    const files = []
    const walk = (dir) => {
      let entries = []
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        const full = path.join(dir, e.name)
        if (e.isDirectory()) {
          if (!SKIP.has(e.name) && !e.name.startsWith('.')) walk(full)
        } else if (SOURCE.test(e.name) && !NOT_SOURCE.test(e.name)) files.push(full)
        else if (e.name === 'feature.json') files.push(full)
      }
    }
    for (const dir of ['app', 'server', 'plugins']) walk(path.join(root, dir))
    listed = { at: Date.now(), files }
    return files
  }

  function read(file) {
    const open = openText(file)
    const hit = cache.get(file)
    let key
    if (open !== null) {
      if (hit && hit.open === open) return hit.entry
    } else {
      let stat
      try {
        stat = fs.statSync(file)
      } catch {
        if (cache.delete(file)) version++
        return null
      }
      if (stat.size > MAX_BYTES) return null
      key = `${stat.mtimeMs}:${stat.size}`
      if (hit && hit.key === key) return hit.entry
    }
    let text = open
    if (text === null) {
      try {
        text = fs.readFileSync(file, 'utf-8')
      } catch {
        return null
      }
    }
    const entry = describe(file, text, hit?.entry)
    cache.set(file, { key, open, entry })
    version++
    return entry
  }

  function describe(file, text, previous) {
    const rel = path.relative(root, file).split(path.sep).join('/')
    const entry = { file, rel, text, kind: 'source', calls: [], routes: [] }
    if (file.endsWith('feature.json')) {
      try {
        entry.manifest = JSON.parse(text)
        entry.kind = 'feature'
      } catch {
        entry.kind = 'other'
      }
      return entry
    }
    if (file.endsWith('.tyx')) {
      const { kind, name, symbols, imports, diagnostics } = diagnoseTyx(text)
      // While it doesn't parse, the outline is the last good one.
      const keep = diagnostics.length > 0 && symbols.length === 0 && previous
      Object.assign(entry, { kind, name, symbols: keep ? previous.symbols : symbols, imports: imports.length || !keep ? imports : previous.imports })
      if (kind !== 'other') entry.calls = callsIn(text)
      return entry
    }
    if (isBackend(rel)) entry.routes = routesIn(text, file)
    else entry.calls = callsIn(text)
    return entry
  }

  // Reads what isn't read yet a few files at a time, so the first look at
  // a large app never holds up an answer.
  async function warm(isCancelled = () => false) {
    let since = Date.now()
    for (const f of list()) {
      if (isCancelled()) return
      read(f)
      if (Date.now() - since > 15) {
        await new Promise((resolve) => setImmediate(resolve))
        since = Date.now()
      }
    }
  }

  const entries = () => {
    const files = list()
    const out = []
    for (const f of files) {
      const e = read(f)
      if (e) out.push(e)
    }
    return out
  }

  // The CRUD routes of a feature.json, at the controller's methods
  // (registerFeatureRoutes in @tylix/core): not when a route file made by
  // make:feature has them.
  function featureRoutes(feature, all) {
    const { table, controller } = feature.manifest
    if (typeof table !== 'string' || typeof controller !== 'string') return []
    const own = all.find((e) => e.rel === `app/routes/${table}.ts` || e.rel === `app/routes/${table}.js`)
    if (own && (own.text.includes('// @tylix-feature') || ['index', 'store', 'show', 'update', 'destroy'].every((a) => own.text.includes(`controller.${a}(req, res)`)))) return []
    const at = all.find((e) => e.rel === `app/controllers/${controller}.ts` || e.rel === `app/controllers/${controller}.js`)
    const base = `/api/${table}`
    return [
      ['GET', base, 'index'],
      ['GET', `${base}/:id`, 'show'],
      ['POST', base, 'store'],
      ['PUT', `${base}/:id`, 'update'],
      ['DELETE', `${base}/:id`, 'destroy'],
    ].map(([method, p, action]) => {
      const m = at && (new RegExp(`^[ \\t]*(?:(?:public|override|async)\\s+)*${action}\\s*\\(`, 'm').exec(at.text) ?? new RegExp(`\\bclass\\s+${controller}\\b`).exec(at.text))
      const start = m ? m.index + m[0].length - m[0].trimStart().length : 0
      return { method, path: p, start, end: start, file: (at ?? feature).file, action: `${controller}.${action}`, feature: feature.manifest.name }
    })
  }

  // { files, features, routes, calls }: routes and calls with their file,
  // each call with its `route` (or null), each route with its `calls`.
  function graph() {
    const all = entries()
    const stamp = `${version}:${all.length}`
    if (built?.stamp === stamp) return built.graph
    const features = all.filter((e) => e.kind === 'feature')
    const routes = [
      ...all.flatMap((e) => e.routes.map((r) => ({ ...r, file: e.file }))),
      ...features.flatMap((f) => featureRoutes(f, all)),
    ].map((r) => ({ ...r, calls: [] }))
    const calls = []
    for (const e of all) {
      for (const c of e.calls) {
        const route = routeForCall(c, routes)
        const call = { ...c, file: e.file, route }
        if (route) route.calls.push(call)
        calls.push(call)
      }
    }
    built = { stamp, graph: { files: all, features, routes, calls } }
    return built.graph
  }

  return {
    root,
    graph,
    // The .tyx files that are Tylix.
    files: () => entries().filter((e) => e.kind === 'page' || e.kind === 'component' || e.kind === 'capability'),
    warm,
    // Every source file's path, without reading them.
    paths: list,
    // One file as it is now.
    entry: read,
    invalidate() {
      listed = null
    },
  }
}
