// The page bundle: every native page compiled ahead of time by `tylix
// build`, so a server only has to put the request's props into a finished
// HTML document. `tylix start` serves it, and the Rust backend serves the
// same files (rfcs/0001-rust-backend.md). The format is specified in
// contract/pages/README.md; keep the two in step.
//
//   .tylix/pages/
//     manifest.json
//     _assets/runtime.<hash>.js(.br|.gz), _assets/app.<hash>.js(.br|.gz)
//     _assets/page.<hash>.js(.br|.gz), one per page's own code
//     Home.html, posts/Index.html, posts/[id].html, ...
//     _not-found.html, docs/_not-found.html
//     errors/404.html, errors/5xx.html, ...
import { ssrSettings } from './pageSsr.js'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { exists as pathExists } from '@tylix/shared'
import { resolveStylesheets } from './assetVersion.js'
import { hasAppPermissions } from './permissions.js'
import { assemblePage, discoverPages, findLoadingFile, loadApiHelpers, loadComponents, pickNotFound } from './pageSources.js'
import { pageRouteTable, resolveRedirects } from './pageRoutes.js'
import { withRouteRules } from './routeRules.js'
import { loadTranslations } from './i18n.js'
import { mayPrerender, prerenderPage } from './prerender.js'

export const BUNDLE_DIR = path.join('.tylix', 'pages')
export const BUNDLE_VERSION = 2
// Where the shared script files are served; the compiler's ASSETS_PATH.
export const ASSETS_PATH = '/_tylix/assets/'
// How much compiled page HTML `tylix start` keeps in memory per process.
const BUNDLE_CACHE_BYTES = 64 * 1024 * 1024

function bundleFile(dir, name) {
  const file = path.join(dir, name)
  if (!file.startsWith(dir + path.sep)) throw new Error(`Page bundle file "${name}" is outside ${BUNDLE_DIR}`)
  return file
}

const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']
const SKIP_DIRS = new Set(['node_modules', '.git', '.tylix'])

// The options every page is compiled with. createApp and `tylix build`
// both get them from here, so a bundle is only used when it was compiled
// exactly the way the server would compile the page itself.
export async function pageRenderSettings(baseDir, config, { extraHead = '', production = false } = {}) {
  const settings = {
    // With app/types/api.rules.json, for `form … from` (routeRules.js).
    language: withRouteRules(config.compiler, baseDir),
    loadingBar: config.loadingBar !== false,
    loadingScreen: config.loadingScreen !== false,
    // `navigation: 'client'`: links between pages swap the page without a
    // reload (the layout stays mounted). The object form adds options:
    // { mode: 'client', viewTransitions: true, engine: 'router' }.
    ...navigationSettings(config.navigation),
    // `ssr: true`: pages are rendered on the server and adopted by the
    // browser (pageSsr.js). Recorded in the bundle for the Rust and Go
    // backends.
    ...ssrSettings(config.ssr),
    channelsPort: config.channels?.port ?? 6001,
    permissionsEnforced: await hasAppPermissions(baseDir),
    extraHead,
    // router.redirects, as written: part of the fingerprint, so a bundle
    // built before a change is stale. The bundle keeps them resolved.
    ...(config.router?.redirects?.length ? { redirects: config.router.redirects } : {}),
    // router.routes, likewise: a changed table makes the bundle stale.
    ...(config.router?.routes ? { routeTable: config.router.routes } : {}),
  }
  // app/lang/<locale>.json (i18n.js), read again when a file changes, so
  // dev follows edits without a restart. In production they are read
  // once: listing app/lang and checking each file cost a directory read
  // and a stat per locale on every request (pages and the locale prefix
  // lookup in front of every request, static files included).
  let translations
  Object.defineProperty(settings, 'i18n', {
    enumerable: true,
    get: () => {
      if (!production) return loadTranslations(baseDir, config.i18n) ?? undefined
      if (translations === undefined) translations = loadTranslations(baseDir, config.i18n) ?? null
      return translations ?? undefined
    },
  })
  return settings
}

