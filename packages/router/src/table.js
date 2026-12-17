// The explicit route table (`router.routes` in tylix.config): an app that
// lists its pages instead of, or as well as having, folders that name them
// (docs/roadmap/ROUTER-API.md, 5.6; contract/router/README.md, "Route
// table").
//
//   routes: [
//     { id: 'home', path: '/', page: 'Index' },
//     { group: 'dashboard', layout: 'dashboard/_layout', permissions: ['dashboard.view'], children: [
//       { id: 'dashboard.index', path: '/dashboard', page: 'dashboard/Index' },
//       { path: '/dashboard/products', children: [
//         { id: 'products.index', path: '', page: 'dashboard/products/Index' },
//         { id: 'products.show', path: ':id', page: 'dashboard/products/Show' },
//       ] },
//     ] },
//   ]
//
// - A page entry has `page` (its file under the pages folder, with or
//   without the extension) and `path`. `id` defaults to the page file's
//   route ID (posts/[id] -> posts.$id).
// - `group` (a name) and `children`: nesting without a path segment. A
//   group's `layout`, `meta` and `permissions` apply to its children.
// - An entry with `path` and `children` nests with a segment: a child's
//   path that doesn't start with "/" is joined to it ('' is the parent's
//   own path).
// - `layout`: a layout file ('dashboard/_layout'), a list of them
//   (outermost first) for nested layouts, or null for none. Without it, a
//   page renders in the layouts its folder gives it.
// - The table's order is the match order: the first route that fits wins.
//
// normalizeRouteTable(routes, { files }) -> { routes: [{ id, path, page,
// layouts (null: from the folders), meta, permissions, idFrom }],
// problems: [{ code, severity, message, index? }] }. `files` (every file
// under the pages folder, relative, "/") checks that pages and layouts
// exist and resolves names given without an extension.
import { pageRouteId } from './match.js'

// `search` stays with the page (its own section or export), so it is
// not a table key yet.
const PAGE_KEYS = new Set(['id', 'path', 'page', 'layout', 'meta', 'permissions', 'group', 'children'])
const EXTENSION = /\.(tyx|tsx|jsx|ts|js|vue|svelte)$/

function joinPath(base, path) {
  if (path.startsWith('/')) return path
  if (!base) return '/' + path
  if (path === '') return base
  return (base === '/' ? '' : base.replace(/\/$/, '')) + '/' + path
}

export function normalizeRouteTable(routes, { files = null } = {}) {
  const problems = []
  const out = []
  const known = files ? new Set(Array.from(files, (f) => String(f).replace(/\\/g, '/').replace(/^\.?\//, ''))) : null
  const resolveFile = (name, what, where) => {
    if (typeof name !== 'string' || name === '') {
      problems.push({ code: `${what}-type`, severity: 'error', message: `${where}: \`${what}\` must be a file under the pages folder` })
      return null
    }
    const clean = name.replace(/\\/g, '/').replace(/^\.?\//, '')
    if (!known) return clean
    if (known.has(clean)) return clean
    const found = [...known].find((f) => f.replace(EXTENSION, '') === clean.replace(EXTENSION, ''))
    if (found) return found
    problems.push({ code: `unknown-${what}`, severity: 'error', message: `${where}: no ${what} file "${name}" in the pages folder` })
    return null
  }

  const walk = (list, inherited, where) => {
    if (!Array.isArray(list)) {
      problems.push({ code: 'children-type', severity: 'error', message: `${where}: \`children\` must be a list` })
      return
    }
    list.forEach((entry, i) => {
      const at = `${where}[${i}]`
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        problems.push({ code: 'entry-type', severity: 'error', message: `${at}: a route is an object` })
        return
      }
      for (const key of Object.keys(entry)) {
        if (!PAGE_KEYS.has(key)) problems.push({ code: 'unknown-key', severity: 'warning', message: `${at}: unknown key "${key}"` })
      }
      const label = entry.id ?? entry.group ?? entry.page ?? at
      let layouts = inherited.layouts
      if (entry.layout !== undefined) {
        if (entry.layout === null) layouts = []
        else {
          const names = Array.isArray(entry.layout) ? entry.layout : [entry.layout]
          layouts = names.map((n) => resolveFile(n, 'layout', `route ${label}`)).filter(Boolean)
        }
      }
      const meta = { ...inherited.meta, ...(entry.meta && typeof entry.meta === 'object' ? entry.meta : {}) }
      const permissions = [...inherited.permissions, ...(Array.isArray(entry.permissions) ? entry.permissions : [])]
      if (entry.path !== undefined && typeof entry.path !== 'string') {
        problems.push({ code: 'path-type', severity: 'error', message: `route ${label}: \`path\` must be a string` })
        return
      }
      const path = entry.path === undefined ? undefined : joinPath(inherited.path, entry.path)

      if (entry.children !== undefined) {
        if (entry.page !== undefined) problems.push({ code: 'page-and-children', severity: 'error', message: `route ${label}: an entry has \`page\` or \`children\`, not both` })
        walk(entry.children, { layouts, meta, permissions: [...new Set(permissions)], path: path ?? inherited.path }, `${at}.children`)
        return
      }
      if (entry.group !== undefined) {
        problems.push({ code: 'group-children', severity: 'error', message: `group ${entry.group}: a group needs \`children\`` })
        return
      }
      if (path === undefined) {
        problems.push({ code: 'path-type', severity: 'error', message: `route ${label}: a page needs a \`path\`` })
        return
      }
      const page = resolveFile(entry.page, 'page', `route ${label}`)
      if (!page) return
      out.push({
        id: entry.id ?? pageRouteId(page),
        path,
        page,
        layouts: layouts === null ? null : [...layouts],
        meta,
        permissions: [...new Set(permissions)],
        idFrom: entry.id === undefined ? 'file' : 'table',
      })
    })
  }

  if (!Array.isArray(routes)) {
    problems.push({ code: 'table-type', severity: 'error', message: '`router.routes` must be a list of routes' })
    return { routes: [], problems }
  }
  walk(routes, { layouts: null, meta: {}, permissions: [], path: '' }, 'router.routes')
  return { routes: out, problems }
}

// A folder app's pages as a table (`tylix routes:export --table`): what
// `router.routes` would hold to give the same routes. `pages` are a route
// manifest's (or pageTable()'s) pages in match order. Home's second entry
// at "/" gets the ID "index" (free: it only exists when no page is at
// "/"). Layouts stay with the folders, so entries have none.
export function tableFromPages(pages) {
  return (pages ?? []).map((p) => ({ id: p.alias ? 'index' : p.id, path: p.path, page: p.page ?? p.file }))
}
