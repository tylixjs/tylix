import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import path from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  Router,
  describeStatus,
  addReadinessCheck,
  logger,
  discoverFeatures,
  registerFeatureRoutes,
  registerRouteFiles,
  requireAuth,
  loadCustomRoutes,
} from '@tylix/core'
import { MailLog } from '@tylix/mail'
import { loadConfig, loadEnv, detectLanguage, exists as pathExists, pascalCase, resolveViewsDir } from '@tylix/shared'
import { bootstrapDatabase } from '../bootstrap.js'
import { configureObservability, registerOperationsRoutes } from './observability.js'
import { openStore } from './store.js'
import { preparePlugins } from './plugins.js'
import { HMR_CLIENT_SCRIPT } from '../hotReload.js'
import { renderErrorPage } from '../utils/error-page.js'
import { locateCompileError } from './locateError.js'
import { renderStatusPage, wantsHtml } from '../utils/status-page.js'
import { createRouteRecorder } from './routeRecorder.js'
import { stripModuleSyntax } from './stripModuleSyntax.js'
import { MIME_TYPES } from '../utils/mime.js'
import {
  NATIVE_DRIVER,
  createFrontendHost,
  resolveFrontendDriver,
} from '../frontend/frontendHost.js'
import { hasAppPermissions, loadAppPermissions, withAccess } from './permissions.js'
import { createPwa } from './pwa.js'
import { resolveStylesheets } from './assetVersion.js'
import { createPageTypechecker } from './pageTypechecker.js'
import {
  createInternalFetch,
  createSessionResolver,
  isProtectedPath,
  loginRedirectLocation,
} from '../frontend/session.js'


const DEV_AUTH_SECRET = 'tylix-dev-secret-change-me'

// Special page file. The closest one to the requested URL renders with a
// 404 status. It is never a route itself.
const NOT_FOUND_FILE = '_not-found.tyx'

// Error pages: app/pages/errors/<status>.tyx (404.tyx, 503.tyx, ...), with
// errors/4xx.tyx and errors/5xx.tyx as the fallback for their family.
// They render for browser navigations that end in that status: an
// unknown URL, abort(403) in a route, a crash in production. They are
// never routes themselves. See errorPageFiles() below.
const ERRORS_DIR = 'errors'
const ERROR_PAGE_NAME = /^(\d{3}|[45]xx)\.tyx$/

export function isErrorPageFile(pagesDir, filePath) {
  return (
    path.dirname(filePath) === path.join(pagesDir, ERRORS_DIR) &&
    ERROR_PAGE_NAME.test(path.basename(filePath))
  )
}

// Where to look for a status's page, most specific first.
export function errorPageCandidates(status) {
  return [`${status}.tyx`, `${String(status)[0]}xx.tyx`]
}


async function resolveCompilerEntryUrl(baseDir) {
  const pkgDir = path.join(baseDir, 'node_modules', '@tylix', 'compiler')
  const realPkgDir = await fs.realpath(pkgDir)
  return pathToFileURL(path.join(realPkgDir, 'src', 'index.js')).href
}

async function loadApiHelpers(baseDir, transpileTsToJs) {
  const apiDir = path.join(baseDir, 'app', 'useApi')
  if (!(await pathExists(apiDir))) return ''

  const language = await detectLanguage(baseDir)
  const ext = language === 'typescript' ? '.ts' : '.js'

  const entries = await fs.readdir(apiDir, { withFileTypes: true })
  const sources = []
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(ext)) {
      const raw = await fs.readFile(path.join(apiDir, entry.name), 'utf-8')
      const stripped = stripModuleSyntax(raw)
      sources.push(
        language === 'typescript' ? transpileTsToJs(stripped) : stripped,
      )
    }
  }
  return sources.join('\n\n')
}

async function loadApiHelpersForTypecheck(baseDir) {
  const apiDir = path.join(baseDir, 'app', 'useApi')
  if (!(await pathExists(apiDir))) return ''

  const entries = await fs.readdir(apiDir, { withFileTypes: true })
  const sources = []
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.ts')) {
      const raw = await fs.readFile(path.join(apiDir, entry.name), 'utf-8')
      sources.push(stripModuleSyntax(raw))
    }
  }
  return sources.join('\n\n')
}

// Package files the browser may import directly. Browsers can't resolve
// bare names like "@tylix/charts", so the framework serves the package's
// source folder under a fixed /_tylix/ URL. Only the listed folder of the
// listed package is reachable.
const PACKAGE_ASSET_ROUTES = [
  { prefix: '/_tylix/charts/', pkg: ['@tylix', 'charts'], dir: 'src' },
  // PDFs and spreadsheets made in the browser:
  //   import { createPdf } from '/_tylix/pdf/index.js'
  { prefix: '/_tylix/pdf/', pkg: ['@tylix', 'pdf'], dir: 'src' },
  { prefix: '/_tylix/excel/', pkg: ['@tylix', 'excel'], dir: 'src' },
]

// Maps a URL to a file inside one of PACKAGE_ASSET_ROUTES, or null when
// the URL is not one of them or tries to leave the served folder.
async function resolvePackageAssetPath(baseDir, urlPath) {
  const route = PACKAGE_ASSET_ROUTES.find((r) => urlPath.startsWith(r.prefix))
  if (!route) return null

  let relative
  try {
    relative = decodeURIComponent(urlPath.slice(route.prefix.length))
  } catch {
    return null // malformed percent-encoding
  }

  let pkgDir
  try {
    // realpath so a workspace symlink resolves to the real package folder
    pkgDir = await fs.realpath(
      path.join(baseDir, 'node_modules', ...route.pkg),
    )
  } catch {
    return null // package not installed
  }

  const root = path.join(pkgDir, route.dir)
  const filePath = path.join(root, relative)
  if (!filePath.startsWith(root + path.sep)) return null
  return filePath
}

