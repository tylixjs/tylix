// Matcher benchmarks (docs/roadmap/ROUTER.md, section 10).
//
//   node bench/router/run.mjs                  Tylix only (matcher, core Router, naive)
//   node bench/router/run.mjs --core <file>    also an older core Router.js
//   cd bench/router && npm install && node run.mjs   adds find-my-way and
//                                              path-to-regexp when they install
//   node bench/router/run.mjs --app <dir>      a real app's page routes (app/pages),
//                                              every page's URL matched in turn
//   --sizes 100,1000,10000  --runs 7  --json
//   node --expose-gc bench/router/run.mjs      adds the heap each table holds
//
// Median of --runs, each timing enough lookups to take ~200 ms after a
// warm-up. Prints lookups per second (higher is better) per case:
//   static  a route without params       param   one param
//   deep    four segments, two params    miss    nothing matches
// Numbers vary ~10% run to run; compare within one run.

import { performance } from 'node:perf_hooks'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import fs from 'node:fs'
import { createMatcher, pageRoute, rankPages } from '../../packages/router/src/match.js'
import { Router } from '../../packages/core/src/router/Router.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name)
  return i === -1 ? fallback : process.argv[i + 1]
}
const sizes = arg('--sizes', '100,1000,10000').split(',').map(Number)
const runs = Number(arg('--runs', '7'))
const json = process.argv.includes('--json')

// N routes: a quarter of each shape, so lookups see a realistic mix.
function table(n) {
  const routes = []
  for (let i = 0; routes.length < n; i++) {
    routes.push(`/r${i}/about`, `/r${i}/posts/:id`, `/api/v1/r${i}/:team/members/:id`, `/r${i}/posts/:id/edit`)
  }
  return routes.slice(0, n)
}

function cases(n) {
  const mid = Math.floor(n / 8)
  return {
    static: `/r${mid}/about`,
    param: `/r${mid}/posts/42`,
    deep: `/api/v1/r${mid}/core/members/7`,
    miss: `/r${mid}/nothing/here`,
  }
}

function naive(routes) {
  const compiled = routes.map((p) => p.split('/'))
  return (pathname) => {
    const parts = pathname.split('/')
    for (let r = 0; r < compiled.length; r++) {
      const segs = compiled[r]
      if (segs.length !== parts.length) continue
      let ok = true
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i]
        if (s.charCodeAt(0) === 58 ? parts[i] === '' : s !== parts[i]) {
          ok = false
          break
        }
      }
      if (ok) return r
    }
    return null
  }
}

const implementations = {
  'tylix matcher': (routes) => {
    const m = createMatcher(routes.map((p) => ({ path: p })))
    return (p) => m.match(p)
  },
  'tylix core Router': (routes) => {
    const r = new Router()
    for (const p of routes) r.get(p, () => {})
    return (p) => r.match('GET', p)
  },
  'naive in order (Rust/Go pages)': naive,
}

const corePath = arg('--core', null)
if (corePath) {
  const { Router: Older } = await import(pathToFileURL(path.resolve(corePath)).href)
  implementations['core Router (--core)'] = (routes) => {
    const r = new Older()
    for (const p of routes) r.get(p, () => {})
    return (p) => r.match('GET', p)
  }
}
try {
  const { default: FindMyWay } = await import(path.join(here, 'node_modules', 'find-my-way', 'index.js'))
  implementations['find-my-way'] = (routes) => {
    const r = FindMyWay()
    for (const p of routes) r.on('GET', p, () => {})
    return (p) => r.find('GET', p)
  }
} catch {}
try {
  const { match } = await import(path.join(here, 'node_modules', 'path-to-regexp', 'dist', 'index.js'))
  implementations['path-to-regexp (in order)'] = (routes) => {
    const fns = routes.map((p) => match(p, { decode: decodeURIComponent }))
    return (p) => {
      for (const fn of fns) {
        const hit = fn(p)
        if (hit) return hit
      }
      return null
    }
  }
} catch {}

