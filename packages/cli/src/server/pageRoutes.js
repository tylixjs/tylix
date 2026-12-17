// The route table of a native app's pages (contract/router/manifest.md):
// every page under app/pages with its route ID, path, layout, guards and
// hints, in the order servers match them. `tylix routes`, `tylix check`,
// `tylix doctor` and the page bundle read it. The paths and the order
// come from @tylix/router (contract/router); discoverPages() serves the
// same table today, which `tylix routes:check --compare` proves.
import fs from 'node:fs/promises'
import path from 'node:path'
import { createRedirects, DEFAULT_REDIRECT_STATUS, pageRoute, pageRouteId, paramNames, rankPages, validateRedirects, validateRoutes } from '@tylix/router/match'
import { discoverPages, findLayoutsForFile } from './pageSources.js'

// A route ID given in a page's `meta` section: dot-separated words.
const ROUTE_ID = /^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+)*$/

const posix = (p) => p.split(path.sep).join('/')

// The page's layouts, outermost first, relative to app/pages (nested
// layouts: findLayoutsForFile).
async function layoutChain(pagesDir, filePath) {
  return (await findLayoutsForFile(pagesDir, filePath)).map((l) => posix(path.relative(pagesDir, l.file)))
}

// { routes, problems } for the app at baseDir.
//
// routes: [{ type: 'page', method: 'GET', id, path, params, page, source,
//   layouts, title, meta, permissions, needs, prefetch, idFrom, alias?,
//   line, column }] in match order. `alias` marks the second entry of a
//   page served at two paths (Home.tyx at /home and /); it shares the id.
// problems: [{ code, severity, message, file, line, column, index?,
//   other? }], file relative to baseDir.
//
// With router.routes in tylix.config (`routes` overrides it), the table's
// routes in its order: the table's id wins over the page's `meta` id, its
// meta keys over the page's, and its permissions add to the page's.
export async function pageRouteTable(baseDir, { language, routes: tableOption } = {}) {
  const pagesDir = path.join(baseDir, 'app', 'pages')
  const { describePage, extractImports } = await import('@tylix/compiler')
  const problems = []
  const found = await discoverPages(pagesDir, tableOption === undefined ? {} : { routes: tableOption })
  if (found.table) {
    for (const p of found.table.problems) problems.push({ ...p, message: `router.routes: ${p.message}`, file: found.table.configFile, line: 1, column: 1 })
  }

  // discoverPages' own order (fewest params first, then file order, Home
  // at "/" last) is what servers match; the router ranks the same files
  // again so a difference shows up in --compare instead of here.
  const files = [...new Set(found.pages.map((p) => p.filePath))]
  const homeFile = found.homeFile

  const described = new Map()
  for (const filePath of files) {
    const source = posix(path.relative(baseDir, filePath))
    let info
    try {
      const raw = await fs.readFile(filePath, 'utf-8')
      info = describePage(extractImports(raw).source, { language })
    } catch (err) {
      problems.push({ code: 'page-error', severity: 'error', message: err.message, file: source, line: err.line ?? 1, column: 1 })
      info = { title: null, meta: {}, metaLines: {}, permissions: [], needs: [], prefetch: [], search: null }
    }
    described.set(filePath, { info, source })
  }

  const entries = []
  // A table lists each route; folders list each file.
  const listed = found.table ? found.pages : files.map((filePath) => ({ filePath, routePath: null, route: null }))
  for (const { filePath, route: tableRoute } of listed) {
    const page = posix(path.relative(pagesDir, filePath))
    const { info, source } = described.get(filePath)
    let id = pageRouteId(page)
    let idFrom = 'file'
    let line = 1
    let column = 1
    const override = info.meta.id
    if (tableRoute?.idFrom === 'table') {
      id = tableRoute.id
      idFrom = 'table'
    } else if (override !== undefined) {
      const at = info.metaLines.id
      if (typeof override === 'string' && ROUTE_ID.test(override)) {
        id = override
        idFrom = 'meta'
        line = at.line
        column = at.column
      } else {
        problems.push({ code: 'bad-id', severity: 'error', message: `meta id ${JSON.stringify(override)} is not a route ID (words joined by ".", like "posts.show")`, file: source, line: at.line, column: at.column })
      }
    }
    const routePath = tableRoute ? tableRoute.path : pageRoute(page)
    entries.push({
      type: 'page',
      method: 'GET',
      id,
      path: routePath,
      params: paramNames(routePath),
      page,
      source,
      layouts: tableRoute?.layouts ?? (await layoutChain(pagesDir, filePath)),
      title: info.title,
      meta: tableRoute ? { ...info.meta, ...tableRoute.meta } : info.meta,
      permissions: tableRoute ? [...new Set([...info.permissions, ...tableRoute.permissions])] : info.permissions,
      needs: info.needs,
      prefetch: info.prefetch,
      // The page's `search` section, normalized (codegen/searchRules.js).
      search: info.search ?? null,
      idFrom,
      line,
      column,
    })
  }

  // The table's order is the match order; folders are ranked.
  const routes = found.table ? entries : rankPages(entries)
  if (homeFile) {
    const home = routes.find((r) => r.page === posix(path.relative(pagesDir, homeFile)))
    routes.push({ ...home, path: '/', params: [], alias: home.id })
  }

  // The second entry of a page shares its id; it isn't a duplicate.
  for (const p of validateRoutes(routes.map((r) => ({ path: r.path, id: r.alias ? undefined : r.id })))) {
    const route = routes[p.index]
    const other = p.other === undefined ? null : routes[p.other]
    const message =
      p.code === 'unreachable'
        ? `${route.path} (${route.source}) is never shown: ${other.path} (${other.source}) comes first and matches every URL it does`
        : p.code === 'duplicate-id'
          ? `route ID "${route.id}" is also ${other.source}'s; give one of them another \`id\` in its meta section`
          : `${route.source}: ${p.message}`
    problems.push({ code: p.code, severity: p.severity, message, file: route.source, line: route.line, column: route.column, index: p.index, ...(p.other === undefined ? {} : { other: p.other }) })
  }

  return { routes, problems }
}

