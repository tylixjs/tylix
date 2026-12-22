// tylix routes [--pages | --api] [--json]
// tylix routes:check [--pages] [--format=pretty|json|github] [--compare]
// tylix routes:explain <url> [--pages]
// tylix routes:graph [--format=text|mermaid|dot]
// tylix routes:export [--pages | --table] [--out <file>]
//
// The app's routes as one table (contract/router/manifest.md): its pages
// (app/pages, the same on every backend) and its API routes (as the Node
// app registers them, or as a Rust or Go backend describes them with
// TYLIX_DESCRIBE). Pages are matched after API routes, first fit wins.
import fs from 'node:fs/promises'
import path from 'node:path'
import { detectLanguage } from '@tylix/shared'
import { createMatcher, createRedirects, parseLocation } from '@tylix/router/match'
import { tableFromPages } from '@tylix/router/table'
import { checkRuleCoverage, matchRouteRules, normalizeRouteRules, routeRulesFile } from '@tylix/router/rules'
import { localePrefixSettings, localizePath } from '@tylix/router/locales'
import { apiRouteEntries, apiRouteProblems, pageRouteTable, redirectProblems, resolveRedirects } from '../server/pageRoutes.js'
import { discoverPages, filePathToRoute, pickNotFound } from '../server/pageSources.js'

export const ROUTE_MANIFEST_VERSION = 1

function option(args, name) {
  const eq = args.find((a) => a.startsWith(`${name}=`))
  if (eq) return eq.slice(name.length + 1)
  const i = args.indexOf(name)
  return i === -1 ? undefined : args[i + 1]
}

async function project(baseDir) {
  const { loadEnv, loadConfig } = await import('@tylix/shared')
  await loadEnv(baseDir)
  const config = await loadConfig(baseDir, await detectLanguage(baseDir))
  return config
}

// { pages, api, problems }. api is null with { api: false }.
// The locale prefix settings for an app with i18n.prefix (its app/lang
// files), or null.
async function guardedLocales(baseDir, config) {
  try {
    const { loadTranslations } = await import('../server/i18n.js')
    const translations = loadTranslations(baseDir, config.i18n)
    return translations ? localePrefixSettings({ ...config.i18n, default: translations.default }, translations.locales) : null
  } catch {
    return null
  }
}

export async function collectRoutes(baseDir, { api = true, config } = {}) {
  config ??= await project(baseDir)
  const { withRouteRules } = await import('../server/routeRules.js')
  const table = await pageRouteTable(baseDir, { language: withRouteRules(config.compiler, baseDir) })
  let apiRoutes = null
  const problems = [...table.problems]
  // A hosted frontend on the Tylix router: its pages (app/views/pages) too.
  const { hostedPageTable, usesTylixRouter } = await import('../frontend/hostedPages.js')
  if (usesTylixRouter(config)) {
    const hosted = await hostedPageTable(baseDir)
    table.routes = [...table.routes, ...hosted.pages.map(hostedRoute)]
    for (const p of hosted.problems) problems.push({ code: 'page-error', severity: 'error', message: p.message, file: `app/views/pages/${p.file}`, line: 1, column: 1 })
  }
  if (api) {
    const { routesApp } = await import('./routesTypes.js')
    const app = await routesApp(baseDir, config)
    try {
      apiRoutes = apiRouteEntries(app.routes)
      for (const r of app.refusedRoutes ?? []) {
        problems.push({ code: 'plugin-protected', severity: 'error', message: `plugin ${r.plugin ?? ''} route ${r.method} ${r.pattern} is not served: ${r.reason}`, file: null, line: null, column: null })
      }
    } finally {
      await app.close()
    }
    problems.push(...apiRouteProblems(apiRoutes, table.routes))
  }
  // router.redirects: after API routes, before pages.
  const resolved = resolveRedirects(config.router?.redirects, table.routes)
  const at = await configLocator(baseDir)
  for (const p of resolved.problems) problems.push({ ...p, ...at(config.router?.redirects?.[p.index]?.from) })
  problems.push(...redirectProblems(resolved.redirects, table.routes, apiRoutes ?? []))
  const redirects = resolved.redirects.map((r) => ({ type: 'redirect', method: 'GET', ...r }))
  // router.rules: Cache-Control, rate limits and body limits per route.
  const ruleSet = normalizeRouteRules(config.router?.rules)
  const rulePath = (index) => {
    const path = config.router?.rules?.[index]?.path
    return Array.isArray(path) ? path[0] : path
  }
  for (const p of ruleSet.problems) problems.push({ ...p, severity: 'error', ...at(rulePath(p.index)) })
  // With i18n.prefix a guarded page is also at /fr/..., which a rule can
  // cover too.
  const localized = config.i18n?.prefix ? await guardedLocales(baseDir, config) : null
  const coverage = checkRuleCoverage(ruleSet.rules, {
    pages: table.routes.flatMap((r) => {
      const guarded = r.permissions?.length > 0 || r.auth === true || r.meta?.auth === true
      const paths = guarded && localized ? [...new Set(localized.locales.map((l) => localizePath(localized, r.path, l)))] : [r.path]
      return paths.map((path) => ({ path, guarded }))
    }),
    api: (apiRoutes ?? []).map((r) => ({ method: r.method, path: r.path, auth: r.auth === true })),
  })
  for (const p of coverage) problems.push({ ...p, severity: 'error', ...at(rulePath(p.index)) })
  // meta offline on a page that needs a signed-in visitor.
  const { offlinePageRoutes } = await import('../server/pwa.js')
  problems.push(...offlinePageRoutes(table.routes).problems)
  return { pages: table.routes, api: apiRoutes, redirects, rules: ruleSet.rules, problems, config }
}

