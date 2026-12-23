import fs from 'node:fs/promises'
import { hostedPageSizes } from './budget.js'
import net from 'node:net'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildDebugPayload, renderDebugPage } from '@tylix/core'
import { FRONTEND_DRIVERS, resolveFrontendConfig, resolveViewsDir } from '@tylix/shared'
import { MIME_TYPES } from '../utils/mime.js'
import { staticFiles } from '../server/staticFiles.js'
import { OVERLAY_SCRIPT } from '../devOverlay.js'
import { createProjectImporter, resolveFromProject } from './importFromProject.js'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// @tylix/compiler's runtime/devtoolsHook.js as a <script>, read once.
let devtoolsHookTag = null
function withDevtoolsHook(html) {
  if (devtoolsHookTag === null) {
    try {
      devtoolsHookTag = `<script>${readFileSync(fileURLToPath(import.meta.resolve('@tylix/compiler/src/runtime/devtoolsHook.js')), 'utf-8')}</script>`
    } catch {
      devtoolsHookTag = ''
    }
  }
  const at = html.indexOf('<head>')
  return devtoolsHookTag && at !== -1 ? html.slice(0, at + 6) + devtoolsHookTag + html.slice(at + 6) : html
}
import { pageLinks } from './pageLinks.js'
import { assembleDocument, documentScriptHashes, frontendSettings, readFrontendManifest, shellPositions, SSR_OUTLET, writeFrontendManifest } from './manifest.js'
import { channelsPortGlobal, httpErrorGlobal, serverRenderGlobals, sessionGlobal } from './session.js'
import { errorDocumentUrl, runServerRender } from './serverRender.js'
import { createHostedRouter, hostedRouting, nestedLayouts, usesTylixRouter } from './hostedPages.js'
import { writeRouterTypes } from './routerTypes.js'
import { resolveRedirects } from '../server/pageRoutes.js'
import { cachedPage, pageCacheFor, pageCacheHeaders, pageCacheName, watchedLoads } from '../server/pageCache.js'

// Hosts a third-party frontend (React today) inside the Tylix server.
//
// The frontend runs on the SAME origin as the API:
//   dev         Vite runs as middleware inside `tylix dev`
//   production  `tylix build` writes dist/client, `tylix start` serves it
// Same origin keeps the httpOnly auth cookies, SameSite=Lax and the
// cross-site write check working with no CORS or proxy setup.
//
// Tylix owns the backend routes (/api/*, feature routes, auth). Every
// other browser navigation gets index.html and the frontend's own router
// decides what to show, including its 404 page.

export const NATIVE_DRIVER = 'tylix'

// driver -> package that provides "<package>/adapter".
export const FRONTEND_PACKAGES = {
  react: '@tylix/react',
  svelte: '@tylix/svelte',
  vue: '@tylix/vue',
  angular: '@tylix/angular',
}

export const BUILD_DIR = path.join('dist', 'client')
export const SERVER_BUILD_DIR = path.join('dist', 'server')

export { SSR_OUTLET }

// The module that renders a page on the server, looked up in the frontend
// root. It exports render({ url, session, load }) and resolves
// { html, status?, redirect?, data? }.
const SERVER_ENTRY_NAMES = ['entry-server.tsx', 'entry-server.ts', 'entry-server.jsx', 'entry-server.js']

async function findServerEntry(root) {
  for (const name of SERVER_ENTRY_NAMES) {
    try {
      await fs.access(path.join(root, name))
      return path.join(root, name)
    } catch {
      // try the next name
    }
  }
  return null
}

// SSR is on when tylix.config asks for it (frontend.ssr: true) and the
// adapter supports it. Asking for it where it isn't supported is an error,
// not a silent fallback.
function ssrEnabled(config, adapter) {
  if (config?.frontend?.ssr !== true) return false
  if (!adapter.ssr) {
    throw new Error(
      `frontend.ssr is on, but server-side rendering isn't supported for ${adapter.label ?? adapter.name} yet. Remove ssr from tylix.config.`,
    )
  }
  return true
}