function navigationSettings(value) {
  const options = typeof value === 'string' || value == null ? { mode: value ?? 'document' } : value
  if (typeof options !== 'object' || !['client', 'document'].includes(options.mode ?? 'document')) {
    throw new Error(`tylix.config: navigation must be "client", "document" or { mode: "client", viewTransitions: true }, got ${JSON.stringify(value)}`)
  }
  // engine: "router" (@tylix/router/native, the default since 3.0) or
  // "classic" (T2's, the 2.x default). Only the object form names it.
  const engine = options.engine ?? 'router'
  if (!['classic', 'router'].includes(engine)) {
    throw new Error(`tylix.config: navigation.engine must be "classic" or "router", got ${JSON.stringify(options.engine)}`)
  }
  const prefetch = options.prefetch ?? 'viewport'
  if (!['viewport', 'hover'].includes(prefetch)) {
    throw new Error(`tylix.config: navigation.prefetch must be "viewport" or "hover", got ${JSON.stringify(options.prefetch)}`)
  }
  const client = options.mode === 'client'
  return {
    navigation: client,
    viewTransitions: client && options.viewTransitions === true,
    // Always written: a bundle from 2.x (classic, which wrote nothing)
    // is stale under 3.0 and gets rebuilt with the router engine.
    navigationEngine: engine,
    // Only when it isn't the default, so other bundles stay current.
    ...(client && prefetch === 'hover' ? { prefetch } : {}),
  }
}

async function packageVersion(specifier) {
  try {
    const file = fileURLToPath(import.meta.resolve(`${specifier}/package.json`))
    return JSON.parse(await fs.readFile(file, 'utf-8')).version
  } catch {
    // Packages with an "exports" map that hides package.json.
    const entry = fileURLToPath(import.meta.resolve(specifier))
    let dir = path.dirname(entry)
    while (dir !== path.dirname(dir)) {
      try {
        const pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf-8'))
        if (pkg.name === specifier) return pkg.version
      } catch {}
      dir = path.dirname(dir)
    }
    return 'unknown'
  }
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex')
}

async function walkFiles(dir, accept, out = []) {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await walkFiles(full, accept, out)
    } else if (entry.isFile() && accept(full)) {
      out.push(full)
    }
  }
  return out
}

// The files whose contents decide what the bundle holds: every .tyx under
// app/ (pages, layouts, components, capabilities, loading.tyx), the
// app/useApi helpers, app/head.html and app/index.html, and the lockfile
// (which pins the packages that pages import components from). `extra`
// adds .tyx files outside app/ that a page imports, found during the build.
async function inputFiles(baseDir, extra = []) {
  const app = path.join(baseDir, 'app')
  const useApi = path.join(app, 'useApi') + path.sep
  const files = await walkFiles(app, (f) => f.endsWith('.tyx') || f.startsWith(useApi))
  for (const name of ['head.html', 'index.html']) files.push(path.join(app, name))
  for (const name of LOCKFILES) files.push(path.join(baseDir, name))
  for (const rel of extra) files.push(path.join(baseDir, rel))
  return [...new Set(files)]
}

async function hashInputs(baseDir, files) {
  const inputs = {}
  for (const file of files.sort()) {
    let content
    try {
      content = await fs.readFile(file)
    } catch {
      continue // an optional file this app doesn't have
    }
    inputs[path.relative(baseDir, file).split(path.sep).join('/')] = sha256(content)
  }
  return inputs
}

// Everything that would change the compiled pages, as one hash.
function fingerprintOf({ builtWith, settings, stylesheets, inputs }) {
  return sha256(JSON.stringify({ version: BUNDLE_VERSION, builtWith, settings, stylesheets, inputs }))
}

async function builtWith() {
  return {
    compiler: await packageVersion('@tylix/compiler'),
    cli: JSON.parse(await fs.readFile(new URL('../../package.json', import.meta.url), 'utf-8')).version,
  }
}

// .tyx files outside app/ that `source` (in `file`) imports, followed
// through their own imports. Files inside app/ are hashed anyway.
async function localImportsOutsideApp(baseDir, extractImports, file, source, found) {
  const app = path.join(baseDir, 'app') + path.sep
  let imports
  try {
    ;({ imports } = extractImports(source))
  } catch {
    return // the compile step reports it
  }
  for (const imp of imports) {
    if (imp.kind !== 'local') continue
    let target = path.resolve(path.dirname(file), imp.specifier)
    if (!path.extname(target)) target += '.tyx'
    if (target.startsWith(app) || found.has(target)) continue
    let text
    try {
      text = await fs.readFile(target, 'utf-8')
    } catch {
      continue
    }
    found.add(target)
    await localImportsOutsideApp(baseDir, extractImports, target, text, found)
  }
}