// A hosted page (app/views/pages) as a row of the route table.
function hostedRoute(page) {
  const meta = page.meta ?? {}
  return {
    id: page.id,
    path: page.path,
    params: [...page.path.matchAll(/:([A-Za-z_]\w*)/g)].map((m) => m[1]),
    page: page.file,
    source: `app/views/pages/${page.file}`,
    layouts: [],
    title: typeof meta.title === 'string' ? meta.title : null,
    meta,
    permissions: Array.isArray(meta.permissions) ? meta.permissions : [],
    auth: meta.auth === true,
    needs: [],
    prefetch: null,
    idFrom: 'file',
    ...(page.alias ? { alias: page.id } : {}),
  }
}

// Where a redirect is written in tylix.config: { file, line, column } of
// its `from` string, or the file alone.
async function configLocator(baseDir) {
  let file = null
  let lines = []
  for (const name of ['tylix.config.ts', 'tylix.config.js', 'tylix.config.mjs']) {
    const text = await fs.readFile(path.join(baseDir, name), 'utf8').catch(() => null)
    if (text !== null) {
      file = name
      lines = text.split('\n')
      break
    }
  }
  return (from) => {
    if (!file) return { file: null, line: null, column: null }
    if (typeof from === 'string') {
      for (const [i, line] of lines.entries()) {
        for (const quote of ['"', "'", '`']) {
          const col = line.indexOf(`${quote}${from}${quote}`)
          if (col !== -1) return { file, line: i + 1, column: col + 1 }
        }
      }
    }
    return { file, line: 1, column: 1 }
  }
}

// The route manifest (contract/router/manifest.md).
export function routeManifest({ pages, api, redirects, rules }) {
  return {
    version: ROUTE_MANIFEST_VERSION,
    pages: pages.map((r) => ({
      id: r.id,
      path: r.path,
      params: r.params,
      page: r.page,
      source: r.source,
      layouts: r.layouts,
      title: r.title,
      meta: r.meta,
      permissions: r.permissions,
      needs: r.needs,
      prefetch: r.prefetch,
      idFrom: r.idFrom,
      ...(r.alias ? { alias: r.alias } : {}),
    })),
    ...(redirects?.length ? { redirects: redirects.map((r) => ({ from: r.from, to: r.to, status: r.status, ...(r.target !== r.to ? { target: r.target } : {}) })) } : {}),
    ...(rules?.length ? { rules: routeRulesFile(rules).rules } : {}),
    ...(api ? { api: api.map(({ type, ...r }) => r) } : {}),
  }
}

// A page's guard is its `permissions` block; `needs` only waits for
// capabilities (a login page needs Auth too).
function pageAuth(r) {
  if (r.permissions.length) return r.permissions.join(',')
  return r.auth ? 'yes' : 'no'
}

function apiAuth(r) {
  if (r.permissions.length) return r.permissions.join(',')
  return r.auth ? 'yes' : 'no'
}