// Turns the shell (index.html) into the page for one request, at the
// byte offsets in `positions` (contract/frontend/README.md, "Building the
// document"). With SSR, the server entry renders the URL first; its
// redirect or status is honoured, and its markup and loaded data go into
// the page. A render that throws falls back to the client-rendered shell,
// so a server rendering bug degrades the page instead of breaking it.
//
// `fallback` is what the outlet becomes when the page is not server
// rendered: SSR off, or a render that failed. Usually nothing (the outlet
// sits inside the root element), but Angular renders <app-root> itself, so
// its outlet replaces that element and the fallback puts it back.
// `error` (an error status the server chose, see httpErrorGlobal) is
// passed to the render and put in the page, so the app shows its error
// page; the response status is the error's, whatever the render says.
// `loadingScreen` is the loading screen's markup, or null for none.
async function renderDocument(shell, positions, { render, url, session, load, onRenderError, fallback = '', channelsPort, extraHead = '', loadingScreen = null, links = '', error = null, notFound = false }) {
  let outlet = fallback
  let renderHead = ''
  let data = null
  let rendered = false
  let status = 200
  let renderError = null
  if (render) {
    const out = await runServerRender(render, { url, session, load, error })
    if (out.redirect) return { redirect: out.redirect }
    if (out.rendered) {
      outlet = out.html
      renderHead = out.head
      data = out.data
      status = out.status
      rendered = true
    } else if (!out.quiet) {
      onRenderError?.(out.error)
      console.error(`[tylix] Server rendering failed for ${url}; sending the client-rendered page instead.`, out.error)
      renderError = out.error
    }
  }
  const globals = [channelsPortGlobal(channelsPort)]
  if (session) globals.push(sessionGlobal(session))
  if (error) globals.push(httpErrorGlobal(error))
  if (rendered) globals.push(...serverRenderGlobals(data))
  const html = assembleDocument(shell, positions, {
    outlet,
    links,
    renderHead,
    // PWA tags and such, from the server.
    extraHead,
    // A page the browser renders from scratch shows the loading screen
    // until its root element fills; a server-rendered one has content already.
    loadingScreen: rendered ? null : loadingScreen,
    globals,
  })
  // router.strictNotFound: a URL no page has is a 404, whatever rendered.
  return { html, status: error ? error.status : notFound ? 404 : status, renderError, rendered }
}

// Dev only: when server rendering failed, the page still works (the
// browser renders it), but the failure would otherwise only be in the
// terminal. This opens Vite's error overlay with it, over the page.
export function injectSsrErrorOverlay(html, err) {
  const payload = {
    message: `Server rendering failed, so this page was rendered in the browser instead.\n\n${err?.message ?? err}`,
    stack: String(err?.stack ?? ''),
    id: err?.id,
    frame: err?.frame,
    loc: err?.loc,
    plugin: err?.plugin,
  }
  const json = JSON.stringify(payload).replace(/</g, '\\u003c').replace(/\u2028|\u2029/g, '')
  const script =
    `<script type="module">import { ErrorOverlay } from '/@vite/client';` +
    `document.body.appendChild(new ErrorOverlay(${json}))</script>`
  return html.includes('</body>') ? html.replace('</body>', `${script}</body>`) : html + script
}

function sendDocument(res, result) {
  if (result.redirect) {
    res.statusCode = 302
    res.setHeader('Location', result.redirect)
    res.setHeader('Cache-Control', 'no-store')
    res.end()
    return
  }
  sendHtml(res, result.html, result.status)
}

function warnMissingOutlet(template, file) {
  if (!template.includes(SSR_OUTLET)) {
    console.warn(`[tylix] SSR is on, but ${file} has no ${SSR_OUTLET} where the page markup goes.`)
  }
}

// The driver list and its validation live in @tylix/shared (loadConfig
// already normalises config.frontend); this also accepts a raw config.
export function resolveFrontendDriver(config) {
  return resolveFrontendConfig(config?.frontend).driver
}

// Every hosted driver @tylix/shared knows must have a package here.
for (const driver of FRONTEND_DRIVERS) {
  if (driver !== NATIVE_DRIVER && !Object.hasOwn(FRONTEND_PACKAGES, driver)) {
    throw new Error(`No @tylix package registered for frontend driver "${driver}".`)
  }
}

export async function loadFrontendAdapter(baseDir, driver) {
  const importFromProject = createProjectImporter(baseDir)
  const pkg = FRONTEND_PACKAGES[driver]
  let mod
  try {
    mod = await importFromProject(`${pkg}/adapter`)
  } catch (err) {
    if (err.code === 'TYLIX_MISSING_PACKAGE') {
      throw new Error(
        `tylix.config sets frontend.driver to "${driver}", but ${pkg} is not installed. ` +
          `Run "npm install ${pkg}".`,
      )
    }
    throw err
  }
  const adapter = mod.default
  return { adapter, importFromProject }
}