// API routes (createApp's recorder, or a compiled backend's description)
// as route table entries.
export function apiRouteEntries(routes) {
  return (routes ?? []).map((r) => ({
    type: 'api',
    method: r.method,
    path: r.pattern,
    params: paramNames(r.pattern),
    auth: Boolean(r.auth),
    permissions: r.permissions ?? [],
    source: r.source,
  }))
}

// Problems between API and page routes: API routes are matched first
// (contract/pages), so a page whose every URL a GET API route takes is
// never shown; and the API routes of one method among themselves.
export function apiRouteProblems(api, pages) {
  const problems = []
  const gets = api.filter((r) => r.method === 'GET' || r.method === 'ALL')
  const combined = [...gets, ...pages]
  for (const p of validateRoutes(combined.map((r) => ({ path: r.path })))) {
    if (p.code !== 'unreachable' || p.index < gets.length || p.other >= gets.length) continue
    const page = combined[p.index]
    const route = combined[p.other]
    problems.push({ code: 'shadowed-by-api', severity: 'warning', message: `${page.path} (${page.source}) is never shown: the API route ${route.method} ${route.path} is matched before pages and takes every URL it does`, file: page.source, line: page.line, column: page.column })
  }
  const byMethod = new Map()
  for (const r of api) {
    if (!byMethod.has(r.method)) byMethod.set(r.method, [])
    byMethod.get(r.method).push(r)
  }
  for (const [method, list] of byMethod) {
    for (const p of validateRoutes(list.map((r) => ({ path: r.path })))) {
      const route = list[p.index]
      const other = p.other === undefined ? null : list[p.other]
      const message = other ? `${method} ${route.path} (${route.source}) is never reached: ${method} ${other.path} (${other.source}) is registered first and matches every URL it does` : `${method} ${route.path} (${route.source}): ${p.message}`
      problems.push({ code: p.code === 'unreachable' ? 'api-unreachable' : p.code, severity: p.severity, message, file: null, line: null, column: null })
    }
  }
  return problems
}