const API_SOURCE = { routes: 'app/routes', rust: 'server/ (Rust)', go: 'server/ (Go)' }

export function routeRows({ pages, api, redirects }) {
  const rows = []
  for (const r of api ?? []) rows.push(['api', r.method, r.path, '-', apiAuth(r), API_SOURCE[r.source] ?? r.source])
  for (const r of redirects ?? []) rows.push(['redirect', 'GET', r.from, `-> ${r.target}`, '-', `tylix.config (${r.status})`])
  for (const r of pages ?? []) rows.push(['page', 'GET', r.path, r.id, pageAuth(r), r.alias ? `${r.source} (also ${pages.find((p) => p.id === r.alias && !p.alias)?.path})` : r.source])
  return rows
}

export function formatTable(header, rows) {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)))
  const line = (cells) => cells.map((c, i) => (i === cells.length - 1 ? String(c) : String(c).padEnd(widths[i]))).join('  ').trimEnd()
  return [line(header), ...rows.map(line)].join('\n')
}

// tylix routes
export async function routes(args = []) {
  const baseDir = process.cwd()
  const onlyPages = args.includes('--pages')
  const onlyApi = args.includes('--api')
  const result = await collectRoutes(baseDir, { api: !onlyPages })
  const shown = { pages: onlyApi ? [] : result.pages, api: result.api, redirects: onlyApi ? [] : result.redirects, rules: result.rules }
  if (args.includes('--json')) {
    const manifest = routeManifest(shown)
    if (onlyApi) delete manifest.pages
    console.log(JSON.stringify(manifest, null, 2))
    return
  }
  const rows = routeRows(shown)
  if (rows.length === 0) {
    console.log('No routes.')
    return
  }
  console.log(formatTable(['TYPE', 'METHOD', 'PATH', 'ID', 'AUTH', 'SOURCE'], rows))
  const ruleCount = new Set(result.rules.map((r) => r.index)).size
  const counts = [onlyApi ? null : `${result.pages.length} page route(s)`, result.api ? `${result.api.length} API route(s)` : null, !onlyApi && result.redirects.length ? `${result.redirects.length} redirect(s)` : null, ruleCount ? `${ruleCount} route rule(s)` : null].filter(Boolean)
  console.log(`\n${counts.join(', ')}. API routes are matched first, then redirects, then pages, in this order.`)
  const errors = result.problems.filter((p) => p.severity === 'error').length
  const warnings = result.problems.length - errors
  if (result.problems.length) console.log(`${errors} error(s), ${warnings} warning(s): run "tylix routes:check".`)
}

function escapeGithub(text) {
  return String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
}

// ---- --compare ----
//
// "Classic" is how pages are served today: discoverPages' paths
// (filePathToRoute) matched by scanning the list in order, the way
// contract/pages specifies it and the Rust and Go servers do. "Router" is
// the table above matched by @tylix/router. They must agree on every
// route and on every sampled URL.

// contract/pages: same number of segments, statics equal, params non-empty.
export function fits(pattern, pathname) {
  const a = pattern.split('/')
  const b = pathname.split('/')
  if (a.length !== b.length) return false
  return a.every((seg, i) => (seg.startsWith(':') ? b[i].length > 0 : seg === b[i]))
}

// URLs to try: each route's own path with its params filled in by every
// static word seen at that position (and "x1"), plus a trailing slash and
// an upper-case variant, which must match nothing new.
export function sampleUrls(paths) {
  const words = new Map()
  for (const p of paths) p.split('/').forEach((seg, i) => {
    if (seg && !seg.startsWith(':')) {
      if (!words.has(i)) words.set(i, new Set())
      words.get(i).add(seg)
    }
  })
  const urls = new Set()
  for (const p of paths) {
    const segs = p.split('/')
    let variants = ['']
    for (let i = 1; i < segs.length; i++) {
      const choices = segs[i].startsWith(':') ? ['x1', ...(words.get(i) ?? [])].slice(0, 4) : [segs[i]]
      variants = variants.flatMap((v) => choices.map((c) => `${v}/${c}`)).slice(0, 32)
    }
    if (segs.length === 2 && segs[1] === '') variants = ['/']
    for (const v of variants) {
      urls.add(v)
      if (v !== '/') urls.add(`${v}/`)
      urls.add(v.toUpperCase())
    }
  }
  return [...urls]
}