// The packages the adapter needs at runtime, checked up front so a
// missing one is named in a single message instead of a stack trace.
async function assertRequiredPackages(baseDir, adapter) {
  const missing = []
  for (const name of adapter.requires ?? []) {
    if (!(await resolveFromProject(baseDir, name).catch(() => null))) missing.push(name)
  }
  if (missing.length > 0) {
    throw new Error(
      `The ${adapter.label ?? adapter.name} frontend needs ${missing.join(', ')}. ` +
        `Run "npm install ${missing.join(' ')}".`,
    )
  }
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

// Real folders of the linked @tylix/* packages. Vite only serves files
// inside the project by default, and a package linked from a checkout
// elsewhere (file: dependencies, npm link) lives outside it.
async function linkedPackageDirs(baseDir) {
  const scopeDir = path.join(baseDir, 'node_modules', '@tylix')
  let entries = []
  try {
    entries = await fs.readdir(scopeDir)
  } catch {
    return []
  }
  const dirs = []
  for (const name of entries) {
    try {
      const real = await fs.realpath(path.join(scopeDir, name))
      if (!real.startsWith(path.resolve(baseDir) + path.sep)) dirs.push(real)
    } catch {
      // broken link, ignore
    }
  }
  return dirs
}

async function baseViteConfig(baseDir, { adapter, importFromProject, userVite }) {
  await assertRequiredPackages(baseDir, adapter)
  const vite = await importFromProject('vite')
  // adapter.root is app/views; a project made before 2.0 keeps app/frontend.
  const root = adapter.root === 'app/views' ? resolveViewsDir(baseDir) : path.join(baseDir, adapter.root)
  const plugins = await adapter.vitePlugins({ importFromProject, root, baseDir })
  const config = {
    root,
    configFile: false,
    // Tylix serves public/ itself, before the frontend sees a request.
    publicDir: false,
    clearScreen: false,
    plugins,
    resolve: { dedupe: adapter.dedupe ?? [] },
  }
  // Order: Tylix's base, then what the adapter needs, then the project's
  // own frontend.vite settings, which win.
  const withAdapter = vite.mergeConfig(config, adapter.viteConfig ?? {})
  return { vite, config: vite.mergeConfig(withAdapter, userVite ?? {}) }
}

function sendHtml(res, html, status = 200) {
  res.statusCode = status
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(html)
}

async function createDevHost(baseDir, options) {
  const { vite, config } = await baseViteConfig(baseDir, options)
  // Under `tylix dev` the supervisor picks one HMR port for the whole
  // session. A restarted server binds that same port again, so open tabs
  // reconnect and reload; a new port each time would leave them pinging
  // the old one forever.
  const hmrPort = Number(process.env.TYLIX_DEV_HMR_PORT) || (await freePort())
  const allow = [vite.searchForWorkspaceRoot(baseDir), ...(await linkedPackageDirs(baseDir))]

  const server = await vite.createServer(
    vite.mergeConfig(config, {
      appType: 'custom',
      server: {
        middlewareMode: true,
        // Its own port: the HTTP server is created after the app, and a
        // free port avoids clashes between two apps running at once.
        hmr: { port: hmrPort },
        fs: { allow },
      },
    }),
  )

  const indexFile = path.join(config.root, 'index.html')
  const serverEntry = options.ssr ? await findServerEntry(config.root) : null
  if (options.ssr && !serverEntry) {
    throw new Error(`frontend.ssr is on, but there is no entry-server file in ${path.relative(baseDir, config.root)}.`)
  }
  if (serverEntry) keepSsrModulesFresh(server)

  // The page table and what follows from it (hostedPages.js), worked out
  // again after a file in the app changes.
  let routing = null
  server.watcher?.on('all', () => {
    routing = null
  })

  // The pages as types (app/views/router.generated.ts): now, and again
  // when a page is added, removed or changes its meta or search.
  if (usesTylixRouter(options.config)) {
    const pagesDir = path.join(resolveViewsDir(baseDir), 'pages') + path.sep
    let timer = null
    const writeTypes = () =>
      writeRouterTypes(baseDir, options.config).then(
        ({ changed }) => {
          if (changed.length) console.log(`  Page types updated: ${changed.join(', ')}`)
        },
        (err) => console.warn(`⚠ Could not write the page types: ${err.message}`),
      )
    writeTypes()
    server.watcher?.on('all', (event, file) => {
      if (typeof file !== 'string' || !file.startsWith(pagesDir)) return
      clearTimeout(timer)
      timer = setTimeout(writeTypes, 100)
      timer.unref?.()
    })
  }

  async function devDocument(req, { session, load, error = null, url = req.url, notFound = false }) {
    const raw = await fs.readFile(indexFile, 'utf-8')
    // The devtools hook first in <head>, so the Tylix router reports its
    // routes and navigations to the Tylix panel (dev only).
    const template = withDevtoolsHook(await server.transformIndexHtml(url, raw))
    let render = null
    if (serverEntry) {
      warnMissingOutlet(template, 'index.html')
      // Loaded per request, so edits to the app show up on reload.
      const entry = await server.ssrLoadModule(serverEntry)
      render = entry.render
    }
    const result = await renderDocument(Buffer.from(template), shellPositions(template), {
      render,
      url,
      session,
      load,
      error,
      notFound,
      fallback: options.settings.fallback,
      channelsPort: options.settings.channelsPort,
      extraHead: options.settings.extraHead,
      loadingScreen: options.settings.loadingScreen,
      onRenderError: (err) => server.ssrFixStacktrace(err),
    })
    if (result.renderError) result.html = injectSsrErrorOverlay(result.html, result.renderError)
    // Tylix's error overlay: browser errors placed in the app's files
    // through Vite's source maps, and the API's debug payloads.
    if (typeof result.html === 'string') {
      result.html = result.html.includes('</head>') ? result.html.replace('</head>', `${OVERLAY_SCRIPT}</head>`) : OVERLAY_SCRIPT + result.html
    }
    return result
  }

  return {
    mode: 'dev',
    // The app's own page for an error status (see renderDocument). Throws
    // if index.html can't be prepared; the server then sends its built-in
    // page.
    async renderErrorDocument(req, { error, session = null, load } = {}) {
      return (await devDocument(req, { session, load, error, url: errorDocumentUrl(req.url) })).html
    },
    vite: server,
    async routing() {
      if (!routing) {
        routing = hostedRouting(baseDir, options.config, { resolveRedirects }).then(async (found) => {
          for (const p of found.problems) if (p.severity === 'error') console.warn(`[tylix] ${p.message}`)
          return createHostedRouter(found)
        })
        routing.catch(() => {
          routing = null
        })
      }
      return routing
    },
    // The app's files can change while dev runs (pages/errors appears).
    get settings() {
      return { ...options.settings, errors: frontendSettings(baseDir, {}, options.adapter).errors }
    },
    ssr: Boolean(serverEntry),
    // Modules, CSS and Vite's own client. Resolves false when Vite
    // passes the request on.
    handle(req, res) {
      return new Promise((resolve, reject) => {
        const finished = () => resolve(true)
        res.once('finish', finished)
        res.once('close', finished)
        server.middlewares(req, res, (err) => {
          res.off('finish', finished)
          res.off('close', finished)
          if (err) reject(err)
          else resolve(false)
        })
      })
    },
    async serveHtml(req, res, { session = null, load, notFound = false } = {}) {
      try {
        sendDocument(res, await devDocument(req, { session, load, notFound }))
      } catch (err) {
        // index.html itself could not be prepared (a broken entry-server
        // import, a Vite plugin error): there is no page to fall back to,
        // so the request gets the full debug page.
        server.ssrFixStacktrace?.(err)
        console.error('[tylix] Could not render index.html:', err)
        sendHtml(res, renderFrontendDebugPage(err, req), 500)
      }
    },
    reload() {
      server.ws.send({ type: 'full-reload' })
    },
    close() {
      return server.close()
    },
  }
}

// Server rendering loads the app through Vite's SSR module graph, which
// only refreshes what the framework plugin tells it to. Angular's
// component HMR patches the browser in place and its runtime keeps the old
// component definitions, so even re-evaluating the changed module renders
// the old template. Dropping the whole SSR graph on any saved file makes
// the next render start from fresh modules. Only the SSR graph: the
// browser keeps its HMR, and dependencies left external are Node modules,
// which this never reloads.
export function keepSsrModulesFresh(server) {
  const graph = server.environments?.ssr?.moduleGraph ?? server.moduleGraph
  const invalidate = () => graph?.invalidateAll()
  for (const event of ['change', 'add', 'unlink']) server.watcher?.on(event, invalidate)
}

function renderFrontendDebugPage(err, req) {
  try {
    return renderDebugPage(buildDebugPayload(err, req, { status: 500 }))
  } catch (pageErr) {
    // The debug page must never be why a request hangs or shows nothing.
    console.error('[tylix] debug page failed:', pageErr)
    return `<!doctype html><title>Frontend error</title><pre style="padding:2rem;white-space:pre-wrap">${escapeHtml(err?.stack || err?.message || err)}</pre>`
  }
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
}

// The document settings and shell `tylix build` wrote to .tylix/frontend.
// An app built before the manifest existed gets the same from tylix.config
// and dist/client/index.html.
async function loadProductionDocument(baseDir, outDir, { config, adapter, extraHead }) {
  const built = await readFrontendManifest(baseDir)
  if (built) return { settings: built.manifest, shell: built.shell, positions: built.manifest }
  const indexFile = path.join(outDir, 'index.html')
  let shell
  try {
    shell = await fs.readFile(indexFile)
  } catch {
    throw new Error(
      `The frontend has not been built (${path.relative(baseDir, indexFile)} is missing). Run "tylix build" first.`,
    )
  }
  return { settings: frontendSettings(baseDir, config, adapter, { extraHead }), shell, positions: shellPositions(shell) }
}

async function createProductionHost(baseDir, { config, adapter, extraHead = '' }) {
  const outDir = path.join(baseDir, BUILD_DIR)
  const { settings, shell, positions } = await loadProductionDocument(baseDir, outDir, { config, adapter, extraHead })
  const { fallback, channelsPort, loadingScreen } = settings
  const documentExtraHead = settings.extraHead ?? ''

  let render = null
  if (settings.ssr) {
    const serverFile = path.join(baseDir, SERVER_BUILD_DIR, 'entry-server.js')
    try {
      await fs.access(serverFile)
    } catch {
      throw new Error(
        `SSR is on, but ${path.relative(baseDir, serverFile)} is missing. Run "tylix build" first.`,
      )
    }
    if (positions.outlet === null) warnMissingOutlet('', 'index.html')
    ;({ render } = await import(pathToFileURL(serverFile).href))
  }
  const options = { render, fallback, channelsPort, extraHead: documentExtraHead, loadingScreen }
  // From the manifest: what `tylix build` saw. A manifest from before RT6
  // has no pages or redirects, and its protected list is the config's.
  const routing = createHostedRouter({
    pages: settings.pages ?? null,
    strictNotFound: settings.strictNotFound === true,
    redirects: settings.redirects ?? [],
    protected: settings.protected ?? [],
  })

  return {
    mode: 'production',
    // The inline scripts every document has, for the strict
    // Content-Security-Policy (an app built by 3.1 or earlier has no
    // list: made from its shell).
    scriptHashes: settings.scriptHashes ?? documentScriptHashes(shell, { loadingScreen, extraHead: documentExtraHead }),
    async handle(req, res) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return false
      let urlPath
      try {
        urlPath = decodeURIComponent(String(req.url).split('?')[0])
      } catch {
        return false
      }
      if (urlPath === '/' || urlPath === '/index.html') return false

      const filePath = path.join(outDir, urlPath)
      if (!filePath.startsWith(outDir + path.sep)) return false

      let stat
      try {
        stat = await fs.stat(filePath)
      } catch {
        return false
      }
      if (!stat.isFile()) return false

      await staticFiles.send(req, res, filePath, stat, {
        contentType: MIME_TYPES[path.extname(filePath)] || 'application/octet-stream',
        // Vite fingerprints everything under assets/, so it never changes.
        cacheControl: urlPath.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'public, max-age=3600',
        versioned: true,
      })
      return true
    },
    async serveHtml(req, res, { session = null, load, anonymousLoad = null, notFound = false } = {}) {
      const links = (await routing).links(String(req.url).split('?')[0])
      // The page cache: only a page the server rendered, for a visitor who
      // isn't signed in.
      const rule = render && !notFound && !session?.user && anonymousLoad ? pageCacheFor(req) : null
      if (rule) {
        const host = req.headers?.host
        const url = req.url
        const plain = await renderDocument(shell, positions, { ...options, links, render: null, url, session })
        const name = pageCacheName({
          url,
          origin: host ? `${req.secure ? 'https' : 'http'}://${host}` : 'http://localhost',
          source: plain.html,
          build: settings.serverBuild ?? '',
        })
        const loads = watchedLoads(anonymousLoad)
        const kept = await cachedPage(rule, name, async () => {
          const result = await renderDocument(shell, positions, { ...options, links, url, session, load: loads.load })
          return result.rendered && result.status === 200 && loads.complete() ? String(result.html) : null
        })
        if (kept) {
          res.statusCode = 200
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          pageCacheHeaders(res, kept.hit)
          res.end(kept.html)
          return
        }
      }
      sendDocument(res, await renderDocument(shell, positions, { ...options, links, url: req.url, session, load, notFound }))
    },
    routing: () => routing,
    async renderErrorDocument(req, { error, session = null, load } = {}) {
      const result = await renderDocument(shell, positions, { ...options, url: errorDocumentUrl(req.url), session, load, error })
      return result.html
    },
    // protected, login and errors, as createApp needs them.
    settings,
    ssr: Boolean(render),
    reload() {},
    async close() {},
  }
}