// Serves static assets from public/ (Tailwind's compiled CSS, logo
// images, favicons) and from the package folders listed in
// PACKAGE_ASSET_ROUTES. This is a fallback in the Server's 404 handler
// path rather than a router registration, since static filenames
// aren't known ahead of time the way feature/page routes are.
async function serveStaticAsset(req, res, baseDir, { production }) {
  const publicDir = path.join(baseDir, 'public')
  const urlPath = req.url.split('?')[0]

  let filePath = await resolvePackageAssetPath(baseDir, urlPath)

  if (!filePath) {
    try {
      filePath = path.join(publicDir, decodeURIComponent(urlPath))
    } catch {
      return false // malformed percent-encoding
    }

    // Path traversal guard. The trailing separator matters: a bare
    // startsWith(publicDir) would also accept a sibling like "public-evil".
    if (!filePath.startsWith(publicDir + path.sep)) return false
  }

  if (!(await pathExists(filePath))) return false

  const stat = await fs.stat(filePath)
  if (!stat.isFile()) return false

  const ext = path.extname(filePath)
  res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream')
  if (production) res.setHeader('Cache-Control', 'public, max-age=3600')
  res.end(await fs.readFile(filePath))
  return true
}

// Auth isn't a "Feature" discovered via feature.json the way Post is --
// its routes are registered explicitly here. `refresh` and `logout`
// are deliberately NOT wrapped in requireAuth: they're what the client
// calls precisely when the access token is missing/expired, so gating
// them behind a valid access token would make them unreachable exactly
// when they're needed. Only `me` needs an active session.
async function registerAuthRoutes(router, baseDir, authConfig, mailConfig, appUrl) {
  const language = await detectLanguage(baseDir)
  const ext = language === 'typescript' ? 'ts' : 'js'

  const controllerPath = path.join(
    baseDir,
    'app',
    'controllers',
    `AuthController.${ext}`,
  )
  if (!(await pathExists(controllerPath))) return false

  const { AuthController } = await import(pathToFileURL(controllerPath).href)

  const controller = new AuthController({
    secret: authConfig.secret,
    tokenExpiresInSeconds: authConfig.tokenExpiresInSeconds,
    checkBreachedPasswords: authConfig.checkBreachedPasswords,
    mailConfig,
    appUrl,
  })
  // Controllers generated before 1.5 lack the newer endpoints; only what
  // the app's controller implements is registered.
  const has = (name) => typeof controller[name] === 'function'
  const guarded = (name) =>
    requireAuth((req, res) => controller[name](req, res), authConfig.secret)

  router.post('/api/register', (req, res) => controller.register(req, res))
  router.post('/api/login', (req, res) => controller.login(req, res))
  router.post('/api/auth/refresh', (req, res) => controller.refresh(req, res))
  router.post('/api/auth/logout', (req, res) => controller.logout(req, res))
  router.get('/api/auth/verify-email', (req, res) => {
    // Browsers (the link in the email) get a themed page; API clients keep JSON.
    if (wantsHtml(req)) {
      res.json = (body) => {
        const ok = body?.ok === true
        res.setHeader('Content-Type', 'text/html')
        res.end(
          renderStatusPage({
            tone: ok ? 'success' : 'error',
            title: ok ? 'Email verified' : 'Verification failed',
            message: ok
              ? (body?.message ?? 'Your email is verified. You can now log in.')
              : (body?.error ??
                body?.message ??
                'This link is invalid or has expired.'),
            actions: ok
              ? [
                  { label: 'Log in', href: '/login' },
                  { label: 'Go home', href: '/' },
                ]
              : [{ label: 'Go home', href: '/' }],
          }),
        )
      }
    }
    return controller.verifyEmail(req, res)
  })
  router.post('/api/auth/forgot-password', (req, res) =>
    controller.forgotPassword(req, res),
  )
  router.post('/api/auth/reset-password', (req, res) =>
    controller.resetPassword(req, res),
  )
  // With roles and permissions (app/permissions), the user carries its
  // access snapshot for can() and hasRole() in the browser.
  const appPermissions = await loadAppPermissions(baseDir)
  router.get(
    '/api/me',
    requireAuth(withAccess(appPermissions, (req, res) => controller.me(req, res)), authConfig.secret),
  )
  if (has('resendVerification')) {
    router.post('/api/auth/resend-verification', (req, res) =>
      controller.resendVerification(req, res),
    )
  }
  if (has('sessions')) router.get('/api/auth/sessions', guarded('sessions'))
  if (has('revokeSession')) {
    router.delete('/api/auth/sessions/:id', guarded('revokeSession'))
  }
  if (has('logoutAll')) router.post('/api/auth/logout-all', guarded('logoutAll'))
  if (has('changePassword')) {
    router.post('/api/auth/change-password', guarded('changePassword'))
  }
  // Social sign-in (Google, GitHub, ...). Plain GET navigations: the
  // browser goes to the provider and comes back to the callback.
  if (has('oauthStart') && has('oauthCallback')) {
    router.get('/api/auth/providers', (req, res) => controller.oauthProviders(req, res))
    router.get('/api/auth/oauth/:provider', (req, res) => controller.oauthStart(req, res))
    router.get('/api/auth/oauth/:provider/callback', (req, res) =>
      controller.oauthCallback(req, res),
    )
  }

  return true
}

