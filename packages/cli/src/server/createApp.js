import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  Router,
  addVary,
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
import { loadConfig, loadEnv, detectLanguage, exists as pathExists } from '@tylix/shared'
import { bootstrapDatabase } from '../bootstrap.js'
import { configureObservability, registerOperationsRoutes } from './observability.js'
import { openStore } from './store.js'
import { preparePlugins } from './plugins.js'
import { HMR_CLIENT_SCRIPT, RUNTIME_ERROR_OVERLAY_SCRIPT } from '../hotReload.js'
import { renderErrorPage } from '../utils/error-page.js'
import { locateCompileError } from './locateError.js'
import { createDevLocator } from './devLocate.js'
import { renderStatusPage, wantsHtml } from '../utils/status-page.js'
import { backendDriver } from './backends/index.js'
import { createBackendSupervisor, leaveFiles } from './backends/compiled.js'
import { createRouteRecorder } from './routeRecorder.js'
import { normalizeRouteRules } from '@tylix/router/rules'
import { localePrefixSettings, matchLocalized } from '@tylix/router/locales'
import { createMatcher } from '@tylix/router/match'
import { GENERATED_PUBLIC_DIR, seoFiles, sitemapSettings, withLocales } from './sitemap.js'
import { MIME_TYPES } from '../utils/mime.js'
import { staticFiles } from './staticFiles.js'
import {
  NATIVE_DRIVER,
  createFrontendHost,
  resolveFrontendDriver,
} from '../frontend/frontendHost.js'
import { loadAppPermissions, withAccess } from './permissions.js'
import { createPwa } from './pwa.js'
import { resolveStylesheets } from './assetVersion.js'
import { createPageTypechecker } from './pageTypechecker.js'
import {
  ERRORS_DIR,
  assemblePage,
  collectNotFoundFiles,
  discoverPages,
  findLoadingFile,
  errorPageCandidates,
  labelError,
  loadApiHelpers,
  loadApiHelpersForTypecheck,
  loadComponents,
  pickNotFound,
} from './pageSources.js'
import { ASSETS_PATH, compressAsset, loadPageBundle, pageRenderSettings, sharedComponents } from './pageBundle.js'
import { pageRouteTable, registerRedirects, resolveRedirects } from './pageRoutes.js'
import { createPageSsr, endPage, localeCookie, navigationTarget, wantsServerRender } from './pageSsr.js'
import { createPageGuard, isNavigationFetch, sendGuardAnswer } from './pageGuard.js'

export { errorPageCandidates, isErrorPageFile } from './pageSources.js'
import {
  createInternalFetch,
  createSessionResolver,
  loginRedirectLocation,
} from '../frontend/session.js'


const DEV_AUTH_SECRET = 'tylix-dev-secret-change-me'

// Every worker would print the same warning; once per process is enough.
const warned = new Set()
function warnOnce(message) {
  if (warned.has(message)) return
  warned.add(message)
  console.warn(message)
}

async function resolveCompilerEntryUrl(baseDir) {
  const pkgDir = path.join(baseDir, 'node_modules', '@tylix', 'compiler')
  const realPkgDir = await fs.realpath(pkgDir)
  return pathToFileURL(path.join(realPkgDir, 'src', 'index.js')).href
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
  // Passkeys and sessions (the browser client only, not the server's code):
  //   import { createAuthClient } from '/_tylix/auth/client.js'
  { prefix: '/_tylix/auth/', pkg: ['@tylix', 'auth'], dir: 'src/client' },
]

// Maps a URL to a file inside one of PACKAGE_ASSET_ROUTES, or null when
// the URL is not one of them or tries to leave the served folder.
async function resolvePackageAssetPath(baseDir, urlPath, { production = false } = {}) {
  const route = PACKAGE_ASSET_ROUTES.find((r) => urlPath.startsWith(r.prefix))
  if (!route) return null

  let relative
  try {
    relative = decodeURIComponent(urlPath.slice(route.prefix.length))
  } catch {
    return null // malformed percent-encoding
  }

  // realpath so a workspace symlink resolves to the real package folder;
  // in production once per package (node_modules does not move).
  const link = path.join(baseDir, 'node_modules', ...route.pkg)
  let pkgDir = production ? packageDirs.get(link) : undefined
  if (pkgDir === undefined) {
    pkgDir = await fs.realpath(link).catch(() => null)
    if (production) packageDirs.set(link, pkgDir)
  }
  if (!pkgDir) return null // package not installed

  const root = path.join(pkgDir, route.dir)
  const filePath = path.join(root, relative)
  if (!filePath.startsWith(root + path.sep)) return null
  return filePath
}

const packageDirs = new Map()

// In production a file's stat (or its absence) is kept for a second, the
// way nginx's open_file_cache does: most requests then skip the round trip
// to libuv's thread pool, and a replaced file is still picked up within a
// second. Dev checks every time.
const STAT_KEEP_MS = 1000
const STAT_KEEP_MAX = 10000
// Anybody can ask for long paths that don't exist.
const STAT_KEEP_PATH = 1024
const stats = new Map() // path -> { at, stat }

async function statFile(candidate, production) {
  if (production) {
    const hit = stats.get(candidate)
    if (hit && performance.now() - hit.at < STAT_KEEP_MS) return hit.stat
  }
  const found = await fs.stat(candidate).catch(() => null)
  const stat = found?.isFile() ? found : null
  if (production && candidate.length <= STAT_KEEP_PATH) {
    if (stats.size >= STAT_KEEP_MAX) stats.clear()
    stats.set(candidate, { at: performance.now(), stat })
  }
  return stat
}