// Production reads the document settings from .tylix/frontend/manifest.json
// (what `tylix build` saw); dev takes them from tylix.config as it is now.
// Either way the host's `settings` has protected, login and errors.
export async function createFrontendHost(baseDir, { driver, production, config, extraHead = '' }) {
  const { adapter, importFromProject } = await loadFrontendAdapter(baseDir, driver)
  const host = production
    ? await createProductionHost(baseDir, { config, adapter, extraHead })
    : await createDevHost(baseDir, {
        settings: frontendSettings(baseDir, config, adapter, { extraHead }),
        adapter,
        importFromProject,
        config,
        userVite: config?.frontend?.vite,
        ssr: ssrEnabled(config, adapter),
      })
  return { ...host, driver, label: adapter.label ?? driver }
}

// `tylix build` for a hosted frontend: a production bundle in dist/client.
export async function buildFrontend(baseDir, { driver, config, extraHead = '' }) {
  const { adapter, importFromProject } = await loadFrontendAdapter(baseDir, driver)
  const { vite, config: viteConfig } = await baseViteConfig(baseDir, {
    adapter,
    importFromProject,
    userVite: config?.frontend?.vite,
  })
  const outDir = path.join(baseDir, BUILD_DIR)
  const client = await vite.build(
    vite.mergeConfig(viteConfig, {
      mode: 'production',
      build: { outDir, emptyOutDir: true },
    }),
  )

  // SSR: a second, Node-targeted build of the server entry, which
  // `tylix start` imports to render pages.
  let serverOutDir = null
  if (ssrEnabled(config, adapter)) {
    const serverEntry = await findServerEntry(viteConfig.root)
    if (!serverEntry) {
      throw new Error(`frontend.ssr is on, but there is no entry-server file in ${path.relative(baseDir, viteConfig.root)}.`)
    }
    serverOutDir = path.join(baseDir, SERVER_BUILD_DIR)
    await vite.build(
      vite.mergeConfig(viteConfig, {
        mode: 'production',
        build: { ssr: serverEntry, outDir: serverOutDir, emptyOutDir: true },
      }),
    )
  }
  // The pages, protected paths and redirects (hostedPages.js): a mistake
  // in them stops the build, as one in native pages does.
  const routing = await hostedRouting(baseDir, config, { resolveRedirects })
  const errors = routing.problems.filter((p) => p.severity === 'error')
  if (errors.length) throw new Error(`The frontend's routes have mistakes:\n  ${errors.map((p) => p.message).join('\n  ')}`)
  const pageTypes = await writeRouterTypes(baseDir, config)
  if (pageTypes.changed.length) console.log(`✔ Page types updated: ${pageTypes.changed.join(', ')}`)
  const output = [client].flat().flatMap((built) => built.output ?? [])
  if (routing.table) {
    const pagesDir = path.join(resolveViewsDir(baseDir), 'pages')
    const { layouts } = routing.table
    const linksOf = pageLinks(output, { pagesDir, base: viteConfig.base, layouts, nested: await nestedLayouts(pagesDir, layouts) })
    routing.pages = routing.table.pages.map((page) => {
      const links = linksOf(page.file)
      return { id: page.id, path: page.path, ...(links ? { links } : {}) }
    })
  }
  // What every backend serves the document from (contract/frontend).
  const manifest = await writeFrontendManifest(baseDir, {
    clientDir: outDir,
    serverDir: serverOutDir,
    settings: { ...frontendSettings(baseDir, config, adapter, { extraHead }), ...routing },
  })
  const pageSizes = hostedPageSizes(output, baseDir)
  return { outDir, serverOutDir, manifest, pageSizes, label: adapter.label ?? driver }
}