// The devtools hook goes in <head> so it is installed before the page
// script registers anything (see @tylix/compiler runtime/devtoolsHook.js).
let devtoolsHookTag = null
function devtoolsHook() {
  if (devtoolsHookTag === null) {
    try {
      const file = fileURLToPath(
        import.meta.resolve('@tylix/compiler/src/runtime/devtoolsHook.js'),
      )
      devtoolsHookTag = `<script>${readFileSync(file, 'utf-8')}</script>`
    } catch {
      devtoolsHookTag = '' // older compiler without the hook
    }
  }
  return devtoolsHookTag
}

function injectHmrScript(html) {
  const withHook = html.includes('</head>')
    ? html.replace('</head>', `${devtoolsHook()}</head>`)
    : html
  return withHook.replace('</body>', `${HMR_CLIENT_SCRIPT}</body>`)
}

async function walkPagesDir(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name === 'components') continue
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await walkPagesDir(fullPath)))
    } else if (
      entry.name.endsWith('.tyx') &&
      entry.name !== '_layout.tyx' &&
      entry.name !== NOT_FOUND_FILE
    ) {
      files.push(fullPath)
    }
  }
  return files
}

// posts/[id].tyx        -> /posts/:id
// posts/Index.tyx        -> /posts
// users/[id]/Profile.tyx -> /users/:id/profile
// Home.tyx                -> /home (root "/" is handled separately below)
function filePathToRoute(pagesDir, filePath) {
  const relative = path.relative(pagesDir, filePath).replace(/\.tyx$/, '')
  const segments = relative.split(path.sep)

  const routeSegments = segments
    .map((segment, i) => {
      const isLast = i === segments.length - 1
      if (isLast && segment === 'Index') return null

      const dynamicMatch = /^\[(.+)\]$/.exec(segment)
      if (dynamicMatch) return `:${dynamicMatch[1]}`

      return segment.toLowerCase()
    })
    .filter((segment) => segment !== null)

  const routePath = '/' + routeSegments.join('/')
  return routePath.length > 1 ? routePath.replace(/\/$/, '') : routePath
}

// Registration order matters for Router.match() (first match wins), so
// routes with fewer dynamic (":param") segments must register before
// routes with more -- otherwise a dynamic segment like :id can shadow
// a real static route (e.g. /posts/create being wrongly captured by
// /posts/:id) purely based on filesystem read order.
function bySpecificity(a, b) {
  const dynamicCount = (routePath) => (routePath.match(/:/g) || []).length
  return dynamicCount(a.routePath) - dynamicCount(b.routePath)
}

// Walks up from the page's own directory toward pagesDir looking for
// the nearest _layout.tyx. Closest layout wins -- layouts do not
// compose/nest, so a page under app/pages/admin/ uses only
// app/pages/admin/_layout.tyx if present, never both that and the
// root app/pages/_layout.tyx together.
//
// Returns { source, imports, file }. `file` is the layout's own path:
// relative imports inside a layout resolve against ITS folder, not the
// page's.
async function findLayoutForFile(pagesDir, filePath, extractImports) {
  let dir = path.dirname(filePath)
  while (true) {
    const layoutPath = path.join(dir, '_layout.tyx')
    if (await pathExists(layoutPath)) {
      const raw = await fs.readFile(layoutPath, 'utf-8')
      const { imports, source } = extractImports(raw)
      return { source, imports, file: layoutPath }
    }
    if (dir === pagesDir) return null
    dir = path.dirname(dir)
  }
}

// Adds "In <label>: " to an error message once, so a failure inside a
// component or layout says which file it came from.
function labelError(err, label) {
  if (err && typeof err.message === 'string' && !err.message.startsWith('In ')) {
    err.message = `In ${label}: ${err.message}`
  }
  return err
}

// Merges component sources into `target`. The registry is flat per
// page, so one name can only mean one component: the same name backed
// by different source text is a hard error, not a silent overwrite.
function mergeComponents(target, owners, incoming, from) {
  for (const [name, text] of Object.entries(incoming)) {
    if (Object.hasOwn(target, name) && target[name] !== text) {
      throw new Error(
        `Component "${name}" is imported differently by ${owners[name]} and ${from}; give one of them another name ("import X as Y" for packages, a different local name for files)`,
      )
    }
    target[name] = text
    owners[name] = from
  }
}

const warnedOnce = new Set()
function warnOnce(message) {
  if (warnedOnce.has(message)) return
  warnedOnce.add(message)
  console.warn(message)
}

// "admin-panel" / "admin_panel" -> "AdminPanel"
const pascalSegment = pascalCase