// Serves static assets from public/ (Tailwind's compiled CSS, logo
// images, favicons) and from the package folders listed in
// PACKAGE_ASSET_ROUTES. This is a fallback in the Server's 404 handler
// path rather than a router registration, since static filenames
// aren't known ahead of time the way feature/page routes are.
async function serveStaticAsset(req, res, baseDir, { production }) {
  // Files are read, never written: POST /logo.png is a 404 like any other
  // unknown route (the Rust backend answers the same).
  if (req.method !== 'GET' && req.method !== 'HEAD') return false
  const urlPath = req.url.split('?')[0]

  const fileAt = async (candidate) => {
    const stat = await statFile(candidate, production)
    return stat ? { filePath: candidate, stat } : null
  }

  const packageFile = await resolvePackageAssetPath(baseDir, urlPath, { production })
  let found = packageFile ? await fileAt(packageFile) : null
  if (packageFile && !found) return false

  if (!found) {
    // public/, then .tylix/public: what tylix build generates (sitemap.xml,
    // robots.txt), so a file of the app's own wins.
    for (const dir of [path.join(baseDir, 'public'), path.join(baseDir, GENERATED_PUBLIC_DIR)]) {
      let candidate
      try {
        candidate = path.join(dir, decodeURIComponent(urlPath))
      } catch {
        return false // malformed percent-encoding
      }
      // Path traversal guard. The trailing separator matters: a bare
      // startsWith(dir) would also accept a sibling like "public-evil".
      if (!candidate.startsWith(dir + path.sep)) return false
      found = await fileAt(candidate)
      if (found) break
    }
    if (!found) return false
  }

  await staticFiles.send(req, res, found.filePath, found.stat, {
    contentType: MIME_TYPES[path.extname(found.filePath)] || 'application/octet-stream',
    cacheControl: production ? 'public, max-age=3600' : null,
    versioned: true,
  })
  return true
}

// Server's resolveTarget for i18n.prefix: pages matched by the router's
// rules (a bad escape still fits, and its handler answers 400), the
// locales read on each request (dev picks up a new app/lang file).
function localeTargetResolver(i18n, routes) {
  let cached = { key: null, matcher: null }
  return (req) => {
    const translations = i18n()
    const settings = translations?.prefix ? localePrefixSettings({ prefix: translations.prefix, default: translations.default }, translations.locales) : null
    if (!settings) return null
    const list = [...new Set([...routes(), '/'])]
    const key = list.join('\n')
    if (cached.key !== key) {
      let matcher = null
      try {
        matcher = createMatcher(list.map((p) => ({ path: p })))
      } catch {
        // A table the router refuses: pages are served without prefixes.
      }
      cached = { key, matcher }
    }
    if (!cached.matcher) return null
    let matched = null
    const matchPage = (p) => {
      const hit = cached.matcher.match(p)
      if (hit) matched = p
      return hit
    }
    const url = String(req.url)
    const at = url.indexOf('?')
    const search = at === -1 ? '' : url.slice(at)
    const result = matchLocalized(settings, matchPage, at === -1 ? url : url.slice(0, at), search)
    if (!result || result.redirect) return result
    return { target: matched + search, locale: result.locale }
  }
}

// The pages a plugin route may not answer for: those with permissions or
// meta auth (native and hosted). Read only when a plugin adds a GET route.
async function guardedPagePaths(baseDir, config) {
  try {
    const { collectRoutes } = await import('../commands/routes.js')
    const { pages } = await collectRoutes(baseDir, { api: false, config })
    return pages.filter((r) => r.permissions?.length || r.auth === true || r.meta?.auth === true).map((r) => ({ path: r.path, id: r.id }))
  } catch {
    return []
  }
}

// /sitemap.xml, /sitemap-N.xml and /robots.txt in development, from the
// pages as they are now. The address is the request's when the config
// names none.
async function serveDevSeoFile(req, res, baseDir, config) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false
  const name = String(req.url).split('?')[0].slice(1)
  if (!/^(sitemap(-\d+)?\.xml|robots\.txt)$/.test(name) || !sitemapSettings(config)) return false
  const { collectRoutes } = await import('../commands/routes.js')
  const { pages } = await collectRoutes(baseDir, { api: false, config })
  const host = req.headers.host ?? 'localhost'
  const withUrl = config.app?.url || config.sitemap?.baseUrl ? config : { ...config, app: { ...config.app, url: `http://${host}` } }
  const { files, problems } = await seoFiles(withLocales(baseDir, withUrl), pages)
  for (const p of problems) warnOnce(`[tylix] ${p}`)
  if (!(name in files)) return false
  res.statusCode = 200
  res.setHeader('Content-Type', name.endsWith('.xml') ? 'application/xml; charset=utf-8' : 'text/plain; charset=utf-8')
  res.setHeader('Cache-Control', 'no-cache')
  res.end(req.method === 'HEAD' ? undefined : files[name])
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
  if (has('oauthFormCallback')) {
    router.post('/api/auth/oauth/:provider/callback', (req, res) => controller.oauthFormCallback(req, res))
  }
  // Controllers generated by 3.2 and later.
  if (has('recentActivity')) router.get('/api/auth/activity', guarded('recentActivity'))
  if (has('magicLink') && has('confirmMagicLink')) {
    router.post('/api/auth/magic-link', (req, res) => controller.magicLink(req, res))
    router.get('/api/auth/magic-link', (req, res) => controller.showMagicLink(req, res))
    router.post('/api/auth/magic-link/confirm', (req, res) => controller.confirmMagicLink(req, res))
  }
  if (has('passkeyLogin') && has('addPasskey')) {
    router.get('/api/auth/passkeys', guarded('passkeys'))
    router.post('/api/auth/passkeys/options', guarded('passkeyOptions'))
    router.post('/api/auth/passkeys', guarded('addPasskey'))
    router.delete('/api/auth/passkeys/:id', guarded('removePasskey'))
    router.post('/api/auth/passkey/options', (req, res) => controller.passkeyLoginOptions(req, res))
    router.post('/api/auth/passkey/login', (req, res) => controller.passkeyLogin(req, res))
  }
  if (has('twoFactorChallenge') && has('twoFactorSetup')) {
    router.get('/api/auth/two-factor', guarded('twoFactorStatus'))
    router.post('/api/auth/two-factor', guarded('twoFactorSetup'))
    router.post('/api/auth/two-factor/confirm', guarded('twoFactorConfirm'))
    router.post('/api/auth/two-factor/recovery-codes', guarded('twoFactorRecoveryCodes'))
    router.post('/api/auth/two-factor/disable', guarded('twoFactorDisable'))
    router.post('/api/auth/two-factor/challenge', (req, res) => controller.twoFactorChallenge(req, res))
  }

  return true
}