// ---- redirects ----
//
// router.redirects in tylix.config: [{ from, to, status? }], `to` a path
// ("/new/:id") or a page's route ID ("posts.show"), whose params come from
// `from` by name. Returns { redirects, problems }: `redirects` are the
// valid ones with `to` turned into a path ([{ from, to, status, target }],
// `target` as written), ready for createRedirects() and the page bundle.
export function resolveRedirects(list, pages = []) {
  const problems = []
  if (list === undefined || list === null) return { redirects: [], problems }
  if (!Array.isArray(list)) {
    problems.push({ code: 'redirects-type', severity: 'error', message: 'router.redirects must be a list of { from, to, status }', index: null })
    return { redirects: [], problems }
  }
  const byId = new Map(pages.filter((p) => !p.alias).map((p) => [p.id, p]))
  const resolved = list.map((r, index) => {
    const target = r?.to
    if (typeof target === 'string' && ROUTE_ID.test(target)) {
      const page = byId.get(target)
      if (!page) {
        problems.push({ code: 'unknown-id', severity: 'error', message: `redirect from "${r.from}": no page has the route ID "${target}" (tylix routes lists them)`, index })
        return null
      }
      return { from: r.from, to: page.path, status: r.status ?? DEFAULT_REDIRECT_STATUS, target }
    }
    return { from: r?.from, to: target, status: r?.status ?? DEFAULT_REDIRECT_STATUS, target }
  })
  const kept = resolved.map((r, i) => ({ r, i })).filter(({ r }) => r !== null)
  const found = validateRedirects(kept.map(({ r }) => r))
  const bad = new Set()
  for (const p of found) {
    const index = kept[p.index].i
    const r = list[index]
    if (p.severity === 'error') bad.add(index)
    problems.push({ code: p.code, severity: p.severity, message: `redirect from ${JSON.stringify(r?.from)}: ${p.message}`, index })
  }
  return { redirects: kept.filter(({ i }) => !bad.has(i)).map(({ r }) => r), problems: problems.sort((a, b) => (a.index ?? -1) - (b.index ?? -1)) }
}

// Redirects come after API routes and before pages: a page whose every URL
// a redirect takes is never shown, and a redirect a GET API route covers
// never fires.
export function redirectProblems(redirects, pages, api = []) {
  const problems = []
  const gets = api.filter((r) => r.method === 'GET' || r.method === 'ALL')
  const table = [...gets.map((r) => ({ path: r.path })), ...redirects.map((r) => ({ path: r.from })), ...pages.map((p) => ({ path: p.path }))]
  for (const p of validateRoutes(table)) {
    if (p.code !== 'unreachable') continue
    const isRedirect = (i) => i >= gets.length && i < gets.length + redirects.length
    const isPage = (i) => i >= gets.length + redirects.length
    if (isPage(p.index) && isRedirect(p.other)) {
      const page = pages[p.index - gets.length - redirects.length]
      const r = redirects[p.other - gets.length]
      problems.push({ code: 'shadowed-by-redirect', severity: 'warning', message: `${page.path} (${page.source}) is never shown: the redirect from "${r.from}" takes every URL it does`, file: page.source, line: page.line, column: page.column })
    } else if (isRedirect(p.index) && p.other < gets.length) {
      const r = redirects[p.index - gets.length]
      problems.push({ code: 'redirect-shadowed-by-api', severity: 'warning', message: `the redirect from "${r.from}" never fires: the API route GET ${gets[p.other].path} is matched first`, file: null, line: null, column: null })
    }
  }
  return problems
}

// Registers the redirects on a core Router: GET routes whose params stay
// as written (RAW_PARAMS), answering with the status and a Location that
// keeps the query string. Call it after the API routes and before pages.
export function registerRedirects(router, redirects) {
  if (!redirects?.length) return
  const table = createRedirects(redirects)
  const handler = (req, res) => {
    const url = String(req.url)
    const at = url.indexOf('?')
    const hit = table.match(at === -1 ? url : url.slice(0, at), at === -1 ? '' : url.slice(at))
    res.statusCode = hit.status
    res.setHeader('Location', hit.location)
    res.end()
  }
  handler[Symbol.for('tylix.rawParams')] = true
  for (const r of redirects) router.get(r.from, handler)
}