// A shared script file compressed both ways. `tylix build` compresses as
// hard as it can (once, for files that are then served for good); the dev
// server compresses fast.
export function compressAsset(code, mode = 'build') {
  const text = Buffer.from(code)
  const quality = mode === 'build' ? zlib.constants.BROTLI_MAX_QUALITY : 5
  return {
    br: zlib.brotliCompressSync(text, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: quality,
        [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: text.length,
      },
    }),
    gzip: zlib.gzipSync(text, { level: mode === 'build' ? 9 : 6 }),
  }
}

// The components every page gets (app/pages/components and what they
// import), in the order assemblePage() merges them. They go in the shared
// app file; a page's explicit imports that differ stay with the page.
export function sharedComponents(loaded) {
  return { ...loaded.imported, ...loaded.components }
}

function bundleFileName(pagesDir, filePath) {
  return path.relative(pagesDir, filePath).split(path.sep).join('/').replace(/\.tyx$/, '.html')
}

export class PageBundleError extends Error {
  constructor(failures) {
    super(`${failures.length} page(s) failed to compile`)
    this.failures = failures // [{ file, error }]
  }
}

// Compiles every page, not-found page and error page into
// <baseDir>/.tylix/pages. Throws PageBundleError listing every page that
// failed; the previous bundle is then left as it was.
// `pwa` is createPwa()'s result (or null): its manifest, service worker
// and offline page go into _pwa/, for servers that can't make them.
export async function buildPageBundle(baseDir, { settings, pwa = null }) {
  const compiler = await import('@tylix/compiler')
  const { extractImports, resolveImportedComponents, renderPageBundleEntry, renderSharedAssets, transpileTsToJs, PROPS_SLOT, ASSETS_PATH } = compiler
  const pagesDir = path.join(baseDir, 'app', 'pages')

  const found = await discoverPages(pagesDir, settings.routeTable ? { routes: settings.routeTable } : {})
  if (found.table?.problems.some((p) => p.severity === 'error')) {
    const lines = found.table.problems.filter((p) => p.severity === 'error').map((p) => `  ${p.message}`)
    throw new Error(`${found.table.configFile}: router.routes has problems:\n${lines.join('\n')}`)
  }
  const tableRoutes = new Map(found.pages.filter((p) => p.route).map((p) => [p.filePath, p.route]))
  const loaded = await loadComponents(pagesDir, { baseDir, extractImports, resolveImportedComponents })
  const apiHelpers = await loadApiHelpers(baseDir, transpileTsToJs)
  const stylesheets = await resolveStylesheets(baseDir)
  const { language, redirects: redirectConfig, routeTable, ...renderOptions } = settings
  const options = {
    ...renderOptions,
    language,
    apiHelpers,
    stylesheets,
    capabilitiesDir: path.join(baseDir, 'app', 'capabilities'),
    headFile: path.join(baseDir, 'app', 'head.html'),
    shellFile: path.join(baseDir, 'app', 'index.html'),
    loadingFile: path.join(baseDir, 'app', 'loading.tyx'),
  }

  // Inputs are hashed before anything compiles, so a file saved during the
  // build can only make the bundle look stale, never make stale pages look
  // fresh. .tyx files outside app/ that any page, layout or component
  // imports are inputs too.
  const outside = new Set()
  for (const file of await inputFiles(baseDir)) {
    if (file.endsWith('.tyx')) {
      await localImportsOutsideApp(baseDir, extractImports, file, await fs.readFile(file, 'utf-8'), outside)
    }
  }
  const extraInputs = [...outside].map((f) => path.relative(baseDir, f).split(path.sep).join('/')).sort()
  const inputs = await hashInputs(baseDir, await inputFiles(baseDir, extraInputs))

  const sources = [
    ...found.pages.map((p) => p.filePath),
    ...found.notFound.map((n) => n.file),
    ...Object.values(found.errorPages),
  ]

  // Each page is written as soon as it compiles (a large app's pages add
  // up to hundreds of MB), into a folder next to the old bundle that is
  // swapped in at the end, so a failed build never leaves half a bundle.
  const outDir = path.join(baseDir, BUNDLE_DIR)
  const tmpDir = `${outDir}.tmp-${process.pid}`
  await fs.rm(tmpDir, { recursive: true, force: true })
  await fs.mkdir(tmpDir, { recursive: true })

  const files = new Map() // bundle file name -> { slot (bytes), source }
  const failures = []
  try {
    // The runtime and every shared component, as two files all pages load
    // (see renderSharedAssets).
    // What each route is (contract/router/manifest.md): its ID, layout,
    // guards and hints; the app file gets the IDs, paths and search rules
    // for href() and route IDs in navigateTo().
    const table = await pageRouteTable(baseDir, { language, ...(routeTable ? { routes: routeTable } : {}) })
    const assets = await renderSharedAssets({
      components: sharedComponents(loaded),
      apiHelpers,
      capabilitiesDir: options.capabilitiesDir,
      language,
      i18n: options.i18n,
      navigationEngine: options.navigationEngine,
      routes: table.routes,
    })
    options.assets = assets
    const assetFiles = {}
    await fs.mkdir(path.join(tmpDir, '_assets'), { recursive: true })
    const writeAsset = async (asset) => {
      const url = ASSETS_PATH + asset.file
      // Page files are named by their content, so two pages with the same
      // code share one.
      if (assetFiles[url]) return
      const name = `_assets/${asset.file}`
      const encoded = compressAsset(asset.code, 'build')
      await fs.writeFile(path.join(tmpDir, name), asset.code)
      await fs.writeFile(path.join(tmpDir, `${name}.br`), encoded.br)
      await fs.writeFile(path.join(tmpDir, `${name}.gz`), encoded.gzip)
      assetFiles[url] = { file: name, br: `${name}.br`, gzip: `${name}.gz` }
    }
    for (const asset of [assets.runtime, assets.app]) await writeAsset(asset)
    // The hashes of the inline scripts the pages still have (the theme
    // script, the project's head.html, ...), for a Content-Security-Policy
    // without 'unsafe-inline' (contract/pages/README.md).
    const scriptHashes = new Set()

    for (const filePath of new Set(sources)) {
      try {
        const raw = await fs.readFile(filePath, 'utf-8')
        const { imports: pageImports, source } = extractImports(raw)
        const { layout, components } = await assemblePage({
          baseDir,
          pagesDir,
          filePath,
          pageImports,
          loaded,
          extractImports,
          resolveImportedComponents,
          layoutFiles: tableRoutes.get(filePath)?.layouts ?? null,
        })
        const permissions = tableRoutes.get(filePath)?.permissions ?? []
        const loadingFile = await findLoadingFile(baseDir, pagesDir, filePath)
        const relSource = path.relative(baseDir, filePath).split(path.sep).join('/')
        const route = table.routes.find((r) => !r.alias && r.source === relSource) ?? null
        const { html, slot, page, scripts } = await renderPageBundleEntry(source, components, { ...options, layout, permissions, loadingFile, route })
        if (page) await writeAsset(page)
        for (const hash of scripts ?? []) scriptHashes.add(hash)
        const name = bundleFileName(pagesDir, filePath)
        await fs.mkdir(path.dirname(path.join(tmpDir, name)), { recursive: true })
        await fs.writeFile(path.join(tmpDir, name), html)
        files.set(name, {
          slot: Buffer.byteLength(html.slice(0, slot), 'utf-8'),
          source: path.relative(baseDir, filePath).split(path.sep).join('/'),
        })
      } catch (error) {
        failures.push({ file: filePath, error })
      }
    }
    if (failures.length > 0) throw new PageBundleError(failures)

    let pwaFiles
    if (pwa?.bundleFiles) {
      const { manifest: manifestJson, worker, workerUrl, scope, offline } = pwa.bundleFiles
      await fs.mkdir(path.join(tmpDir, '_pwa'), { recursive: true })
      await fs.writeFile(path.join(tmpDir, '_pwa', 'manifest.webmanifest'), manifestJson)
      await fs.writeFile(path.join(tmpDir, '_pwa', 'sw.js'), worker)
      if (offline !== null) await fs.writeFile(path.join(tmpDir, '_pwa', 'offline.html'), offline)
      pwaFiles = {
        manifest: '_pwa/manifest.webmanifest',
        worker: '_pwa/sw.js',
        workerUrl,
        scope,
        offline: offline === null ? null : '_pwa/offline.html',
      }
    }

    // The route table (above) goes in the manifest too. Added to format 2;
    // readers ignore what they don't know.
    // router.redirects with route IDs turned into paths; a table with
    // errors fails the build (tylix routes:check says what is wrong).
    const resolved = resolveRedirects(redirectConfig, table.routes)
    // i18n.prefix: the locales page URLs may start with (default first).
    const i18n = options.i18n
    const localePrefix = i18n?.prefix && i18n.locales?.length ? { locales: i18n.locales, default: i18n.default ?? i18n.locales[0], mode: i18n.prefix } : null
    const redirectErrors = resolved.problems.filter((p) => p.severity === 'error')
    if (redirectErrors.length) throw new Error(`router.redirects in tylix.config:\n${redirectErrors.map((p) => `  ${p.message}`).join('\n')}`)
    const described = new Map(table.routes.map((r) => [`${r.source}\0${r.path}`, r]))
    const routeFields = (filePath, routePath) => {
      const r = described.get(`${path.relative(baseDir, filePath).split(path.sep).join('/')}\0${routePath}`)
      if (!r) return {}
      return {
        id: r.id,
        source: r.source,
        layouts: r.layouts,
        ...(r.title !== null ? { title: r.title } : {}),
        meta: r.meta,
        permissions: r.permissions,
        needs: r.needs,
        prefetch: r.prefetch,
        ...(r.alias ? { alias: r.alias } : {}),
      }
    }

    // Pages that are the same for everybody, rendered now (prerender.js):
    // route -> [{ locale, file }], the default locale first. Not with
    // i18n.prefix, where a page has another URL in each locale.
    const prerendered = new Map()
    if (settings.ssr && !localePrefix) {
      const { renderPageOnServer, serializeProps } = compiler
      const props = serializeProps({})
      const scripts = new Map()
      const readAsset = async (src) => {
        if (!assetFiles[src]) return null
        if (!scripts.has(src)) scripts.set(src, await fs.readFile(path.join(tmpDir, assetFiles[src].file), 'utf-8'))
        return scripts.get(src)
      }
      await fs.mkdir(path.join(tmpDir, '_prerendered'), { recursive: true })
      for (const { filePath, routePath } of found.pages) {
        const route = described.get(`${path.relative(baseDir, filePath).split(path.sep).join('/')}\0${routePath}`)
        if (!route || !mayPrerender({ ...route, path: routePath })) continue
        const template = await fs.readFile(path.join(tmpDir, bundleFileName(pagesDir, filePath)), 'utf-8')
        const html = template.replace(PROPS_SLOT, () => props)
        const documents = []
        for (const locale of i18n?.locales?.length ? i18n.locales : ['']) {
          const rendered = await prerenderPage({ html, path: routePath, locale, renderPageOnServer, readAsset })
          if (rendered === null) break
          // Named by its content: one file for two routes with one page.
          documents.push({ locale, file: `_prerendered/${sha256(rendered).slice(0, 16)}.html`, rendered })
        }
        if (documents.length !== (i18n?.locales?.length || 1)) continue
        for (const { file, rendered } of documents) await fs.writeFile(path.join(tmpDir, file), rendered)
        prerendered.set(`${filePath}\0${routePath}`, documents.map(({ locale, file }) => ({ locale, file })))
      }
    }

    const versions = await builtWith()
    const fingerprint = fingerprintOf({ builtWith: versions, settings, stylesheets, inputs })
    const manifest = {
      version: BUNDLE_VERSION,
      builtWith: versions,
      fingerprint,
      // Names this build: the start of the fingerprint, so the same
      // sources and settings give the same ID.
      buildId: fingerprint.slice(0, 16),
      slot: PROPS_SLOT,
      // Pages are rendered on the server too (ssr in tylix.config).
      ssr: settings.ssr === true,
      // The app has roles and permissions (app/permissions): a page's
      // `permissions` block is checked on client navigation
      // (contract/pages/guards.md).
      ...(settings.permissionsEnforced ? { permissionsEnforced: true } : {}),
      stylesheets,
      pages: found.pages.map(({ filePath, routePath }) => ({
        route: routePath,
        file: bundleFileName(pagesDir, filePath),
        params: routePath
          .split('/')
          .filter((s) => s.startsWith(':'))
          .map((s) => s.slice(1)),
        ...routeFields(filePath, routePath),
        ...(prerendered.has(`${filePath}\0${routePath}`) ? { prerendered: prerendered.get(`${filePath}\0${routePath}`) } : {}),
      })),
      notFound: found.notFound.map(({ segments, file }) => ({
        prefix: '/' + segments.join('/'),
        file: bundleFileName(pagesDir, file),
      })),
      errors: Object.fromEntries(
        Object.entries(found.errorPages).map(([name, file]) => [name, bundleFileName(pagesDir, file)]),
      ),
      files: Object.fromEntries([...files].sort(([a], [b]) => (a < b ? -1 : 1))),
      assets: assetFiles,
      // Hashes for script-src: every inline script any page has, sorted.
      csp: { scriptHashes: [...scriptHashes].sort() },
      inputs,
      extraInputs,
      ...(pwaFiles ? { pwa: pwaFiles } : {}),
      ...(resolved.redirects.length ? { redirects: resolved.redirects.map(({ from, to, status }) => ({ from, to, status })) } : {}),
      // i18n.prefix (contract/router, "Locale prefixes").
      ...(localePrefix ? { localePrefix } : {}),
    }
    await fs.writeFile(path.join(tmpDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
    // Build output, never source: keep it out of git even without a
    // project .gitignore entry.
    await fs.writeFile(path.join(baseDir, '.tylix', '.gitignore'), '*\n')
    await fs.rm(outDir, { recursive: true, force: true })
    await fs.rename(tmpDir, outDir)
    return { outDir, manifest }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
}

// Why the bundle on disk can't be used for this app as it is now, or null
// when it can. Names the first changed file, so the warning is useful.
function staleReason(manifest, current) {
  if (manifest.builtWith?.compiler !== current.builtWith.compiler || manifest.builtWith?.cli !== current.builtWith.cli) {
    return `it was built with @tylix/compiler ${manifest.builtWith?.compiler} and @tylix/cli ${manifest.builtWith?.cli}, this is ${current.builtWith.compiler} and ${current.builtWith.cli}`
  }
  const before = manifest.inputs ?? {}
  for (const file of new Set([...Object.keys(before), ...Object.keys(current.inputs)])) {
    if (before[file] !== current.inputs[file]) {
      if (!(file in current.inputs)) return `${file} was removed since the build`
      if (!(file in before)) return `${file} was added since the build`
      return `${file} changed since the build`
    }
  }
  if (JSON.stringify(manifest.stylesheets) !== JSON.stringify(current.stylesheets)) return 'the stylesheets in public/ changed since the build'
  return 'the app settings (tylix.config, .env or the PWA files) changed since the build'
}

// The bundle in <baseDir>/.tylix/pages, if it matches the app as it is now.
//   { status: 'missing' }                  no bundle (never built)
//   { status: 'stale', reason }            built, but something changed since
//   { status: 'ok', bundle }               ready to serve
// A bundle that is there but broken (unreadable, bad slot) throws.
export async function loadPageBundle(baseDir, { settings }) {
  const dir = path.join(baseDir, BUNDLE_DIR)
  const manifestFile = path.join(dir, 'manifest.json')
  if (!(await pathExists(manifestFile))) return { status: 'missing' }

  let manifest
  try {
    manifest = JSON.parse(await fs.readFile(manifestFile, 'utf-8'))
  } catch (err) {
    throw new Error(`${path.relative(baseDir, manifestFile)} is not valid JSON (${err.message}). Run \`tylix build\` again.`)
  }
  if (manifest.version !== BUNDLE_VERSION) {
    return { status: 'stale', reason: `it is format version ${manifest.version}, this Tylix reads version ${BUNDLE_VERSION}` }
  }

  const inputs = await hashInputs(baseDir, await inputFiles(baseDir, manifest.extraInputs ?? []))
  const current = { builtWith: await builtWith(), settings, stylesheets: await resolveStylesheets(baseDir), inputs }
  if (manifest.fingerprint !== fingerprintOf(current)) {
    return { status: 'stale', reason: staleReason(manifest, current) }
  }

  // The shared script files are small and every page needs them: read
  // them all now.
  const assets = new Map() // URL path -> { identity, br, gzip } (Buffers)
  for (const [url, entry] of Object.entries(manifest.assets ?? {})) {
    const versions = {}
    for (const [encoding, name] of [['identity', entry.file], ['br', entry.br], ['gzip', entry.gzip]]) {
      if (!name) continue
      try {
        versions[encoding] = await fs.readFile(bundleFile(dir, name))
      } catch {
        throw new Error(`${path.join(BUNDLE_DIR, name)} is missing. Run \`tylix build\` again.`)
      }
    }
    assets.set(url, versions)
  }

  // Every file is checked now, by reading just the bytes at its slot, so a
  // broken bundle fails at startup rather than on some later request.
  const slot = Buffer.from(manifest.slot)
  for (const [name, entry] of Object.entries(manifest.files)) {
    const file = bundleFile(dir, name)
    let handle
    try {
      handle = await fs.open(file)
      const { bytesRead, buffer } = await handle.read(Buffer.alloc(slot.length), 0, slot.length, entry.slot)
      if (bytesRead !== slot.length || !buffer.equals(slot)) throw new Error('slot')
    } catch (err) {
      const what = err.code === 'ENOENT' ? 'is missing' : `has no props slot at byte ${entry.slot}`
      throw new Error(`${path.join(BUNDLE_DIR, name)} ${what}. Run \`tylix build\` again.`)
    } finally {
      await handle?.close()
    }
  }

  for (const { file } of manifest.pages.flatMap((page) => page.prerendered ?? [])) {
    if (!(await pathExists(bundleFile(dir, file)))) throw new Error(`${path.join(BUNDLE_DIR, file)} is missing. Run \`tylix build\` again.`)
  }

  // Pages are read on first use and kept split at their slot, so a request
  // only joins three buffers. The cache has a byte budget; the least
  // recently used pages are read again when needed.
  const cache = new Map() // name -> [before, after]
  let cachedBytes = 0
  async function partsOf(name) {
    let parts = cache.get(name)
    if (parts) {
      cache.delete(name)
      cache.set(name, parts)
      return parts
    }
    // A prerendered page has no slot: it is kept whole.
    const entry = manifest.files[name] ?? (name.startsWith('_prerendered/') ? { whole: true } : null)
    if (!entry) throw new Error(`The page bundle has no file "${name}"`)
    const html = await fs.readFile(bundleFile(dir, name))
    if (!entry.whole && !html.subarray(entry.slot, entry.slot + slot.length).equals(slot)) {
      throw new Error(`${path.join(BUNDLE_DIR, name)} changed after the server started. Run \`tylix build\` and restart.`)
    }
    parts = entry.whole ? [html, Buffer.alloc(0)] : [html.subarray(0, entry.slot), html.subarray(entry.slot + slot.length)]
    cache.set(name, parts)
    cachedBytes += html.length
    for (const [oldName, [before, after]] of cache) {
      if (cachedBytes <= BUNDLE_CACHE_BYTES || cache.size === 1) break
      cache.delete(oldName)
      cachedBytes -= before.length + after.length + slot.length
    }
    return parts
  }

  const { serializeProps } = await import('@tylix/compiler')
  const notFound = manifest.notFound.map(({ prefix, file }) => ({
    segments: prefix.split('/').filter(Boolean),
    file,
  }))

  return {
    status: 'ok',
    bundle: {
      manifest,
      pages: manifest.pages,
      // The page `file` with `props` in its slot: the same bytes the
      // compiler would make for those props.
      async render(file, props = {}) {
        const [before, after] = await partsOf(file)
        return Buffer.concat([before, Buffer.from(serializeProps(props)), after])
      },
      // A prerendered page, as the build wrote it.
      async prerendered(file) {
        return (await partsOf(file))[0]
      },
      // A shared script file (`/_tylix/assets/...`) as
      // { identity, br, gzip } (the encodings it has), or null.
      asset(urlPath) {
        return assets.get(urlPath) ?? null
      },
      // The closest _not-found page for a URL path, or null.
      notFoundFor(urlPath) {
        return pickNotFound(notFound, urlPath)
      },
      // The error page for a status: errors/<status>, then errors/<N>xx.
      errorPageFor(status) {
        return manifest.errors[String(status)] ?? manifest.errors[`${String(status)[0]}xx`] ?? null
      },
    },
  }
}
