// tylix upgrade: moves a hosted frontend that routes with its framework's
// router (react-router, vue-router, @angular/router, or the old Svelte
// starter's route list) to folder pages, the layout the Tylix router reads
// (docs/roadmap/ROUTER.md, "Update ladder", step 4).
//
// It reads the hand-written route file and, for each route:
//   - moves the page component to the file its URL names under
//     app/views/pages (/posts/:id -> pages/posts/[id].jsx, / -> Index);
//   - adds `export const meta = { auth: true }` or `{ guest: true }` for
//     the guards it knows (RequireAuth / GuestOnly, meta.access,
//     authGuard / guestGuard, access: 'auth' | 'guest');
//   - moves the catch-all route's page to pages/_not-found, and a top
//     layout route's component (React) to pages/_layout as a re-export.
// Every import of a moved file is rewritten, the route file's included,
// so the framework's router keeps working until the app switches (the
// entry and `frontend.router: "tylix"`, which the plan lists). Files in
// pages/ that no route uses move to pages/components/, which holds no
// pages. What it can't convert (providers, other guards, patterns the
// folder rules can't name) is listed for a person.
//
// planRouterUpgrade(baseDir) -> plan (nothing written); applyRouterUpgrade
// (baseDir, plan) writes it.
import fs from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import { resolveViewsDir } from '@tylix/shared'

const SOURCE_FILE = /\.(jsx|tsx|js|ts|vue|svelte)$/
const RESOLVE_EXTENSIONS = ['', '.tsx', '.ts', '.jsx', '.js', '.vue', '.svelte']
const posix = (p) => p.split(path.sep).join('/')

// TypeScript's parser, from the compiler's own dependency.
async function loadTypeScript() {
  const req = createRequire(import.meta.resolve('@tylix/compiler'))
  return req('typescript')
}

async function walk(dir) {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue
    const full = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...(await walk(full)))
    else if (SOURCE_FILE.test(e.name) && !/\.d\.ts$/.test(e.name)) out.push(full)
  }
  return out
}

async function exists(file) {
  try {
    await fs.access(file)
    return true
  } catch {
    return false
  }
}

async function resolveRelative(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier)
  for (const ext of RESOLVE_EXTENSIONS) {
    const file = base + ext
    try {
      if ((await fs.stat(file)).isFile()) return file
    } catch {
      // next
    }
  }
  for (const ext of RESOLVE_EXTENSIONS.slice(1)) {
    const file = path.join(base, `index${ext}`)
    if (await exists(file)) return file
  }
  return null
}