// Everything under app/pages/components/, at any depth.
//
// Tag names: a file's name is its tag (Card.tyx -> <Card>). When two
// files share a name in different folders:
//   - the shallowest one keeps the bare name, if it is unambiguous;
//   - at equal depth NEITHER gets the bare name (a silent winner is how
//     the wrong card ends up on a page) and a warning says so;
//   - every file in the clashing group is also registered under a
//     folder-qualified name: a/Card.tyx -> <ACard>, admin/forms/Input.tyx
//     -> <AdminFormsInput>.
// Names that are not clashing get no alias, because every registered
// component is compiled into every page.
//
// Each component file's own imports (packages, relative files) are
// resolved against that file's folder. Returns
//   { components, imported }
// where `imported` holds what those imports pulled in.
async function loadComponents(
  pagesDir,
  { baseDir, extractImports, resolveImportedComponents },
) {
  const componentsDir = path.join(pagesDir, 'components')
  if (!(await pathExists(componentsDir))) {
    return { components: {}, imported: {} }
  }

  const files = []
  async function walk(dir, segments) {
    const entries = (await fs.readdir(dir, { withFileTypes: true })).sort(
      (a, b) => a.name.localeCompare(b.name),
    )
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(fullPath, [...segments, entry.name])
      } else if (entry.name.endsWith('.tyx')) {
        files.push({
          fullPath,
          segments,
          base: entry.name.replace(/\.tyx$/, ''),
          rel: path.relative(baseDir, fullPath),
          source: '',
        })
      }
    }
  }
  await walk(componentsDir, [])

  const imported = {}
  const importedFrom = {}

  for (const f of files) {
    const raw = await fs.readFile(f.fullPath, 'utf-8')
    try {
      // Import lines are blanked out (keeping line numbers) before the
      // text ever reaches the Lexer/Parser.
      const { imports, source } = extractImports(raw)
      f.source = source
      if (imports.length > 0) {
        const resolved = await resolveImportedComponents(imports, {
          baseDir,
          fromFile: f.fullPath,
        })
        mergeComponents(imported, importedFrom, resolved, f.rel)
      }
    } catch (err) {
      throw labelError(err, f.rel)
    }
  }

  const byBase = new Map()
  for (const f of files) {
    if (!byBase.has(f.base)) byBase.set(f.base, [])
    byBase.get(f.base).push(f)
  }

  const components = {}
  for (const [base, group] of byBase) {
    group.sort(
      (a, b) =>
        a.segments.length - b.segments.length ||
        a.fullPath.localeCompare(b.fullPath),
    )
    const best = group[0]
    const tied =
      group.length > 1 && group[1].segments.length === best.segments.length

    if (!tied) components[base] = best.source

    if (group.length > 1) {
      const aliases = group.map(
        (f) => f.segments.map(pascalSegment).join('') + f.base,
      )
      warnOnce(
        tied
          ? `[tylix] Several components are named "${base}" (${group.map((f) => f.rel).join(', ')}). ` +
              `"<${base}>" is not registered because it is ambiguous; use ${aliases.map((a) => `<${a}>`).join(' / ')} or import one explicitly.`
          : `[tylix] "<${base}>" resolves to ${best.rel}; the other "${base}" components are available as ${aliases
              .slice(1)
              .map((a) => `<${a}>`)
              .join(', ')}.`,
      )
      group.forEach((f, i) => {
        const qualified = aliases[i]
        if (f.segments.length > 0 && !Object.hasOwn(components, qualified)) {
          components[qualified] = f.source
        }
      })
    }
  }

  return { components, imported }
}

function renderProductionErrorPage(requestId) {
  return renderStatusPage({
    code: '500',
    title: 'Something went wrong',
    message: "This page couldn't be displayed. Please try again in a moment.",
    requestId,
    actions: [{ label: 'Go home', href: '/' }],
  })
}

async function collectNotFoundFiles(dir, segments = [], found = []) {
  const entries = await fs
    .readdir(dir, { withFileTypes: true })
    .catch(() => [])
  for (const entry of entries) {
    if (entry.isFile() && entry.name === NOT_FOUND_FILE) {
      found.push({ segments, file: path.join(dir, entry.name) })
    } else if (entry.isDirectory() && entry.name !== 'components') {
      const dynamic = /^\[(.+)\]$/.exec(entry.name)
      const segment = dynamic ? `:${dynamic[1]}` : entry.name.toLowerCase()
      await collectNotFoundFiles(
        path.join(dir, entry.name),
        [...segments, segment],
        found,
      )
    }
  }
  return found
}

// The deepest not-found file whose folder prefix matches the URL.
function pickNotFound(found, urlPath) {
  let decoded
  try {
    decoded = decodeURIComponent(urlPath)
  } catch {
    return null
  }
  const parts = decoded
    .split('/')
    .filter(Boolean)
    .map((s) => s.toLowerCase())

  let best = null
  for (const item of found) {
    const { segments } = item
    if (segments.length > parts.length) continue
    const matches = segments.every(
      (seg, i) => seg.startsWith(':') || seg === parts[i],
    )
    if (matches && (!best || segments.length > best.segments.length)) {
      best = item
    }
  }
  return best ? best.file : null
}