export async function compareRoutes(baseDir, pages) {
  const pagesDir = path.join(baseDir, 'app', 'pages')
  const found = await discoverPages(pagesDir)
  const classic = found.pages.map(({ filePath, routePath }) => ({ file: path.relative(baseDir, filePath).split(path.sep).join('/'), path: routePath }))
  const differences = []
  if (classic.length !== pages.length) differences.push(`classic serves ${classic.length} page route(s), the router ${pages.length}`)
  classic.forEach((c, i) => {
    const r = pages[i]
    if (!r || r.source !== c.file || r.path !== c.path) differences.push(`route ${i + 1}: classic ${c.path} (${c.file}), router ${r ? `${r.path} (${r.source})` : 'nothing'}`)
    // A route table (router.routes) names its own paths.
    const derived = found.table ? c.path : filePathToRoute(pagesDir, path.join(baseDir, c.file))
    if (c.path !== '/' && derived !== c.path) differences.push(`${c.file}: classic path ${derived}, router ${c.path}`)
  })
  const matcher = createMatcher(pages.map((r) => ({ ...r, id: r.alias ? undefined : r.id })))
  const urls = sampleUrls([...new Set([...classic.map((c) => c.path), ...pages.map((r) => r.path)])])
  for (const url of urls) {
    const c = classic.find((route) => fits(route.path, url))
    const r = matcher.match(url)
    const left = c ? `${c.path} (${c.file})` : 'nothing'
    const right = r ? `${r.route.path} (${r.route.source})` : 'nothing'
    if (left !== right) differences.push(`${url}: classic ${left}, router ${right}`)
  }
  return { routes: classic.length, urls: urls.length, differences }
}

// tylix routes:check
export async function routesCheck(args = []) {
  const baseDir = process.cwd()
  const format = option(args, '--format') ?? 'pretty'
  if (!['pretty', 'json', 'github'].includes(format)) {
    console.error(`Unknown --format "${format}" (expected pretty, json or github)`)
    process.exitCode = 1
    return
  }
  const result = await collectRoutes(baseDir, { api: !args.includes('--pages') })
  const comparison = args.includes('--compare') ? await compareRoutes(baseDir, result.pages) : null
  const errors = result.problems.filter((p) => p.severity === 'error')
  const warnings = result.problems.filter((p) => p.severity !== 'error')

  if (format === 'json') {
    console.log(JSON.stringify({ problems: result.problems, ...(comparison ? { compare: comparison } : {}) }, null, 2))
  } else if (format === 'github') {
    for (const p of result.problems) {
      const at = p.file ? ` file=${p.file},line=${p.line},col=${p.column},` : ' '
      console.log(`::${p.severity === 'error' ? 'error' : 'warning'}${at}title=tylix routes ${p.code}::${escapeGithub(p.message)}`)
    }
    for (const d of comparison?.differences ?? []) console.log(`::error title=tylix routes compare::${escapeGithub(d)}`)
  } else {
    for (const p of result.problems) {
      const at = p.file ? `${p.file}:${p.line}:${p.column}: ` : ''
      console.log(`${p.severity === 'error' ? '✘' : '⚠'} ${at}${p.message} [${p.code}]`)
    }
    const counted = [`${result.pages.length} page route(s)`, result.api ? `${result.api.length} API route(s)` : null, result.redirects.length ? `${result.redirects.length} redirect(s)` : null].filter(Boolean).join(', ')
    if (result.problems.length === 0) console.log(`✔ ${counted}, no problems.`)
    else console.log(`\n${errors.length} error(s), ${warnings.length} warning(s) in ${counted}.`)
    if (comparison) {
      if (comparison.differences.length === 0) {
        console.log(`✔ Classic and router agree on ${comparison.routes} routes and ${comparison.urls} sampled URLs.`)
      } else {
        console.log(`\n✘ Classic and router disagree (${comparison.routes} routes, ${comparison.urls} sampled URLs):`)
        for (const d of comparison.differences) console.log(`  ${d}`)
      }
    }
  }
  if (errors.length > 0 || comparison?.differences.length) process.exitCode = 1
}