// The script of a .svelte or .vue file (the instance one), with its offset.
function scriptOf(file, text) {
  if (!/\.(svelte|vue)$/.test(file)) return { code: text, offset: 0 }
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/g
  let m
  let pick = null
  while ((m = re.exec(text))) {
    const attrs = m[1]
    if (/\b(module|context=["']module["'])\b/.test(attrs)) continue
    pick = { code: m[2], offset: m.index + m[0].indexOf('>') + 1 }
    if (/\bsetup\b/.test(attrs) || file.endsWith('.svelte')) break
  }
  return pick ?? { code: '', offset: 0 }
}

// ---- finding the route file ----

const SIGNATURES = [
  { framework: 'react', test: (t) => /from\s+['"]react-router(-dom)?['"]/.test(t) && /<Route\b/.test(t) },
  { framework: 'vue', test: (t) => /from\s+['"]vue-router['"]/.test(t) && /\bcreateRouter\s*\(/.test(t) && /\broutes\s*:/.test(t) },
  { framework: 'angular', test: (t) => /from\s+['"]@angular\/router['"]/.test(t) && /\bRoutes\b/.test(t) && /\bcomponent\s*:|\bloadComponent\s*:/.test(t) },
  { framework: 'svelte', test: (t, f) => f.endsWith('.svelte') && /\bconst\s+routes\s*=\s*\[/.test(t) && /\bmatchPath\b/.test(t) },
]

export async function findRouteFile(viewsDir) {
  for (const file of await walk(viewsDir)) {
    if (file.startsWith(path.join(viewsDir, 'pages') + path.sep)) continue
    const text = await fs.readFile(file, 'utf8')
    for (const sig of SIGNATURES) if (sig.test(text, file)) return { file, framework: sig.framework, text }
  }
  return null
}

// ---- reading the routes ----
//
// [{ path, component: local name, meta: { auth?, guest? }, wrappers: [names],
//   devOnly, notFound, line }] plus a layout (React) and problems.

function importsOf(ts, sf) {
  const map = new Map() // local -> { specifier, imported }
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause || st.importClause.isTypeOnly) continue
    const specifier = st.moduleSpecifier.text
    const clause = st.importClause
    if (clause.name) map.set(clause.name.text, { specifier, imported: 'default' })
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const el of clause.namedBindings.elements) map.set(el.name.text, { specifier, imported: (el.propertyName ?? el.name).text })
    }
  }
  return map
}

function joinPath(parent, child) {
  if (child.startsWith('/')) return child.replace(/\/+$/, '') || '/'
  const base = parent === '/' ? '' : parent
  const joined = `${base}/${child}`.replace(/\/+$/, '')
  return joined || '/'
}

function literal(ts, node) {
  if (!node) return undefined
  if (ts.isStringLiteralLike(node)) return node.text
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false
  return undefined
}

function prop(ts, obj, name) {
  for (const p of obj.properties) {
    if (ts.isPropertyAssignment(p) && (p.name.text ?? p.name.escapedText) === name) return p.initializer
    if (ts.isShorthandPropertyAssignment(p) && p.name.text === name) return p.name
  }
  return undefined
}

// `() => import('./pages/X')` (Vue) or `() => import('./x').then((m) => m.X)`
// (Angular): { specifier, imported }.
function lazyImport(ts, node) {
  let found = null
  const visit = (n) => {
    if (found) return
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments[0] && ts.isStringLiteralLike(n.arguments[0])) {
      found = { specifier: n.arguments[0].text, imported: 'default' }
    }
    ts.forEachChild(n, visit)
  }
  visit(node)
  if (found) {
    const then = /\.then\(\s*\(?\s*(\w+)\s*\)?\s*=>\s*\1\.(\w+)/.exec(node.getText())
    if (then) found.imported = then[2]
  }
  return found
}

function readReact(ts, sf, problems) {
  const routes = []
  let layout = null
  const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
  const tagName = (el) => (ts.isJsxElement(el) ? el.openingElement.tagName : el.tagName).getText(sf)
  const attrsOf = (el) => (ts.isJsxElement(el) ? el.openingElement.attributes : el.attributes).properties
  const attr = (el, name) => attrsOf(el).find((a) => ts.isJsxAttribute(a) && a.name.getText(sf) === name)
  // Tags in an element={...} tree, outermost first.
  const tags = (node, out = []) => {
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) out.push(tagName(node))
    if (ts.isJsxElement(node)) for (const c of node.children) tags(c, out)
    else if (ts.isJsxExpression(node) && node.expression) tags(node.expression, out)
    else if (ts.isParenthesizedExpression(node)) tags(node.expression, out)
    return out
  }
  const elementTags = (el) => {
    const a = attr(el, 'element')
    if (!a || !a.initializer) return []
    return tags(ts.isJsxExpression(a.initializer) ? a.initializer.expression : a.initializer)
  }
  const children = (el) => {
    if (!ts.isJsxElement(el)) return []
    const out = []
    const add = (c, devOnly) => {
      if ((ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c)) && tagName(c) === 'Route') out.push({ el: c, devOnly })
      else if (ts.isJsxExpression(c) && c.expression) {
        let e = c.expression
        while (ts.isParenthesizedExpression(e)) e = e.expression
        if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
          let r = e.right
          while (ts.isParenthesizedExpression(r)) r = r.expression
          add(r, true)
        }
      } else if (ts.isJsxFragment(c)) for (const cc of c.children) add(cc, devOnly)
    }
    for (const c of el.children) add(c, false)
    return out
  }
  const walkRoute = (el, parentPath, wrappers, devOnly, depth) => {
    const pathAttr = attr(el, 'path')
    const p = pathAttr ? literal(ts, pathAttr.initializer) ?? (ts.isJsxExpression(pathAttr.initializer) ? literal(ts, pathAttr.initializer.expression) : undefined) : undefined
    const isIndex = Boolean(attr(el, 'index'))
    const kids = children(el)
    const elTags = elementTags(el)
    if (kids.length && p === undefined && !isIndex) {
      // A layout route: its element wraps the children.
      if (depth === 0 && !layout && elTags.length === 1 && /layout/i.test(elTags[0])) {
        layout = { component: elTags[0], line: lineOf(el) }
        for (const k of kids) walkRoute(k.el, parentPath, wrappers, devOnly || k.devOnly, depth + 1)
      } else {
        for (const k of kids) walkRoute(k.el, parentPath, [...wrappers, ...elTags], devOnly || k.devOnly, depth + 1)
      }
      return
    }
    const full = isIndex ? parentPath || '/' : p === undefined ? parentPath || '/' : p === '*' ? '*' : joinPath(parentPath || '/', p)
    if (elTags.length) routes.push({ path: full, tags: elTags, wrappers, devOnly, line: lineOf(el) })
    for (const k of kids) walkRoute(k.el, full === '*' ? parentPath : full, wrappers, devOnly || k.devOnly, depth + 1)
  }
  const visit = (n) => {
    if ((ts.isJsxElement(n) && tagName(n) === 'Routes')) {
      for (const k of children(n)) walkRoute(k.el, '', [], k.devOnly, 0)
      return
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  if (!routes.length) problems.push('no <Route> elements found inside <Routes>')
  return { routes, layout }
}

// Routes from an array of route objects (Vue, Angular, Svelte).
function readObjects(ts, sf, array, framework, problems) {
  const routes = []
  const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
  const each = (arr, parentPath, devOnly) => {
    for (const el of arr.elements) {
      if (ts.isSpreadElement(el)) {
        let e = el.expression
        while (ts.isParenthesizedExpression(e)) e = e.expression
        if (ts.isConditionalExpression(e) && ts.isArrayLiteralExpression(e.whenTrue)) each(e.whenTrue, parentPath, true)
        else problems.push(`line ${lineOf(el)}: a spread route list the upgrade can't read`)
        continue
      }
      if (!ts.isObjectLiteralExpression(el)) {
        problems.push(`line ${lineOf(el)}: a route that isn't an object literal`)
        continue
      }
      const raw = literal(ts, prop(ts, el, 'path'))
      if (typeof raw !== 'string') {
        problems.push(`line ${lineOf(el)}: a route without a literal path`)
        continue
      }
      const notFound = raw === '**' || raw === '*' || /\(\.\*\)/.test(raw)
      const full = notFound ? '*' : joinPath(parentPath || '/', framework === 'angular' ? raw : raw)
      const comp = prop(ts, el, framework === 'svelte' ? 'page' : 'component') ?? prop(ts, el, 'loadComponent')
      const meta = {}
      if (framework === 'vue') {
        const m = prop(ts, el, 'meta')
        const access = m && ts.isObjectLiteralExpression(m) ? literal(ts, prop(ts, m, 'access')) : undefined
        if (access === 'auth') meta.auth = true
        if (access === 'guest') meta.guest = true
      } else if (framework === 'angular') {
        const guards = prop(ts, el, 'canActivate')
        const names = guards && ts.isArrayLiteralExpression(guards) ? guards.elements.map((g) => g.getText(sf)) : []
        if (names.includes('authGuard')) meta.auth = true
        if (names.includes('guestGuard')) meta.guest = true
        const other = names.filter((n) => n !== 'authGuard' && n !== 'guestGuard')
        if (other.length) problems.push(`line ${lineOf(el)}: ${full}: canActivate [${other.join(', ')}] has no meta equivalent; check it in the page`)
        const data = prop(ts, el, 'data')
        const access = data && ts.isObjectLiteralExpression(data) ? literal(ts, prop(ts, data, 'access')) : undefined
        if (access === 'auth') meta.auth = true
        if (access === 'guest') meta.guest = true
      } else {
        const access = literal(ts, prop(ts, el, 'access'))
        if (access === 'auth') meta.auth = true
        if (access === 'guest') meta.guest = true
      }
      const kids = prop(ts, el, 'children')
      if (comp) {
        const component = ts.isIdentifier(comp) ? { local: comp.text } : { lazy: lazyImport(ts, comp) }
        if (!component.local && !component.lazy) problems.push(`line ${lineOf(el)}: ${full}: a component the upgrade can't read`)
        else routes.push({ path: full, component, meta, wrappers: [], devOnly, line: lineOf(el) })
      } else if (!(kids && ts.isArrayLiteralExpression(kids))) {
        const redirect = prop(ts, el, 'redirect') ?? prop(ts, el, 'redirectTo')
        problems.push(`line ${lineOf(el)}: ${full}: ${redirect ? 'a redirect: add it to router.redirects in tylix.config' : 'a route without a component'}`)
      }
      if (kids && ts.isArrayLiteralExpression(kids)) each(kids, notFound ? parentPath : full, devOnly)
    }
  }
  each(array, '', false)
  return routes
}

function findRouteArray(ts, sf, framework) {
  let found = null
  const visit = (n) => {
    if (found) return
    if (framework === 'vue' && ts.isCallExpression(n) && n.expression.getText(sf) === 'createRouter' && n.arguments[0] && ts.isObjectLiteralExpression(n.arguments[0])) {
      const r = prop(ts, n.arguments[0], 'routes')
      if (r && ts.isArrayLiteralExpression(r)) found = r
    }
    if ((framework === 'angular' || framework === 'svelte') && ts.isVariableDeclaration(n) && n.name.getText(sf) === 'routes' && n.initializer && ts.isArrayLiteralExpression(n.initializer)) {
      found = n.initializer
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return found
}

// ---- imports of the framework's router ----
//
// What each name becomes with the Tylix router: the same name from the
// adapter, another name, or a note. Rewritten when the app switches (the
// adapter's components need its router), so the plan only lists them.
export const ROUTER_NAMES = {
  'react-router': {
    adapter: '@tylix/router/react',
    same: ['Link', 'NavLink', 'Outlet', 'Navigate', 'useNavigate', 'useParams', 'useLocation', 'useMatches', 'useBlocker', 'useHref'],
    other: {
      useSearchParams: 'useSearch() (typed values and setSearch)',
      useNavigation: 'useNavigation()',
      useLoaderData: "the page's `needs` and useRouteData()",
      useOutletContext: 'a React context in the layout',
      useMatch: 'useLocation() and the route ID in useMatches()',
      Form: 'a form that posts to the API',
      BrowserRouter: 'createRouter() and <RouterProvider>',
      StaticRouter: 'createRouter({ url }) on the server',
      RouterProvider: 'RouterProvider from @tylix/router/react',
      createBrowserRouter: 'createRouter({ pages })',
      Routes: 'folder pages and <Outlet />',
      Route: 'folder pages',
    },
  },
  'vue-router': {
    adapter: '@tylix/router/vue',
    same: ['RouterView', 'useRoute', 'useRouter'],
    other: {
      RouterLink: 'Link (app.use(router) registers it as <RouterLink> too)',
      createRouter: 'createRouter({ pages }) from @tylix/router/vue',
      createWebHistory: 'nothing: the router owns the history',
      createMemoryHistory: 'createRouter({ url }) on the server',
      onBeforeRouteLeave: 'useBlocker(dirty)',
    },
  },
  '@angular/router': {
    adapter: '@tylix/router/angular',
    same: [],
    other: {
      RouterLink: 'a plain <a href> (the router takes plain clicks)',
      RouterLinkActive: 'injectIsActive(path)',
      RouterOutlet: 'injectOutlet() with *ngComponentOutlet',
      Router: 'injectRouter() (navigate, href)',
      ActivatedRoute: 'injectParams(), injectSearch(), injectRouteData()',
      provideRouter: 'provideTylixRouter(router)',
      Routes: 'folder pages',
      CanActivateFn: 'meta.auth / meta.guest, or the router guard option',
    },
  },
}
ROUTER_NAMES['react-router-dom'] = ROUTER_NAMES['react-router']

// [{ file, module, names: [{ name, becomes }] }] for every file under
// app/views that imports a framework router.
export async function routerImports(viewsDir) {
  const out = []
  for (const file of await walk(viewsDir)) {
    const text = await fs.readFile(file, 'utf8')
    for (const m of text.matchAll(/import\s+(type\s+)?(?:(\w+)\s*,?\s*)?(?:\{([^}]*)\})?\s*from\s*['"](react-router(?:-dom)?|vue-router|@angular\/router)['"]/g)) {
      if (m[1]) continue
      const table = ROUTER_NAMES[m[4]]
      const names = (m[3] ?? '')
        .split(',')
        .map((n) => n.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0])
        .filter(Boolean)
        .map((name) => ({ name, becomes: table.same.includes(name) ? `${name} from ${table.adapter}` : table.other[name] ?? `no direct equivalent in ${table.adapter}` }))
      if (names.length) out.push({ file, module: m[4], names })
    }
  }
  return out
}

// ---- the plan ----

function targetFor(routePath, allPaths, ext) {
  if (routePath === '*') return `_not-found${ext}`
  if (routePath === '/') return `Index${ext}`
  const segments = routePath.slice(1).split('/').map((s) => (s.startsWith(':') ? `[${s.slice(1)}]` : s))
  const deeper = allPaths.some((p) => p !== routePath && p.startsWith(`${routePath}/`))
  return deeper ? `${segments.join('/')}/Index${ext}` : `${segments.join('/')}${ext}`
}

// What the folder rules can't name: optional or regex params, wildcards.
function pathProblem(routePath) {
  if (routePath === '*') return null
  for (const seg of routePath.split('/').slice(1)) {
    if (/[?*()+]/.test(seg)) return `the segment "${seg}" (folder pages have :param segments only)`
    if (!seg.startsWith(':') && seg !== seg.toLowerCase()) return `the segment "${seg}" has capitals (folder page URLs are lower-case)`
  }
  return null
}

export async function planRouterUpgrade(baseDir) {
  const viewsDir = resolveViewsDir(baseDir)
  const pagesDir = path.join(viewsDir, 'pages')
  const found = await findRouteFile(viewsDir)
  if (!found) return { routeFile: null, framework: null, viewsDir, pagesDir, moves: [], metas: [], layout: null, unrouted: [], imports: [], problems: [], manual: [] }
  const ts = await loadTypeScript()
  const { file: routeFile, framework, text } = found
  const { code } = scriptOf(routeFile, text)
  const kind = /\.(tsx|jsx)$/.test(routeFile) ? ts.ScriptKind.TSX : routeFile.endsWith('.js') ? ts.ScriptKind.JSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(routeFile, code, ts.ScriptTarget.Latest, true, kind)
  const imports = importsOf(ts, sf)
  const problems = []
  const manual = []

  let routes
  let layout = null
  if (framework === 'react') {
    const read = readReact(ts, sf, problems)
    layout = read.layout
    const KNOWN = { RequireAuth: 'auth', GuestOnly: 'guest' }
    routes = read.routes.map((r) => {
      // The page is the innermost tag imported from a file under pages/.
      const pageTag = [...r.tags].reverse().find((t) => imports.get(t)?.specifier.startsWith('.'))
      const meta = {}
      const wrappers = [...r.wrappers]
      for (const t of r.tags) {
        if (t === pageTag) continue
        if (KNOWN[t]) meta[KNOWN[t]] = true
        else if (!/^(Redirect|PageLoading)/.test(t)) wrappers.push(t)
      }
      return { path: r.path, component: pageTag ? { local: pageTag } : null, meta, wrappers: [...new Set(wrappers)], devOnly: r.devOnly, line: r.line }
    })
  } else {
    const array = findRouteArray(ts, sf, framework)
    routes = array ? readObjects(ts, sf, array, framework, problems) : []
    if (!array) problems.push('no route list found')
  }

  // Each route's component file.
  const allPaths = routes.map((r) => r.path)
  const moves = []
  const metas = []
  const used = new Map() // source file -> first route path
  for (const r of routes) {
    const where = `${posix(path.relative(baseDir, routeFile))}:${r.line}`
    if (!r.component) {
      problems.push(`${where}: ${r.path}: no page component found in its element`)
      continue
    }
    const ref = r.component.local ? imports.get(r.component.local) : r.component.lazy
    if (!ref || !ref.specifier.startsWith('.')) {
      problems.push(`${where}: ${r.path}: ${r.component.local ?? 'the component'} isn't imported from a file of the app`)
      continue
    }
    const source = await resolveRelative(routeFile, ref.specifier)
    if (!source) {
      problems.push(`${where}: ${r.path}: can't find ${ref.specifier}`)
      continue
    }
    const why = pathProblem(r.path)
    if (why) {
      problems.push(`${where}: ${r.path}: ${why}; move this page by hand`)
      continue
    }
    if (used.has(source)) {
      manual.push(`${r.path} shows the same component as ${used.get(source)}: add a page file for it that renders ${posix(path.relative(baseDir, source))}`)
      continue
    }
    used.set(source, r.path)
    const target = path.join(pagesDir, ...targetFor(r.path, allPaths, path.extname(source)).split('/'))
    if (r.wrappers.length) manual.push(`${r.path}: was wrapped in ${r.wrappers.map((w) => `<${w}>`).join(', ')}; do that in the page (or load its data with \`needs\`)`)
    if (r.devOnly) manual.push(`${r.path}: was a development-only route; the page now exists in every build, so guard it in the page or remove it`)
    moves.push({ from: source, to: target, path: r.path, imported: ref.imported, framework })
    if (Object.keys(r.meta).length) metas.push({ file: target, meta: r.meta })
  }
  for (const m of moves) {
    if (m.from !== m.to && (await exists(m.to)) && !moves.some((o) => o.from === m.to)) {
      problems.push(`${posix(path.relative(baseDir, m.to))} already exists; ${m.path} is left where it is`)
      m.skip = true
    }
  }

  // React: the layout route's component, as pages/_layout.
  let layoutPlan = null
  if (layout) {
    const ref = imports.get(layout.component)
    const source = ref?.specifier.startsWith('.') ? await resolveRelative(routeFile, ref.specifier) : null
    if (source) layoutPlan = { source, file: path.join(pagesDir, `_layout${path.extname(source)}`), imported: ref.imported }
  }

  // Files in pages/ that no route moves become components.
  const moved = new Set(moves.filter((m) => !m.skip).map((m) => m.from))
  const unrouted = []
  const hasNotFound = moves.some((m) => m.path === '*' && !m.skip)
  for (const file of await walk(pagesDir)) {
    const rel = posix(path.relative(pagesDir, file))
    if (moved.has(file) || rel.startsWith('components/') || rel.startsWith('errors/') || moves.some((m) => m.to === file)) continue
    // A not-found page shown without a catch-all route (the old Svelte
    // starter falls back to it in code) becomes pages/_not-found.
    if (!hasNotFound && /^not-?found$/i.test(path.basename(rel, path.extname(rel))) && !rel.includes('/')) {
      moves.push({ from: file, to: path.join(pagesDir, `_not-found${path.extname(file)}`), path: '*', imported: 'default', framework })
      continue
    }
    unrouted.push({ from: file, to: path.join(pagesDir, 'components', ...rel.split('/')) })
  }

  manual.push(...switchSteps(framework, baseDir, routeFile))
  const routerUses = (await routerImports(viewsDir)).filter((i) => i.file !== routeFile)
  return { routeFile, framework, viewsDir, pagesDir, moves, metas, layout: layoutPlan, unrouted, imports: routerUses, problems, manual }
}

// The switch itself: the entry and the config flag.
function switchSteps(framework, baseDir, routeFile) {
  const rel = posix(path.relative(baseDir, routeFile))
  const adapter = { react: '@tylix/router/react', vue: '@tylix/router/vue', svelte: '@tylix/router/svelte', angular: '@tylix/router/angular' }[framework]
  return [
    `Switch when ready: create the router with \`createRouter({ pages: pages(import.meta.glob('./pages/**/*')) })\` from ${adapter} in the app's entry (and the server entry with SSR), render it in place of ${rel}, then delete ${rel}. A new starter (npm create tylix@latest) shows the exact files.`,
    'Then set `frontend: { router: "tylix" }` in tylix.config, so the server reads the pages (protected paths from meta, redirects, 404s with router.strictNotFound).',
  ]
}

// ---- writing it ----

const SPECIFIER = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\btemplateUrl\s*:\s*|\bstyleUrls?\s*:\s*\[?\s*|\bnew URL\(\s*)(['"])(\.{1,2}\/[^'"]*)\2/g

// The path from fromFile to target, spelled as the old specifier was:
// with no extension, its own (".js" for a .ts file), or the file's.
function relativeSpecifier(fromFile, target, oldSpecifier = '') {
  let rel = posix(path.relative(path.dirname(fromFile), target))
  if (!rel.startsWith('.')) rel = `./${rel}`
  // "./posts.store" has no extension: only a file type's counts.
  const oldExt = /\.(m?[jt]sx?|vue|svelte|html|css|scss|json)$/.exec(oldSpecifier)?.[0] ?? ''
  if (!oldExt) return rel.replace(/\.(tsx|ts|jsx|js)$/, '')
  return rel.slice(0, rel.length - path.extname(rel).length) + oldExt
}

async function rewriteSpecifiers(text, oldFile, newFile, movedTo) {
  const out = []
  let last = 0
  for (const m of text.matchAll(SPECIFIER)) {
    const spec = m[3]
    const resolved = await resolveRelative(oldFile, spec)
    let next = spec
    if (resolved) {
      const target = movedTo.get(resolved) ?? resolved
      if (target !== resolved || oldFile !== newFile) next = relativeSpecifier(newFile, target, spec)
    }
    out.push(text.slice(last, m.index), m[1], m[2], next, m[2])
    last = m.index + m[0].length
  }
  out.push(text.slice(last))
  return out.join('')
}

function metaSource(meta) {
  return `export const meta = { ${Object.entries(meta).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(', ')} }`
}

function addMeta(file, text, meta) {
  if (/export\s+const\s+meta\b/.test(text)) return text
  const line = `${metaSource(meta)}\n`
  if (file.endsWith('.svelte')) {
    const mod = /<script\b[^>]*\bmodule\b[^>]*>/.exec(text)
    if (mod) return text.slice(0, mod.index + mod[0].length) + `\n  ${line}` + text.slice(mod.index + mod[0].length)
    const lang = /<script\b[^>]*\blang=["']ts["']/.test(text) ? ' lang="ts"' : ''
    return `<script module${lang}>\n  ${line}</script>\n\n${text}`
  }
  if (file.endsWith('.vue')) {
    const lang = /<script\b[^>]*\blang=["']ts["']/.test(text) ? ' lang="ts"' : ''
    return `<script${lang}>\n${line}</script>\n\n${text}`
  }
  // After the imports.
  const imports = [...text.matchAll(/^import\b[\s\S]*?(?:from\s*)?['"][^'"]+['"];?[ \t]*$/gm)]
  const at = imports.length ? imports[imports.length - 1].index + imports[imports.length - 1][0].length + 1 : 0
  return `${text.slice(0, at)}${at ? '\n' : ''}${line}${at ? '' : '\n'}${text.slice(at)}`
}

// Angular pages export their class by name; the router reads `default`.
function addDefaultExport(text, name) {
  if (/export\s+default\b/.test(text) || name === 'default') return text
  return `${text.replace(/\s*$/, '\n')}\nexport default ${name}\n`
}

export async function applyRouterUpgrade(baseDir, plan) {
  const movedTo = new Map()
  for (const m of plan.moves) if (!m.skip) movedTo.set(m.from, m.to)
  for (const u of plan.unrouted) movedTo.set(u.from, u.to)
  const files = await walk(plan.viewsDir)
  const written = []
  // Read everything first: moves can overwrite paths others still read.
  const texts = new Map()
  for (const file of files) texts.set(file, await fs.readFile(file, 'utf8'))
  const metaFor = new Map(plan.metas.map((m) => [m.file, m.meta]))
  for (const file of files) {
    const target = movedTo.get(file) ?? file
    let text = await rewriteSpecifiers(texts.get(file), file, target, movedTo)
    if (metaFor.has(target)) text = addMeta(target, text, metaFor.get(target))
    const move = plan.moves.find((m) => m.from === file && !m.skip)
    if (move && move.framework === 'angular') text = addDefaultExport(text, move.imported)
    if (target !== file || text !== texts.get(file)) {
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, text)
      written.push(target)
    }
  }
  for (const [from, to] of movedTo) {
    if (from !== to && !written.includes(from)) await fs.rm(from, { force: true })
  }
  if (plan.layout && !(await exists(plan.layout.file))) {
    const source = movedTo.get(plan.layout.source) ?? plan.layout.source
    const spec = relativeSpecifier(plan.layout.file, source)
    const line = plan.layout.imported === 'default' ? `export { default } from '${spec}'\n` : `export { ${plan.layout.imported} as default } from '${spec}'\n`
    await fs.writeFile(plan.layout.file, `// The layout around every page (the Tylix router's pages/_layout).\n${line}`)
    written.push(plan.layout.file)
  }
  return { written: written.map((f) => posix(path.relative(baseDir, f))) }
}