function opsPerSecond(lookup, input) {
  let sink = 0
  for (let i = 0; i < 2000; i++) if (lookup(input)) sink++
  let n = 1000
  for (;;) {
    const start = performance.now()
    for (let i = 0; i < n; i++) if (lookup(input)) sink++
    const ms = performance.now() - start
    if (ms > 200) return { ops: (n / ms) * 1000, sink }
    n *= 2
  }
}

// A real app's page routes, in the order the CLI matches them: files
// sorted by name, depth first, without components/, layouts, not-found and
// error pages; then rankPages.
function appRoutes(dir) {
  const pagesDir = path.join(dir, 'app', 'pages')
  const files = []
  const walk = (d) => {
    const entries = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const e of entries) {
      const full = path.join(d, e.name)
      if (e.isDirectory()) {
        if (e.name === 'components' || (d === pagesDir && e.name === 'errors')) continue
        walk(full)
      } else if (e.name.endsWith('.tyx') && e.name !== '_layout.tyx' && e.name !== '_not-found.tyx') {
        files.push(path.relative(pagesDir, full))
      }
    }
  }
  walk(pagesDir)
  return rankPages(files.map((f) => ({ path: pageRoute(f) }))).map((r) => r.path)
}

// Heap in use after a full collection (with --expose-gc), else null.
function heap() {
  if (typeof globalThis.gc !== 'function') return null
  globalThis.gc()
  globalThis.gc()
  return process.memoryUsage().heapUsed
}

const median = (xs) => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)]
const results = []
const appDir = arg('--app', null)
if (appDir) {
  const routes = appRoutes(appDir)
  // Every page's URL, params filled in, matched round-robin.
  const urls = routes.map((r) => r.split('/').map((s) => (s.startsWith(':') ? 'x7' : s)).join('/'))
  let i = 0
  console.log(`${appDir}: ${routes.length} page routes`)
  for (const [name, make] of Object.entries(implementations)) {
    if (name.startsWith('path-to-regexp') || name === 'find-my-way') continue
    const lookup = make(routes)
    const each = (p) => lookup(urls[i++ % urls.length] ?? p)
    results.push({ routes: routes.length, implementation: `${name} (app)`, buildMs: 0, static: 0, param: 0, deep: 0, miss: 0, all: Math.round(median(Array.from({ length: runs }, () => opsPerSecond(each, '/').ops))) })
  }
}
for (const n of appDir ? [] : sizes) {
  const routes = table(n)
  const inputs = cases(n)
  for (const [name, make] of Object.entries(implementations)) {
    const t0 = performance.now()
    const lookup = make(routes)
    const buildMs = performance.now() - t0
    const row = { routes: n, implementation: name, buildMs: Math.round(buildMs * 100) / 100 }
    // The heap one more table holds: the median of three, each kept alive
    // while the next is measured (the first build above warmed the code).
    if (heap() !== null) {
      const kept = []
      const deltas = []
      for (let k = 0; k < 3; k++) {
        const before = heap()
        kept.push(make(routes))
        deltas.push(heap() - before)
      }
      row.heapKB = Math.max(0, Math.round(median(deltas) / 1024))
      kept.length = 0
    }
    for (const [label, input] of Object.entries(inputs)) {
      row[label] = Math.round(median(Array.from({ length: runs }, () => opsPerSecond(lookup, input).ops)))
    }
    results.push(row)
  }
}

if (json) {
  console.log(JSON.stringify({ node: process.version, runs, results }, null, 2))
} else {
  console.log(`node ${process.version}, median of ${runs} runs, lookups per second\n`)
  const fmt = (v) => (v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : `${(v / 1e3).toFixed(0)}k`)
  console.log(['routes', 'implementation'.padEnd(32), 'static', 'param', 'deep', 'miss', 'build ms', 'heap KB'].join('\t'))
  for (const r of results) {
    if (r.all) {
      console.log(`${r.routes}\t${r.implementation.padEnd(32)}\tevery page URL: ${fmt(r.all)}`)
      continue
    }
    console.log([r.routes, r.implementation.padEnd(32), fmt(r.static), fmt(r.param), fmt(r.deep), fmt(r.miss), r.buildMs, r.heapKB ?? '-'].join('\t'))
  }
}