async function registerPageRoutes(
  router,
  baseDir,
  { hotReloadCompiler, production, compilerOptions, loadingBar = true, channelsPort = 6001, permissionsEnforced = false, extraHead = '', loadingScreen = true, events },
) {
  const pagesDir = path.join(baseDir, 'app', 'pages')
  if (!(await pathExists(pagesDir))) {
    return { routes: [], renderNotFound: null }
  }

  // ---- Dev caches ---------------------------------------------------
  // Dev used to type-check, re-parse every component and recompile the
  // page on every request (~0.8 s a page on a large app). Now:
  //   - rendered HTML is cached per page and params until the dev server's
  //     file watcher calls invalidate() (any save under app/), or the
  //     page file itself changed;
  //   - type checks run on a worker thread (pageTypechecker.js). A page
  //     renders at once; if its check finds errors, its cache entry is
  //     dropped and the browser reloads into the error page.
  let generation = 0
  const htmlCache = new Map() // `${file}\0${params}` -> { html, generation, mtimeMs, stylesheets }
  let componentsCache = null // { generation, value }
  const devTypecheck = !production && (await detectLanguage(baseDir)) === 'typescript'
  const typechecker = devTypecheck
    ? createPageTypechecker({
        entryUrl: () => (compilerEntryUrlForWorker ? `${compilerEntryUrlForWorker}?g=${generation}` : null),
        onErrors(file) {
          for (const key of htmlCache.keys()) {
            if (key.startsWith(file + '\0')) htmlCache.delete(key)
          }
          events?.emit('page-errors', file)
        },
      })
    : null
  let compilerEntryUrlForWorker = null

  function invalidate() {
    generation++
    htmlCache.clear()
    componentsCache = null
  }

  const files = (await walkPagesDir(pagesDir)).filter((f) => !isErrorPageFile(pagesDir, f))

  const staticCompiler = hotReloadCompiler
    ? null
    : await import('@tylix/compiler')

  const compilerEntryUrl = hotReloadCompiler
    ? await resolveCompilerEntryUrl(baseDir)
    : null
  compilerEntryUrlForWorker = compilerEntryUrl

  // Everything that doesn't depend on the request: the cleaned page
  // source, layout, components, API helpers, stylesheets. `ctx.source`
  // is set as soon as it's known so a failure later still gets a code
  // frame in the dev error page.
  async function preparePage(filePath, ctx) {
    const {
      renderPageDocument,
      diagnoseTyx,
      transpileTsToJs,
      extractImports,
      resolveImportedComponents,
    } = hotReloadCompiler
      ? await import(`${compilerEntryUrl}?t=${Date.now()}`)
      : staticCompiler

    const pageLabel = path.relative(baseDir, filePath)

    const rawSource = await fs.readFile(filePath, 'utf-8')
    ctx.source = rawSource // so an import error still gets a code frame

    let pageImports
    let source
    try {
      ;({ imports: pageImports, source } = extractImports(rawSource))
    } catch (err) {
      throw labelError(err, pageLabel)
    }
    ctx.source = source

    // Production skips this: `tylix build` already typechecked every
    // page. Dev parses the page here (~10 ms), so a syntax error shows at
    // once, and runs the TypeScript check (~600 ms) on the worker, blocking
    // only on a result it already has.
    if (typechecker) {
      let diagnostics = diagnoseTyx(rawSource, { language: compilerOptions, typecheck: false }).diagnostics
      if (diagnostics.length === 0) {
        const apiHelpersSource = await loadApiHelpersForTypecheck(baseDir)
        diagnostics = typechecker.lookup(filePath, rawSource, {
          language: compilerOptions,
          apiHelpersSource,
        })
      }
      if (diagnostics?.length > 0) {
        const message = diagnostics
          .map((d) => `Line ${d.line}: ${d.message}`)
          .join('\n')
        const kind = diagnostics.every((d) => d.origin === 'typecheck')
          ? 'TypeScript errors'
          : 'Compile errors'
        const err = new Error(`${kind} in ${filePath}:\n${message}`)
        // Already placed: the error page shows each one in its spot.
        err.diagnostics = diagnostics.map((d) => ({
          ...d,
          file: filePath,
          source: rawSource,
        }))
        throw err
      }
    }

    let layoutResult
    try {
      layoutResult = await findLayoutForFile(pagesDir, filePath, extractImports)
    } catch (err) {
      throw labelError(err, `the layout for ${pageLabel}`)
    }
    const layout = layoutResult ? layoutResult.source : null

    // Imports are resolved PER FILE: a relative path like "./a/Card"
    // only means something relative to the file that wrote it.
    const explicit = {}
    const explicitFrom = {}
    try {
      mergeComponents(
        explicit,
        explicitFrom,
        await resolveImportedComponents(pageImports, {
          baseDir,
          fromFile: filePath,
        }),
        pageLabel,
      )
    } catch (err) {
      throw labelError(err, pageLabel)
    }
    if (layoutResult) {
      const layoutLabel = path.relative(baseDir, layoutResult.file)
      try {
        mergeComponents(
          explicit,
          explicitFrom,
          await resolveImportedComponents(layoutResult.imports, {
            baseDir,
            fromFile: layoutResult.file,
          }),
          layoutLabel,
        )
      } catch (err) {
        throw labelError(err, layoutLabel)
      }
    }

    // Every component under app/pages/components, parsed. Shared by all
    // pages until the next save (dev) or for good (production prepares
    // each page once anyway).
    if (!componentsCache || componentsCache.generation !== generation) {
      componentsCache = {
        generation,
        value: await loadComponents(pagesDir, {
          baseDir,
          extractImports,
          resolveImportedComponents,
        }),
      }
    }
    const { components: localComponents, imported: componentImported } =
      componentsCache.value

    // Precedence, lowest to highest:
    //   1. things components import (packages / relative files)
    //   2. components discovered under app/pages/components/
    //      (a project can always override a package component by adding
    //      its own file)
    //   3. what the page or its layout imports explicitly
    const components = {
      ...componentImported,
      ...localComponents,
      ...explicit,
    }

    const apiHelpers = await loadApiHelpers(baseDir, transpileTsToJs)

    // Dev re-checks public/ on every request, so a Tailwind build that
    // finishes after startup is picked up on the next reload.
    const stylesheets = await resolveStylesheets(baseDir)

    return {
      renderPageDocument,
      source,
      layout,
      components,
      apiHelpers,
      channelsPort,
      stylesheets,
    }
  }

  // Dev prepares on every request (so edits show up immediately).
  // Production prepares once per page and reuses the result; a failed
  // preparation is not cached, so a transient error can recover.
  const preparedCache = new Map()
  function getPrepared(filePath, ctx) {
    if (!production) return preparePage(filePath, ctx)
    let promise = preparedCache.get(filePath)
    if (!promise) {
      promise = preparePage(filePath, ctx).catch((err) => {
        preparedCache.delete(filePath)
        throw err
      })
      preparedCache.set(filePath, promise)
    }
    return promise
  }

  async function renderFileSafely(filePath, params = {}, { requestId, path: urlPath = '/', errorPage = false } = {}) {
    const ctx = { source: null }
    let cacheKey = null
    let mtimeMs = 0
    let stylesheets = null
    // Error pages get per-request props (request id, path): never cached.
    if (!production && !errorPage) {
      cacheKey = `${filePath}\0${JSON.stringify(params)}`
      try {
        mtimeMs = (await fs.stat(filePath)).mtimeMs
      } catch {}
      // A Tailwind rebuild changes the stylesheet URLs, not the page.
      stylesheets = (await resolveStylesheets(baseDir)).join(' ')
      const hit = htmlCache.get(cacheKey)
      if (hit && hit.generation === generation && hit.mtimeMs === mtimeMs && hit.stylesheets === stylesheets) {
        return { html: hit.html, ok: true }
      }
    }
    const startedAt = generation
    try {
      const prepared = await getPrepared(filePath, ctx)
      const html = await prepared.renderPageDocument(
        prepared.source,
        prepared.components,
        {
          layout: prepared.layout,
          props: params,
          apiHelpers: prepared.apiHelpers,
          channelsPort: prepared.channelsPort,
          stylesheets: prepared.stylesheets,
          language: compilerOptions,
          loadingBar,
          permissionsEnforced,
          extraHead,
          loadingScreen,
        },
      )
      if (production) return { html, ok: true }
      const devHtml = injectHmrScript(html)
      // Not cached if a save landed while it rendered.
      if (cacheKey && startedAt === generation) {
        if (htmlCache.size >= 500) htmlCache.delete(htmlCache.keys().next().value)
        htmlCache.set(cacheKey, { html: devHtml, generation, mtimeMs, stylesheets })
      }
      return { html: devHtml, ok: true }
    } catch (err) {
      if (production) {
        console.error(
          `[tylix] Error rendering ${path.relative(baseDir, filePath)}${requestId ? ` (request ${requestId})` : ''}:`,
          err,
        )
        // The app's errors/500.tyx, unless that is the page that broke.
        const custom = errorPage
          ? null
          : await renderAppErrorPage({ id: requestId, url: urlPath }, 500, {
              ...describeStatus(500, "This page couldn't be displayed. Please try again in a moment."),
              requestId,
            })
        return { html: custom ?? renderProductionErrorPage(requestId), ok: false }
      }
      const diagnostics = await locateCompileError(err, {
        baseDir,
        pageFile: filePath,
        compilerOptions,
      }).catch(() => null)
      // The HMR script is injected here too, so fixing the file
      // reloads the page instead of leaving the error up.
      return {
        html: injectHmrScript(
          renderErrorPage(err, {
            file: filePath,
            source: ctx.source,
            diagnostics,
            baseDir,
          }),
        ),
        ok: false,
      }
    }
  }

  const entries = files
    .map((filePath) => ({
      filePath,
      routePath: filePathToRoute(pagesDir, filePath),
    }))
    .sort(bySpecificity)

  const registered = []
  for (const { filePath, routePath } of entries) {
    router.get(routePath, async (req, res) => {
      res.setHeader('Content-Type', 'text/html')
      const { html, ok } = await renderFileSafely(filePath, req.params, { requestId: req.id, path: req.url })
      if (!ok) res.status(500)
      res.end(html)
    })
    registered.push(routePath)
  }

  const homeFile = path.join(pagesDir, 'Home.tyx')
  if (files.includes(homeFile)) {
    router.get('/', async (req, res) => {
      res.setHeader('Content-Type', 'text/html')
      const { html, ok } = await renderFileSafely(homeFile, req.params, { requestId: req.id, path: req.url })
      if (!ok) res.status(500)
      res.end(html)
    })
  }

  // Renders the closest _not-found.tyx for an unmatched URL, with status 404.
  // Dev re-scans on every miss, so adding the file needs no restart.
  // Production scans once.
  let notFoundCache = null
  async function renderNotFound(req, res) {
    let found
    if (production && notFoundCache) {
      found = notFoundCache
    } else {
      found = await collectNotFoundFiles(pagesDir)
      if (production) notFoundCache = found
    }

    const file = pickNotFound(found, String(req.url).split('?')[0])
    if (!file) {
      // No _not-found.tyx for this URL: errors/404.tyx (or 4xx.tyx).
      const html = await renderAppErrorPage(req, 404, describeStatus(404))
      if (html === null) return false
      res.status(404)
      res.setHeader('Content-Type', 'text/html')
      res.end(html)
      return true
    }

    const { html, ok } = await renderFileSafely(file, {}, { requestId: req.id, path: req.url })
    res.status(ok ? 404 : 500)
    res.setHeader('Content-Type', 'text/html')
    res.end(html)
    return true
  }

  // ---- Error pages ---------------------------------------------------
  // Production looks each status up once; dev checks the disk every
  // time, so adding errors/503.tyx needs no restart.
  const errorPageLookups = new Map()
  async function errorPageFor(status) {
    if (production && errorPageLookups.has(status)) return errorPageLookups.get(status)
    let found = null
    for (const name of errorPageCandidates(status)) {
      const file = path.join(pagesDir, ERRORS_DIR, name)
      if (await pathExists(file)) {
        found = file
        break
      }
    }
    if (production) errorPageLookups.set(status, found)
    return found
  }

  // The HTML of the app's page for `status`, or null when it has none (or,
  // in production, when that page itself fails: the caller then sends the
  // built-in page). In dev a broken error page shows the dev error page,
  // so it can be fixed.
  //
  // The page receives these props (declare the ones it uses):
  //   status: number, code: string, title: string, message: string,
  //   requestId: string, path: string
  async function renderAppErrorPage(req, status, info = {}) {
    const file = await errorPageFor(status)
    if (!file) return null
    const urlPath = String(req?.url ?? '/').split('?')[0]
    const props = {
      status,
      code: info.code ?? String(status),
      title: info.title ?? describeStatus(status).title,
      message: info.message ?? describeStatus(status).message,
      requestId: info.requestId ?? '',
      path: info.path ?? urlPath,
    }
    const { html, ok } = await renderFileSafely(file, props, {
      requestId: req?.id,
      path: urlPath,
      errorPage: true,
    })
    if (!ok && production) return null
    return html
  }

  if (typechecker) typechecker.warm({ language: compilerOptions })

  // Dev: render the home page (or the first page) once in the background,
  // so the shared component compile is done before the first visit.
  async function prewarm() {
    const file = files.includes(homeFile) ? homeFile : entries[0]?.filePath
    if (file) await renderFileSafely(file, {}).catch(() => {})
  }

  return {
    routes: registered,
    renderNotFound,
    invalidate,
    prewarm,
    renderAppErrorPage,
    close: () => typechecker?.close(),
  }
}