// The dev error page for a compiled backend that doesn't compile: the
// first error with its code frame, the others listed, the compiler's full
// output below.
function renderBackendCompileError(state) {
  const [first] = state.diagnostics
  const err = new Error(first.message)
  err.stack = state.error
  return renderErrorPage(err, {
    diagnostics: state.diagnostics,
    baseDir: state.baseDir,
    detailsTitle: 'Compiler output',
  })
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
    ? html.replace('</head>', `${devtoolsHook()}${RUNTIME_ERROR_OVERLAY_SCRIPT}</head>`)
    : RUNTIME_ERROR_OVERLAY_SCRIPT + html
  return withHook.replace('</body>', `${HMR_CLIENT_SCRIPT}</body>`)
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


// GET /_tylix/nav?url=<path>: the page at `url` rendered on the server for
// this visitor, keeping only { page, loads } (contract/pages/
// navigation-data.md). Not a page: 404; no data: 204.
async function sendNavigationData(req, res, router, pages, ssr) {
  res.setHeader('Cache-Control', 'private, no-cache')
  const target = navigationTarget(new URL(String(req.url), 'http://localhost').searchParams.get('url'))
  if (!target) return res.status(400).json({ error: 'url must be a path on this site.' })
  let match = null
  try {
    match = router.match('GET', target)
  } catch {
    match = null
  }
  const source = match && pages?.pageSources?.get(match.route?.finalHandler)
  const renderPageOnServer = pages?.renderPageOnServer?.()
  if (!source || !renderPageOnServer) return res.status(404).json({ error: 'Not found' })
  // Server-Timing (contract/pages/navigation-data.md): `page` builds the
  // document, `render` runs it with its loads. The browser's devtools
  // show both under the request's Timing tab.
  const startedAt = performance.now()
  const html = await source(match.params)
  const builtAt = performance.now()
  const data = html ? await ssr.navigationData(req, html, target, { renderPageOnServer, readAsset: pages.readAsset }) : null
  res.setHeader('Server-Timing', serverTiming({ page: builtAt - startedAt, render: performance.now() - builtAt }))
  if (!data) {
    res.status(204)
    return res.end()
  }
  return res.json(data)
}

// { page: 12.3, render: 40 } → "page;dur=12.3, render;dur=40.0"
export function serverTiming(phases) {
  return Object.entries(phases).map(([name, ms]) => `${name};dur=${ms.toFixed(1)}`).join(', ')
}

// The props an error page receives (declare the ones it uses):
//   status: number, code: string, title: string, message: string,
//   requestId: string, path: string
function errorPageProps(req, status, info = {}) {
  return {
    status,
    code: info.code ?? String(status),
    title: info.title ?? describeStatus(status).title,
    message: info.message ?? describeStatus(status).message,
    requestId: info.requestId ?? '',
    path: info.path ?? String(req?.url ?? '/').split('?')[0],
  }
}

// A shared script file (/_tylix/assets/runtime.<hash>.js, app.<hash>.js),
// `versions` being { identity, br, gzip }. Its name changes with its
// contents, so browsers keep it for good. Brotli when the request accepts
// it, else gzip, else as it is (the rule res.json() uses, /\bbr\b/ on
// Accept-Encoding).
function sendAsset(req, res, versions) {
  if (!versions) {
    res.status(404).json({ error: 'Not found' })
    return
  }
  const accepted = String(req.headers?.['accept-encoding'] ?? '')
  const encoding = /\bbr\b/.test(accepted) && versions.br ? 'br' : /\bgzip\b/.test(accepted) && versions.gzip ? 'gzip' : null
  const body = encoding ? versions[encoding] : versions.identity
  res.status(200)
  res.setHeader('Content-Type', 'text/javascript; charset=utf-8')
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
  addVary(res, 'Accept-Encoding')
  if (encoding) res.setHeader('Content-Encoding', encoding)
  res.setHeader('Content-Length', body.length)
  res.end(body)
}

// router.redirects for a server without a bundle (dev): route IDs turned
// into paths. A redirect with a mistake is left out, with a warning
// (`tylix routes:check` and `tylix build` refuse them).
async function appRedirects(baseDir, settings) {
  const list = settings.redirects
  if (!list?.length) return []
  const usesIds = list.some((r) => typeof r?.to === 'string' && !r.to.startsWith('/'))
  const pages = usesIds ? (await pageRouteTable(baseDir, { language: settings.language })).routes : []
  const { redirects, problems } = resolveRedirects(list, pages)
  for (const p of problems) if (p.severity === 'error') warnOnce(`[tylix] router.redirects: ${p.message}. It is left out.`)
  return redirects
}

// The document of a prerendered page for this visitor: the one in their
// locale, as a render would pick it.
function prerenderedFor(req, documents, compiler) {
  if (documents.length === 1) return documents[0].file
  const locales = documents.map((d) => d.locale)
  const locale = compiler.chooseLocale(locales, localeCookie(req.headers?.cookie), String(req.headers?.['accept-language'] ?? ''))
  return (documents.find((d) => d.locale === locale) ?? documents[0]).file
}

// Production pages from the bundle `tylix build` wrote (.tylix/pages, see
// pageBundle.js): the routes, not-found pages and error pages
// registerPageRoutes() would serve, already compiled, so a request only
// puts its props into the page.
export function registerBundleRoutes(router, bundle, { ssr = null, compiler = null } = {}) {
  // A page's `permissions` block, checked on client navigation
  // (pageGuard.js) when the app has roles and permissions.
  const guard = bundle.manifest.permissionsEnforced ? createPageGuard(router) : null
  const sendHtml = (res, status, html) => {
    res.status(status)
    res.setHeader('Content-Type', 'text/html')
    res.end(html)
  }

  router.get(`${ASSETS_PATH}:file`, (req, res) => sendAsset(req, res, bundle.asset(`${ASSETS_PATH}${req.params.file}`)))

  const readAsset = (src) => bundle.asset(src)?.identity?.toString('utf8') ?? null
  const routes = []
  // Each page's document by its route handler, for /_tylix/nav.
  const pageSources = new Map()
  for (const page of bundle.pages) {
    const handler = async (req, res) => {
      if (guard && page.permissions?.length && isNavigationFetch(req)) {
        const stopped = await guard(req, page.permissions)
        if (stopped) return sendGuardAnswer(res, stopped)
      }
      // Rendered by the build, the same for everybody (prerender.js).
      if (ssr && page.prerendered && req.url === page.route && wantsServerRender(req)) {
        const file = prerenderedFor(req, page.prerendered, compiler)
        res.setHeader('Cache-Control', 'private, no-cache')
        res.keepEncoded = true
        return sendHtml(res, 200, await bundle.prerendered(file))
      }
      const html = await bundle.render(page.file, req.params)
      if (ssr && compiler) {
        return ssr.send(req, res, html, {
          renderPageOnServer: compiler.renderPageOnServer,
          visitorLocale: compiler.visitorLocale,
          readAsset,
        })
      }
      // The same for every visitor: compressed once.
      res.keepEncoded = true
      sendHtml(res, 200, html)
    }
    router.get(page.route, handler)
    pageSources.set(handler, (params) => bundle.render(page.file, params))
    // Home.tyx at "/" is the second route of the same page.
    if (!(page.route === '/' && page.file === 'Home.html')) routes.push(page.route)
  }

  async function renderAppErrorPage(req, status, info = {}) {
    const file = bundle.errorPageFor(status)
    return file ? bundle.render(file, errorPageProps(req, status, info)) : null
  }

  async function renderNotFound(req, res) {
    const file = bundle.notFoundFor(String(req.url).split('?')[0])
    if (file) {
      sendHtml(res, 404, await bundle.render(file, {}))
      return true
    }
    // No _not-found page for this URL: errors/404 (or 4xx).
    const html = await renderAppErrorPage(req, 404, describeStatus(404))
    if (html === null) return false
    sendHtml(res, 404, html)
    return true
  }

  return {
    routes,
    renderNotFound,
    renderAppErrorPage,
    fromBundle: true,
    pageSources,
    readAsset,
    renderPageOnServer: () => compiler?.renderPageOnServer ?? null,
  }
}

// Exported for tests (pageBundle.test.js compares it with the bundle).
export async function registerPageRoutes(
  router,
  baseDir,
  { hotReloadCompiler, production, compilerOptions, i18n: i18nOption = null, loadingBar = true, channelsPort = 6001, permissionsEnforced = false, extraHead = '', loadingScreen = true, navigation = false, viewTransitions = false, prefetch, navigationEngine = 'router', events, backend = null, ssr = null },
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

  const discovered = await discoverPages(pagesDir)
  // router.routes: what the table gives each page file besides the file
  // itself (its layouts, its extra permissions).
  const tableRoutes = new Map(discovered.pages.filter((p) => p.route).map((p) => [p.filePath, p.route]))
  if (discovered.table) {
    for (const p of discovered.table.problems) {
      if (p.severity === 'error') console.warn(`[tylix] ${discovered.table.configFile}: router.routes: ${p.message}`)
    }
  }

  // A page's `permissions` block, checked on client navigation
  // (pageGuard.js) when the app has roles and permissions. Read from the
  // file when asked, so dev follows edits.
  const guard = permissionsEnforced ? createPageGuard(router) : null
  const permissionsCache = new Map() // file -> { mtimeMs, permissions }
  async function pagePermissions(filePath) {
    const { mtimeMs } = await fs.stat(filePath)
    const cached = permissionsCache.get(filePath)
    if (cached && cached.mtimeMs === mtimeMs) return cached.permissions
    const { describePage, extractImports } = await import('@tylix/compiler')
    let permissions = []
    try {
      const raw = await fs.readFile(filePath, 'utf-8')
      permissions = describePage(extractImports(raw).source, { language: compilerOptions }).permissions
    } catch {
      // A page that doesn't parse renders its error page anyway.
    }
    permissions = [...new Set([...permissions, ...(tableRoutes.get(filePath)?.permissions ?? [])])]
    permissionsCache.set(filePath, { mtimeMs, permissions })
    return permissions
  }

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
  // The compiler the newest page was prepared with: its server render
  // matches the runtime in that page.
  let latestCompiler = staticCompiler

  async function preparePage(filePath, ctx) {
    const compiler = hotReloadCompiler
      ? await import(`${compilerEntryUrl}?t=${Date.now()}`)
      : staticCompiler
    latestCompiler = compiler
    const {
      renderPageDocumentParts,
      inlineScriptHashes,
      diagnoseTyx,
      transpileTsToJs,
      extractImports,
      resolveImportedComponents,
    } = compiler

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
      const diagnosed = diagnoseTyx(rawSource, { language: compilerOptions, typecheck: false })
      let diagnostics = diagnosed.diagnostics
      for (const w of diagnosed.warnings ?? []) warnOnce(`[tylix] ${pageLabel}:${w.line}:${w.column}: ${w.message}`)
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
    const { layout, components } = await assemblePage({
      baseDir,
      pagesDir,
      filePath,
      pageImports,
      loaded: componentsCache.value,
      extractImports,
      resolveImportedComponents,
      layoutFiles: tableRoutes.get(filePath)?.layouts ?? null,
    })

    const apiHelpers = await loadApiHelpers(baseDir, transpileTsToJs)

    // Dev re-checks public/ on every request, so a Tailwind build that
    // finishes after startup is picked up on the next reload.
    const stylesheets = await resolveStylesheets(baseDir)

    const assets = await sharedAssetsFor(compiler, componentsCache.value, apiHelpers)

    return {
      renderPageDocumentParts,
      inlineScriptHashes,
      assets,
      source,
      layout,
      components,
      apiHelpers,
      channelsPort,
      stylesheets,
      loadingFile: await findLoadingFile(baseDir, pagesDir, filePath),
      // Its route, for the devtools (a not-found or error page has none).
      route: (await appRoutes()).find((r) => !r.alias && r.source === path.relative(baseDir, filePath).split(path.sep).join('/')) ?? null,
    }
  }

  // The runtime and app files every page loads (renderSharedAssets), made
  // once per generation: any save under app/ makes new ones. The files of
  // the last few generations stay served, so a tab opened before a save
  // keeps working until it reloads.
  let assetsCache = null // { generation, compiler, promise }
  const servedAssets = new Map() // URL path -> { identity, br, gzip }, compressed on first request
  // The translations (app/lang), with warnings for missing ones in dev.
  const currentI18n = () => {
    const value = typeof i18nOption === 'function' ? i18nOption() : i18nOption
    return value ? { ...value, warn: !production } : null
  }

  // The page routes, once per generation (any save under app/ makes a new
  // one). A page that doesn't parse is left out; it shows its own error.
  let routesCache = null // { generation, promise }
  function appRoutes() {
    if (!routesCache || routesCache.generation !== generation) {
      routesCache = { generation, promise: pageRouteTable(baseDir, { language: compilerOptions }).then((table) => table.routes, () => []) }
    }
    return routesCache.promise
  }

  function sharedAssetsFor(compiler, loaded, apiHelpers) {
    if (assetsCache && assetsCache.generation === generation && assetsCache.compiler === compiler) {
      return assetsCache.promise
    }
    // The pages by route ID, for href() and route IDs in navigateTo().
    const promise = appRoutes()
      .then((routes) => compiler.renderSharedAssets({
        components: sharedComponents(loaded),
        apiHelpers,
        capabilitiesDir: path.join(baseDir, 'app', 'capabilities'),
        language: compilerOptions,
        i18n: currentI18n(),
        routes,
        // Dev: markers the error overlay places browser errors with.
        sourceMarkers: !production,
        navigationEngine,
      }))
      .then((assets) => {
        for (const asset of [assets.runtime, assets.app]) {
          const url = ASSETS_PATH + asset.file
          const existing = servedAssets.get(url)
          servedAssets.delete(url)
          if (existing) {
            servedAssets.set(url, existing) // the newest last
            continue
          }
          let compressed = null
          servedAssets.set(url, {
            identity: Buffer.from(asset.code),
            get br() {
              return (compressed ??= compressAsset(asset.code, 'dev')).br
            },
            get gzip() {
              return (compressed ??= compressAsset(asset.code, 'dev')).gzip
            },
          })
        }
        while (servedAssets.size > 16) servedAssets.delete(servedAssets.keys().next().value)
        return assets
      })
    promise.catch(() => {
      if (assetsCache?.promise === promise) assetsCache = null
    })
    assetsCache = { generation, compiler, promise }
    return promise
  }
  // Each page's own script file (renderPageDocumentParts), named by its
  // content. Kept apart from the shared files so many pages can't push the
  // runtime out; the newest last, so a page rendered lately stays served.
  const pageAssets = new Map() // URL path -> { identity, br, gzip }
  function servePageAsset(page) {
    if (!page) return
    const url = ASSETS_PATH + page.file
    const existing = pageAssets.get(url)
    pageAssets.delete(url)
    if (existing) {
      pageAssets.set(url, existing)
      return
    }
    let compressed = null
    pageAssets.set(url, {
      identity: Buffer.from(page.code),
      get br() {
        return (compressed ??= compressAsset(page.code, production ? 'build' : 'dev')).br
      },
      get gzip() {
        return (compressed ??= compressAsset(page.code, production ? 'build' : 'dev')).gzip
      },
    })
    while (pageAssets.size > 1000) pageAssets.delete(pageAssets.keys().next().value)
  }
  const assetAt = (url) => servedAssets.get(url) ?? pageAssets.get(url)
  router.get(`${ASSETS_PATH}:file`, (req, res) => sendAsset(req, res, assetAt(`${ASSETS_PATH}${req.params.file}`)))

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

  // Dev: the documents served lately, by path, for the error overlay to
  // place a browser stack frame in (devLocate.js).
  const recentDocuments = new Map() // pathname -> { text, pageFile }
  function rememberDocument(urlPath, text, pageFile) {
    let pathname = '/'
    try {
      pathname = new URL(urlPath, 'http://x').pathname
    } catch {}
    recentDocuments.delete(pathname)
    recentDocuments.set(pathname, { text, pageFile })
    if (recentDocuments.size > 50) recentDocuments.delete(recentDocuments.keys().next().value)
  }
  function generatedSource(pathname) {
    if (pathname.startsWith(ASSETS_PATH)) {
      const asset = assetAt(pathname)
      return asset ? { text: asset.identity.toString('utf8'), pageFile: null } : null
    }
    return recentDocuments.get(pathname) ?? null
  }

  async function renderFileSafely(filePath, params = {}, { requestId, path: urlPath = '/', errorPage = false } = {}) {
    // A compiled backend that doesn't compile: every page shows the error
    // (file, line and code), and reloads once a saved source file fixes it.
    if (!production && backend?.state.status === 'failed' && backend.state.diagnostics?.length) {
      return { html: injectHmrScript(renderBackendCompileError(backend.state)), ok: false }
    }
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
        rememberDocument(urlPath, hit.html, filePath)
        servePageAsset(hit.page)
        return { html: hit.html, ok: true, scripts: hit.scripts }
      }
    }
    const startedAt = generation
    try {
      const prepared = await getPrepared(filePath, ctx)
      const { html, page } = await prepared.renderPageDocumentParts(
        prepared.source,
        prepared.components,
        {
          layout: prepared.layout,
          permissions: tableRoutes.get(filePath)?.permissions ?? [],
          route: prepared.route,
          props: params,
          apiHelpers: prepared.apiHelpers,
          channelsPort: prepared.channelsPort,
          stylesheets: prepared.stylesheets,
          language: compilerOptions,
          loadingBar,
          permissionsEnforced,
          extraHead,
          loadingScreen,
          assets: prepared.assets,
          navigation,
          viewTransitions,
          prefetch,
          sourceMarkers: !production,
          // The messages are in the shared app file; the document lists
          // the locales on <html> for the server render.
          i18n: currentI18n(),
          // The app's own files, wherever the process was started from.
          capabilitiesDir: path.join(baseDir, 'app', 'capabilities'),
          headFile: path.join(baseDir, 'app', 'head.html'),
          shellFile: path.join(baseDir, 'app', 'index.html'),
          loadingFile: prepared.loadingFile,
        },
      )
      // The page's own code is a script file, so the page needs no inline
      // script of its own (a strict Content-Security-Policy works).
      servePageAsset(page)
      if (production) return { html, ok: true, scripts: prepared.inlineScriptHashes(html) }
      const devHtml = injectHmrScript(html)
      const scripts = prepared.inlineScriptHashes(devHtml)
      rememberDocument(urlPath, devHtml, filePath)
      // Not cached if a save landed while it rendered.
      if (cacheKey && startedAt === generation) {
        if (htmlCache.size >= 500) htmlCache.delete(htmlCache.keys().next().value)
        htmlCache.set(cacheKey, { html: devHtml, generation, mtimeMs, stylesheets, page, scripts })
      }
      return { html: devHtml, ok: true, scripts }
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

  // discoverPages() lists them in registration order (the first match
  // wins), with Home.tyx again at "/" last.
  const registered = []
  // Each page's document by its route handler, for /_tylix/nav.
  const pageSources = new Map()
  for (const { filePath, routePath } of discovered.pages) {
    const handler = async (req, res) => {
      if (guard && isNavigationFetch(req)) {
        const stopped = await guard(req, await pagePermissions(filePath))
        if (stopped) return sendGuardAnswer(res, stopped)
      }
      res.setHeader('Content-Type', 'text/html')
      const { html, ok, scripts } = await renderFileSafely(filePath, req.params, { requestId: req.id, path: req.url })
      res.allowInlineScripts?.(scripts)
      if (!ok) res.status(500)
      else if (ssr && latestCompiler) {
        return ssr.send(req, res, html, {
          renderPageOnServer: latestCompiler.renderPageOnServer,
          visitorLocale: latestCompiler.visitorLocale,
          readAsset: (src) => assetAt(src)?.identity?.toString('utf8') ?? null,
        })
      }
      endPage(res, html)
    }
    router.get(routePath, handler)
    pageSources.set(handler, async (params) => {
      const { html, ok } = await renderFileSafely(filePath, params, {})
      return ok ? html : null
    })
    if (routePath !== '/' || filePath !== discovered.homeFile) registered.push(routePath)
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
      const html = await renderAppErrorPage(req, 404, describeStatus(404), res)
      if (html === null) return false
      res.status(404)
      res.setHeader('Content-Type', 'text/html')
      res.end(html)
      return true
    }

    const { html, ok, scripts } = await renderFileSafely(file, {}, { requestId: req.id, path: req.url })
    res.allowInlineScripts?.(scripts)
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
  // `res`, when given, gets the page's inline scripts for its CSP.
  async function renderAppErrorPage(req, status, info = {}, res = null) {
    const file = await errorPageFor(status)
    if (!file) return null
    const urlPath = String(req?.url ?? '/').split('?')[0]
    const props = errorPageProps(req, status, info)
    const { html, ok, scripts } = await renderFileSafely(file, props, {
      requestId: req?.id,
      path: urlPath,
      errorPage: true,
    })
    if (!ok && production) return null
    res?.allowInlineScripts?.(scripts)
    return html
  }

  if (typechecker) typechecker.warm({ language: compilerOptions })

  // Dev: render the home page (or the first page) once in the background,
  // so the shared component compile is done before the first visit.
  async function prewarm() {
    const file = discovered.homeFile ?? discovered.pages[0]?.filePath
    if (file) await renderFileSafely(file, {}).catch(() => {})
  }

  return {
    routes: registered,
    renderNotFound,
    invalidate,
    prewarm,
    renderAppErrorPage,
    generatedSource,
    close: () => typechecker?.close(),
    pageSources,
    readAsset: (src) => assetAt(src)?.identity?.toString('utf8') ?? null,
    renderPageOnServer: () => latestCompiler?.renderPageOnServer ?? null,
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
  // router.rules: Cache-Control, rate limits and body limits per route.
  // A rule with a mistake is left out, with a warning (`tylix routes:check`
  // and `tylix build` refuse them).
  const ruleSet = normalizeRouteRules(config.router?.rules)
  for (const p of ruleSet.problems) warnOnce(`[tylix] ${p.message} It is left out.`)
  if (ruleSet.rules.length) serverOptions.routeRules = ruleSet.rules

  await bootstrapDatabase()
  const store = await openStore(config)

  const features = await discoverFeatures(baseDir)
  const router = new Router()

  // A compiled backend (Rust, Go, Java) in development: the API is the
  // app's server/ folder, built and run by its toolchain; Node keeps the
  // pages and the dev tools. (Production runs the binary alone: see
  // `tylix start`.)
  const apiDriver = backendDriver(config.backend)
  const backend = apiDriver && !production && frontend && !staticExport ? createBackendSupervisor(apiDriver, baseDir) : null
  if (backend) {
    console.log(`  Building the ${apiDriver.label} backend (${apiDriver.firstBuildNote})...`)
    await backend.start()
  }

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

  if (backend) {
    // The backend's routes take priority over pages, as in its own server.
    // Other /api/ requests reach the binary through notFoundHandler.
    recorder.setSource(apiDriver.name)
    for (const route of backend.routes) {
      recorded[route.method.toLowerCase()]?.(route.pattern, leaveFiles, (req, res) => backend.forward(req, res, { body: req.rawBody, renderStatusPage }))
    }
  } else {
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
  }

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

  // The backend's routes as of its latest build, for requests the router
  // doesn't know: a route added to server/ after startup is served without
  // restarting tylix dev. Rebuilt when a rebuild describes new routes.
  let laterRoutes = { description: null, router: null }
  const backendRouteAddedLater = (req) => {
    if (laterRoutes.description !== backend.description) {
      const latest = new Router()
      for (const route of backend.routes) latest[route.method.toLowerCase()]?.(route.pattern, () => {})
      laterRoutes = { description: backend.description, router: latest }
    }
    return Boolean(laterRoutes.router.match(req.method, String(req.url)))
  }

  recorder.setSource('auth')
  const authEnabled = backend
    ? backend.routes.some((r) => r.method === 'GET' && r.pattern === '/api/me')
    : await registerAuthRoutes(recorded, baseDir, config.auth, config.mail, config.app?.url)

  // Plugin routes come after the app's own API routes (the first match
  // wins, so the app can override a plugin) and before pages.
  // They can never answer for the app's protected routes and pages, or
  // Tylix's own paths (contract/router, "Plugin routes"): such a route is
  // not registered, with a warning, and `tylix routes:check` reports it.
  recorder.setSource('plugin')
  recorder.setGuardedPages(() => guardedPagePaths(baseDir, config))
  await plugins.runWith('routes', (plugin) => {
    recorder.setPlugin(plugin.name ?? null)
    return [recorded, pluginContext(plugin)]
  })
  await recorder.settle()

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
  // From tylix.config here; a hosted frontend's host replaces them with
  // its settings (in production, .tylix/frontend/manifest.json).
  let loginPath = config.frontend?.loginPath ?? '/login'

  if (!frontend) {
    // API only: no page routes, no frontend host.
  } else if (frontendDriver === NATIVE_DRIVER) {
    const settings = await pageRenderSettings(baseDir, config, { extraHead: pwa?.head ?? '', production })
    // Production serves the bundle `tylix build` compiled, when it matches
    // the app as it is now. Otherwise each page is compiled on its first
    // request, as before bundles existed.
    let bundle = null
    if (production) {
      const loaded = await loadPageBundle(baseDir, { settings })
      if (loaded.status === 'ok') {
        bundle = loaded.bundle
        // The pages' inline scripts, for the strict Content-Security-Policy.
        // A bundle without them predates it: enforcing would block its
        // inline page scripts.
        serverOptions.cspScriptHashes = bundle.manifest.csp?.scriptHashes ?? []
        serverOptions.cspReady = Boolean(bundle.manifest.csp)
      } else if (loaded.status === 'stale') {
        warnOnce(
          `[tylix] Not using the page bundle in .tylix/pages: ${loaded.reason}. ` +
            'Pages are compiled on their first request instead; run `tylix build` before `tylix start`.',
        )
      }
    }
    // router.redirects (contract/router): after the API routes, before
    // pages. From the bundle in production; dev resolves them here.
    registerRedirects(router, bundle ? (bundle.manifest.redirects ?? []) : await appRedirects(baseDir, settings))
    const ssr = settings.ssr ? createPageSsr(router, { production }) : null
    // /_tylix/nav (contract/pages/navigation-data.md): with `ssr`, a page's
    // data for client navigation. Before the pages, so no page route
    // takes the path.
    if (ssr) router.get('/_tylix/nav', (req, res) => sendNavigationData(req, res, router, pages, ssr))
    pages = bundle
      ? registerBundleRoutes(router, bundle, { ssr, compiler: ssr ? await import('@tylix/compiler') : null })
      : await registerPageRoutes(router, baseDir, {
          ssr,
          hotReloadCompiler,
          production,
          compilerOptions: settings.language,
          // Read on each use: dev follows edits to app/lang.
          i18n: () => settings.i18n,
          loadingBar: settings.loadingBar,
          channelsPort: settings.channelsPort,
          permissionsEnforced: settings.permissionsEnforced,
          extraHead: settings.extraHead,
          loadingScreen: settings.loadingScreen,
          navigation: settings.navigation,
          viewTransitions: settings.viewTransitions,
          prefetch: settings.prefetch,
          navigationEngine: settings.navigationEngine,
          events,
          backend,
        })
    pageRoutes = pages.routes
    renderNotFound = pages.renderNotFound
    // i18n.prefix (contract/router, "Locale prefixes"): /fr/about is the
    // page /about; /en/about (the default) and, with "all", /about redirect.
    serverOptions.resolveTarget = localeTargetResolver(() => settings.i18n, () => pageRoutes)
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
    loginPath = frontendHost.settings.login
    // The documents' inline scripts, for the strict Content-Security-Policy.
    // Without them (Vite's dev server adds inline scripts of its own) the
    // strict policy is only reported.
    serverOptions.cspScriptHashes = frontendHost.scriptHashes ?? []
    serverOptions.cspReady = Boolean(frontendHost.scriptHashes)
    // Error statuses on browser navigations (abort(403), a crash in
    // production, ...) render the app's own pages/errors/ page: its
    // index.html with the error embedded, at the error's status.
    //
    // Only for apps that have that folder (new starters do). An older app
    // would ignore the embedded error and show its normal route at the
    // error status, which is worse than the built-in page it gets instead.
    serverOptions.errorPage = async (req, status, info) => {
      if (!frontendHost.settings.errors) return null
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

  // Dev: the error overlay asks where a browser stack frame is in the app
  // (devLocate.js).
  if (!production && frontend) {
    const locator = createDevLocator({
      baseDir,
      generated: (pathname) => pages?.generatedSource?.(pathname) ?? null,
      vite: () => frontendHost?.vite ?? null,
    })
    router.post('/__tylix/locate', (req, res) => locator.handle(req, res))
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
    // true when `tylix start` serves the precompiled .tylix/pages bundle.
    pagesFromBundle: Boolean(pages?.fromBundle),
    // With a compiled backend, its routes (with their types) as the binary
    // describes them now: they change when it is rebuilt.
    get routes() {
      return backend ? [...recorder.routes.filter((r) => r.source !== apiDriver.name), ...backend.routes] : recorder.routes
    },
    // Plugin routes that were not registered (contract/router, "Plugin routes").
    refusedRoutes: recorder.refused,
    // TypeScript declarations the routes' types refer to (compiled backend).
    get apiDefinitions() {
      return backend?.description.definitions ?? []
    },
    // The compiled backend's supervisor in development (null for Node).
    backend,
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
      await backend?.close()
      await pages?.close?.()
      await plugins.close()
      await frontendHost?.close()
      await store.close()
    },
    notFoundHandler: async (req, res) => {
      // Every API route the backend's binary has, and any other route
      // added to server/ since this process started (the router above
      // only has the first build's).
      if (
        backend &&
        ((String(req.url).startsWith('/api/') && !String(req.url).startsWith('/api/_tylix/')) || backendRouteAddedLater(req))
      ) {
        await backend.forward(req, res, { renderStatusPage })
        return true
      }
      if (await serveStaticAsset(req, res, baseDir, { production })) return true
      // tylix dev: sitemap.xml and robots.txt made on each request (a build
      // writes them to .tylix/public, served just above).
      if (!production && (await serveDevSeoFile(req, res, baseDir, config))) return true

      // A hosted frontend gets everything that isn't the API: its modules
      // and assets first, then index.html for any browser navigation, so
      // its own router handles the URL (and its own 404 page).
      if (frontendHost && !String(req.url).startsWith('/api/')) {
        if (await frontendHost.handle(req, res)) return true
        // The pages, protected paths and redirects (frontend/hostedPages.js):
        // from the manifest in production, from the app's files in dev.
        const routing = await frontendHost.routing()
        const target = String(req.url)
        const queryAt = target.indexOf('?')
        // router.redirects: GET and HEAD, after files, before the document.
        if (req.method === 'GET' || req.method === 'HEAD') {
          const hit = routing.redirect(queryAt === -1 ? target : target.slice(0, queryAt), queryAt === -1 ? '' : target.slice(queryAt))
          if (hit) {
            res.statusCode = hit.status
            res.setHeader('Location', hit.location)
            res.setHeader('Cache-Control', 'no-store')
            res.end()
            return true
          }
        }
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
            routing.isProtected(pathname)
          ) {
            res.statusCode = 302
            res.setHeader('Location', loginRedirectLocation(loginPath, req.url))
            res.setHeader('Cache-Control', 'no-store')
            res.end()
            return true
          }

          if (!production && backend?.state.status === 'failed' && backend.state.diagnostics?.length) {
            res.statusCode = 500
            res.setHeader('Content-Type', 'text/html; charset=utf-8')
            res.end(injectHmrScript(renderBackendCompileError(backend.state)))
            return true
          }

          // SSR loads the data a page asks for through the app's own API
          // routes, in-process and as this visitor.
          await frontendHost.serveHtml(req, res, {
            session,
            load: (url) => internalFetch(req, url),
            // The page cache renders as nobody (pageCache.js).
            anonymousLoad: (url) => internalFetch({ headers: {}, secure: req.secure }, url),
            // router.strictNotFound: no page has this URL.
            notFound: routing.notFound(pathname),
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