// What answers `url`, and why. Returns { url, pathname, matched, params,
// error, alsoFits, notFound }.
export async function explainRoute(baseDir, url, { pages, api, redirects = [], rules = [] }) {
  const { pathname, search } = parseLocation(url.startsWith('/') ? url : `/${url}`)
  const applied = matchRouteRules(rules, 'GET', pathname)
  const entries = [...(api ?? []).filter((r) => r.method === 'GET'), ...redirects.map((r) => ({ ...r, path: r.from })), ...pages]
  const matcher = createMatcher(entries.map((r) => ({ path: r.path, entry: r })))
  const hit = matcher.match(pathname)
  // A redirect passes its params on as written, so a bad escape is no error.
  const redirect = hit?.route.entry.type === 'redirect' ? createRedirects([hit.route.entry]).match(pathname, search) : null
  if (redirect) {
    hit.error = undefined
    const parts = pathname.split('/')
    hit.params = Object.fromEntries(hit.route.entry.from.split('/').flatMap((seg, i) => (seg.startsWith(':') ? [[seg.slice(1), parts[i]]] : [])))
  }
  const alsoFits = hit ? entries.filter((r) => r !== hit.route.entry && fits(r.path, pathname)) : []
  let notFound = null
  if (!hit) {
    const found = await discoverPages(path.join(baseDir, 'app', 'pages'))
    const file = pickNotFound(found.notFound, pathname)
    const errorPage = found.errorPages['404'] ?? found.errorPages['4xx']
    notFound = file ?? errorPage ?? null
    if (notFound) notFound = path.relative(baseDir, notFound).split(path.sep).join('/')
  }
  return { url, pathname, matched: hit?.route.entry ?? null, params: hit?.params ?? null, error: hit?.error ?? null, alsoFits, notFound, redirect: redirect ? { status: redirect.status, location: redirect.location } : null, rules: applied }
}

const describeEntry = (r) =>
  r.type === 'api'
    ? `api ${r.method} ${r.path}  (${API_SOURCE[r.source] ?? r.source})`
    : r.type === 'redirect'
      ? `redirect ${r.from} -> ${r.target}  (tylix.config, ${r.status})`
      : `page ${r.id}  ${r.path}  (${r.source})`

// tylix routes:explain <url>
export async function routesExplain(args = []) {
  const url = args.find((a) => !a.startsWith('--'))
  if (!url) {
    console.error('Usage: tylix routes:explain <url> [--pages]')
    process.exitCode = 1
    return
  }
  const baseDir = process.cwd()
  const result = await collectRoutes(baseDir, { api: !args.includes('--pages') })
  const e = await explainRoute(baseDir, url, result)
  const row = (label, text) => console.log(`${label.padEnd(9)} ${text}`)
  if (!e.matched) {
    row('Matched', `nothing for ${e.pathname}`)
    row('Shows', e.notFound ? `${e.notFound} (status 404) to a browser navigation` : 'the built-in 404 page')
    process.exitCode = 1
    return
  }
  const r = e.matched
  row('Matched', describeEntry(r))
  if (e.error) row('Params', 'a param has a bad percent escape: servers answer 400')
  else row('Params', Object.keys(e.params).length ? JSON.stringify(e.params) : 'none')
  if (r.type === 'redirect') {
    row('Sends', `${e.redirect.status}, Location: ${e.redirect.location}`)
  } else if (r.type === 'page') {
    row('Layouts', r.layouts.length ? r.layouts.join(' > ') : 'none')
    row('Guards', r.permissions.length ? `permissions ${r.permissions.join(', ')}` : 'none')
    if (r.needs.length || r.prefetch.length) row('Data', [r.needs.length ? `needs ${r.needs.join(', ')}` : null, r.prefetch.length ? `prefetch ${r.prefetch.join(', ')}` : null].filter(Boolean).join('; '))
  } else {
    row('Guards', apiAuth(r) === 'no' ? 'none' : r.permissions.length ? `login, permissions ${r.permissions.join(', ')}` : 'login')
  }
  for (const [i, other] of e.alsoFits.entries()) row(i === 0 ? 'Beats' : '', `${describeEntry(other)}, which also fits but comes later`)
  const rules = describeRules(e.rules)
  if (rules) row('Rules', rules)
}