// Refuses to run production with a missing or default auth secret --
// the default is public (it's in the framework source), so anyone
// could forge tokens.
function assertProductionConfig(config) {
  const secret = config?.auth?.secret
  if (!secret || secret === DEV_AUTH_SECRET) {
    throw new Error(
      'auth.secret is missing or still the public default dev secret. ' +
        'Set AUTH_SECRET in the environment before running `tylix start`.',
    )
  }
}

// Builds the router and everything behind it, shared by `tylix dev`
// and `tylix start`. Returns the pieces the caller needs to create the
// Server; the caller owns HMR, file watching, banners and listening.
//
// frontend: false builds the API only (no pages, no Vite): for tools such
// as tinker that need every backend route without serving a frontend.
export async function createApp(
  baseDir,
  { production = false, hotReloadCompiler = false, frontend = true, static: staticExport = false } = {},
) {
  await loadEnv(baseDir)
  const language = await detectLanguage(baseDir)
  const config = await loadConfig(baseDir, language)
  // Plugins first: their config() hooks may change anything below.
  const plugins = await preparePlugins(baseDir, config)
  if (production && !staticExport) assertProductionConfig(config)
  const serverOptions = configureObservability(config)

  // Compiler switches from the project config, e.g. { not: 'loose' }.
  // Omitted means legacy behaviour. Not to be confused with `language`
  // above, which is 'typescript' | 'javascript'.
  const compilerOptions = config.compiler ?? {}

  await bootstrapDatabase()
  const store = await openStore(config)

  const features = await discoverFeatures(baseDir)
  const router = new Router()

  // Routes registered through `recorded` are logged for the dev banner.
  // The real `router` is what the server uses.
  const recorder = createRouteRecorder(router)
  const recorded = recorder.router

  const authWrap = (handler) => requireAuth(handler, config.auth?.secret, { hydrate: config.auth?.hydrate })
  const pluginContext = (plugin) => ({
    name: plugin.name,
    baseDir,
    config,
    production,
    router: recorded,
    use: (middleware) => router.use(middleware),
    auth: authWrap,
    logger: logger.child({ plugin: plugin.name }),
    addReadinessCheck: (name, check, options) => addReadinessCheck(`${plugin.name}:${name}`, check, options),
  })
  recorder.setSource('plugin')
  await plugins.runWith('register', (plugin) => [pluginContext(plugin)])

  recorder.setSource('routes')
  await loadCustomRoutes(recorded, baseDir, {
    secret: config.auth?.secret,
    hydrate: config.auth?.hydrate,
  })

  await registerRouteFiles(recorded, baseDir, {
    secret: config.auth?.secret,
    hydrate: config.auth?.hydrate,
  })

  recorder.setSource('feature')
  registerFeatureRoutes(recorded, features, {
    secret: config.auth?.secret,
    hydrate: config.auth?.hydrate,
  })

   // Lists table names, so it is a dev tool like the mail routes below.
  if (!production) {
    router.get('/api/_tylix/features', (req, res) => {
      res.json({
        data: features
          .filter((f) => f.manifest.table !== 'posts')
          .map((f) => ({
            name: f.manifest.name,
            table: f.manifest.table,
          })),
      })
    })
  }

  // Mail logs hold password-reset, verification and invite links, and
  // MailLog.recent() returns every user's mail, not just the caller's.
  // So these dev tools are never registered in production, where they
  // answer 404. A logged-in check alone isn't enough: any signed-in
  // user could read everyone else's links.
  if (!production) {
    router.get('/api/_tylix/mail-logs', async (req, res) => {
      const logs = await MailLog.recent(50)
      res.json({ data: logs })
    })

    router.post('/api/_tylix/test-mail', async (req, res) => {
      const { Mail } = await import('@tylix/mail')
      const result = await Mail.send(
        {
          to: 'test@example.com',
          subject: 'Test Email',
          view: 'test',
          data: { name: 'World' },
        },
        config.mail,
      )
      res.json({ result })
    })
  }

  recorder.setSource('auth')
  const authEnabled = await registerAuthRoutes(
    recorded,
    baseDir,
    config.auth,
    config.mail,
    config.app?.url,
  )

  // Plugin routes come after the app's own API routes (the first match
  // wins, so the app can override a plugin) and before pages.
  recorder.setSource('plugin')
  await plugins.runWith('routes', (plugin) => [recorded, pluginContext(plugin)])

  // Installable app and offline support (pwa in tylix.config): the
  // manifest and service worker, before any page can claim those paths.
  const pwa = frontend ? await createPwa(baseDir, config, { production }) : null
  pwa?.routes(router)

  // frontend.driver in tylix.config picks who renders pages. "tylix" (the
  // default, and what every existing project gets) is the native .tyx
  // compiler. Anything else is a hosted frontend served through Vite.
  const frontendDriver = resolveFrontendDriver(config)
  let pageRoutes = []
  let renderNotFound = null
  let pages = null
  // 'page-errors' (file): a background type check found errors in a page.
  const events = new EventEmitter()
  let frontendHost = null
  const resolveSession = createSessionResolver(router)
  const internalFetch = createInternalFetch(router)
  const protectedPaths = config.frontend?.protected ?? []
  const loginPath = config.frontend?.loginPath ?? '/login'

  if (!frontend) {
    // API only: no page routes, no frontend host.
  } else if (frontendDriver === NATIVE_DRIVER) {
    pages = await registerPageRoutes(
      router,
      baseDir,
      {
        hotReloadCompiler,
        production,
        compilerOptions,
        loadingBar: config.loadingBar !== false,
        channelsPort: config.channels.port,
        permissionsEnforced: await hasAppPermissions(baseDir),
        extraHead: pwa?.head ?? '',
        loadingScreen: config.loadingScreen !== false,
        events,
      },
    )
    pageRoutes = pages.routes
    renderNotFound = pages.renderNotFound
    // The Server renders app/pages/errors/<status>.tyx through this for
    // its own error responses (404s, abort(), crashes).
    if (pages.renderAppErrorPage) serverOptions.errorPage = pages.renderAppErrorPage
  } else {
    frontendHost = await createFrontendHost(baseDir, {
      driver: frontendDriver,
      production,
      config,
      extraHead: pwa?.head ?? '',
    })
    // Error statuses on browser navigations (abort(403), a crash in
    // production, ...) render the app's own pages/errors/ page: its
    // index.html with the error embedded, at the error's status.
    //
    // Only for apps that have that folder (new starters do). An older app
    // would ignore the embedded error and show its normal route at the
    // error status, which is worse than the built-in page it gets instead.
    const errorPagesDir = path.join(resolveViewsDir(baseDir), 'pages', 'errors')
    let hasErrorPages = existsSync(errorPagesDir)
    serverOptions.errorPage = async (req, status, info) => {
      if (!production) hasErrorPages = existsSync(errorPagesDir)
      if (!hasErrorPages) return null
      const session = authEnabled ? ((await resolveSession(req).catch(() => null)) ?? { user: null }) : null
      return frontendHost.renderErrorDocument(req, {
        error: { ...info, status, requestId: info.requestId ?? '' },
        session,
        load: (url) => internalFetch(req, url),
      })
    }
  }

  if (!frontendHost && pageRoutes.length === 0 && features.length === 0) {
    router.get('/', (req, res) => {
      res.json({
        message: production
          ? 'Tylix server running'
          : 'Tylix dev server running',
        features: [],
        auth: authEnabled
          ? [
              '/api/register',
              '/api/login',
              '/api/auth/refresh',
              '/api/auth/logout',
              '/api/auth/verify-email',
              '/api/auth/forgot-password',
              '/api/auth/reset-password',
              '/api/auth/resend-verification',
              '/api/auth/sessions',
              '/api/auth/logout-all',
              '/api/auth/change-password',
              '/api/me',
            ]
          : [],
      })
    })
  }

  registerOperationsRoutes(router, config)

  const app = {
    router,
    config,
    // For new Server(app.router, { ...app.serverOptions }): logging and
    // metrics as the settings say.
    serverOptions,
    features,
    pageRoutes,
    routes: recorder.routes,
    authEnabled,
    frontend: {
      driver: frontendDriver,
      label: frontendHost ? frontendHost.label : 'Tylix',
      host: frontendHost,
    },
    store,
    plugins,
    events,
    // Dev: drop cached page renders after a save (the file watcher calls it).
    invalidatePages() {
      pages?.invalidate?.()
    },
    prewarmPages() {
      return pages?.prewarm?.()
    },
    async close() {
      await pages?.close?.()
      await plugins.close()
      await frontendHost?.close()
      await store.close()
    },
    notFoundHandler: async (req, res) => {
      if (await serveStaticAsset(req, res, baseDir, { production })) return true

      // A hosted frontend gets everything that isn't the API: its modules
      // and assets first, then index.html for any browser navigation, so
      // its own router handles the URL (and its own 404 page).
      if (frontendHost && !String(req.url).startsWith('/api/')) {
        if (await frontendHost.handle(req, res)) return true
        if (wantsHtml(req)) {
          const pathname = String(req.url).split('?')[0]
          // A URL with a broken %-escape can't be routed by anyone. Thrown
          // as a URIError, the server answers it with a 400 page instead of
          // the frontend failing on it with a 500.
          decodeURIComponent(pathname)
          // With auth, the page always learns the session: the user, or
          // { user: null } when there's no valid access token (the client
          // then still checks in the background, since a refresh token may
          // bring the session back).
          const session = authEnabled
            ? ((await resolveSession(req)) ?? { user: null })
            : null

          // Guests never get the HTML of a protected page. See session.js
          // for why this sends them to login with ?next= rather than
          // deciding they are logged out for good.
          if (
            !session?.user &&
            pathname !== loginPath &&
            isProtectedPath(protectedPaths, pathname)
          ) {
            res.statusCode = 302
            res.setHeader('Location', loginRedirectLocation(loginPath, req.url))
            res.setHeader('Cache-Control', 'no-store')
            res.end()
            return true
          }

          // SSR loads the data a page asks for through the app's own API
          // routes, in-process and as this visitor.
          await frontendHost.serveHtml(req, res, {
            session,
            load: (url) => internalFetch(req, url),
          })
          return true
        }
      }

      // Browser navigations only. /api/* and fetch calls keep the JSON 404.
      if (wantsHtml(req) && !String(req.url).startsWith('/api/')) {
        if (renderNotFound && (await renderNotFound(req, res))) return true

        res.status(404)
        res.setHeader('Content-Type', 'text/html')
        res.end(
          renderStatusPage({
            tone: 'notfound',
            code: '404',
            title: 'Page not found',
            message:
              "The page you're looking for doesn't exist or has been moved.",
            actions: [{ label: 'Go home', href: '/' }],
          }),
        )
        return true
      }
      return false
    },
  }

  await plugins.run('boot', app)
  return app
}