// What router.rules give a request, in words ("cache public, max-age=60;
// at most 10 per 1m").
export function describeRules(applied) {
  const parts = []
  if (applied?.cache !== undefined) parts.push(`Cache-Control ${applied.cache}`)
  if (applied?.serverCache) {
    const { ttlMs, staleMs } = applied.serverCache
    parts.push(`rendered pages kept ${formatWindow(ttlMs)}${staleMs ? ` and ${formatWindow(staleMs)} more while the next one renders` : ''}`)
  }
  if (applied?.rateLimit) parts.push(`at most ${applied.rateLimit.max} per ${formatWindow(applied.rateLimit.windowMs)} per client (rule ${applied.rateLimit.index + 1})`)
  if (applied?.bodyLimit) parts.push(`bodies up to ${formatBytes(applied.bodyLimit)}`)
  return parts.join('; ')
}

function formatWindow(ms) {
  for (const [unit, size] of [['d', 86_400_000], ['h', 3_600_000], ['m', 60_000], ['s', 1000]]) if (ms % size === 0) return `${ms / size}${unit}`
  return `${ms}ms`
}

function formatBytes(bytes) {
  for (const [unit, size] of [['gb', 1024 ** 3], ['mb', 1024 ** 2], ['kb', 1024]]) if (bytes % size === 0) return `${bytes / size}${unit}`
  return `${bytes} bytes`
}

// tylix routes:graph: pages by layout.
export function routeGraph(pages, format = 'text') {
  const groups = new Map()
  for (const r of pages) {
    const key = r.layouts.join(' > ') || '(no layout)'
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(r)
  }
  const nodeId = (text) => 'n_' + text.replace(/[^A-Za-z0-9]/g, '_')
  if (format === 'mermaid') {
    const lines = ['flowchart LR']
    for (const [layout, list] of groups) {
      lines.push(`  ${nodeId(layout)}["${layout}"]`)
      for (const r of list) lines.push(`  ${nodeId(layout)} --> ${nodeId(r.id + r.path)}["${r.path}<br/>${r.id}"]`)
    }
    return lines.join('\n')
  }
  if (format === 'dot') {
    const lines = ['digraph routes {', '  rankdir=LR;', '  node [shape=box];']
    for (const [layout, list] of groups) {
      lines.push(`  ${nodeId(layout)} [label=${JSON.stringify(layout)}, shape=folder];`)
      for (const r of list) lines.push(`  ${nodeId(layout)} -> ${nodeId(r.id + r.path)};`, `  ${nodeId(r.id + r.path)} [label=${JSON.stringify(`${r.path}\n${r.id}`)}];`)
    }
    lines.push('}')
    return lines.join('\n')
  }
  const out = []
  for (const [layout, list] of groups) {
    out.push(layout)
    const width = Math.max(...list.map((r) => r.path.length))
    list.forEach((r, i) => out.push(`${i === list.length - 1 ? '└─' : '├─'} ${r.path.padEnd(width)}  ${r.id}${r.permissions.length ? `  [${r.permissions.join(', ')}]` : ''}`))
  }
  return out.join('\n')
}

export async function routesGraph(args = []) {
  const format = option(args, '--format') ?? 'text'
  if (!['text', 'mermaid', 'dot'].includes(format)) {
    console.error(`Unknown --format "${format}" (expected text, mermaid or dot)`)
    process.exitCode = 1
    return
  }
  const result = await collectRoutes(process.cwd(), { api: false })
  console.log(result.pages.length ? routeGraph(result.pages, format) : 'No pages.')
}

// tylix routes:export [--pages | --table] [--out <file>]
//
// --table: the pages as `router.routes` (contract/router/README.md, "Route
// table"), to move a folder app to an explicit table without changing a
// route. Layouts stay with the folders.
export async function routesExport(args = []) {
  const baseDir = process.cwd()
  const table = args.includes('--table')
  const result = await collectRoutes(baseDir, { api: !table && !args.includes('--pages') })
  const text = JSON.stringify(table ? tableFromPages(result.pages) : routeManifest(result), null, 2) + '\n'
  const out = option(args, '--out')
  if (!out) {
    process.stdout.write(text)
    return
  }
  await fs.mkdir(path.dirname(path.resolve(baseDir, out)), { recursive: true })
  await fs.writeFile(path.resolve(baseDir, out), text)
  console.log(table ? `✔ ${result.pages.length} route(s) written to ${out}: put them in router.routes in tylix.config.` : `✔ ${result.pages.length} page and ${result.api?.length ?? 0} API route(s) written to ${out}.`)
}
