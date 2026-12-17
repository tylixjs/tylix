// Where a native app's pages come from: which .tyx files are pages, the
// route each one answers, the closest _not-found.tyx, the error pages, and
// the layout and components compiled into each page. Shared by the server
// (createApp.js) and `tylix build`, which writes the page bundle from the
// same rules (pageBundle.js).
import fs from 'node:fs/promises'
import path from 'node:path'
import { detectLanguage, exists as pathExists, loadConfig, pascalCase } from '@tylix/shared'
import { normalizeRouteTable } from '@tylix/router/table'
import { stripModuleSyntax } from './stripModuleSyntax.js'

// Special page file. The closest one to the requested URL renders with a
// 404 status. It is never a route itself.
export const NOT_FOUND_FILE = '_not-found.tyx'
export const LOADING_FILE = '_loading.tyx'

// Error pages: app/pages/errors/<status>.tyx (404.tyx, 503.tyx, ...), with
// errors/4xx.tyx and errors/5xx.tyx as the fallback for their family.
// They render for browser navigations that end in that status: an
// unknown URL, abort(403) in a route, a crash in production. They are
// never routes themselves. See errorPageFiles() below.
export const ERRORS_DIR = 'errors'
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

export async function loadApiHelpers(baseDir, transpileTsToJs) {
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

// What the type check reads besides the page: app/useApi's helpers and
// the app's page types (app/types/router.d.ts, global declarations for
// href() and navigateTo()).
export async function loadApiHelpersForTypecheck(baseDir) {
  const sources = []
  const apiDir = path.join(baseDir, 'app', 'useApi')
  if (await pathExists(apiDir)) {
    const entries = await fs.readdir(apiDir, { withFileTypes: true })
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (entry.isFile() && entry.name.endsWith('.ts')) {
        const raw = await fs.readFile(path.join(apiDir, entry.name), 'utf-8')
        sources.push(stripModuleSyntax(raw))
      }
    }
  }
  const pageTypes = path.join(baseDir, 'app', 'types', 'router.d.ts')
  if (await pathExists(pageTypes)) sources.push(await fs.readFile(pageTypes, 'utf-8'))
  return sources.join('\n\n')
}

// Entries in name order, so the same files give the same routes (and the
// same page bundle) on every machine. readdir order depends on the file
// system, and the first route registered wins a tie.
async function readDirSorted(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true })
  return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

async function walkPagesDir(dir) {
  const entries = await readDirSorted(dir)
  const files = []
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name === 'components') continue
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await walkPagesDir(fullPath)))
    } else if (
      entry.name.endsWith('.tyx') &&
      entry.name !== '_layout.tyx' &&
      entry.name !== NOT_FOUND_FILE &&
      entry.name !== LOADING_FILE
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
// _marketing/Pricing.tyx  -> /pricing (a `_name` folder is a group)
export function filePathToRoute(pagesDir, filePath) {
  const relative = path.relative(pagesDir, filePath).replace(/\.tyx$/, '')
  const segments = relative.split(path.sep)

  const routeSegments = segments
    .map((segment, i) => {
      const isLast = i === segments.length - 1
      if (isLast && segment === 'Index') return null
      if (!isLast && isGroupFolder(segment)) return null

      const dynamicMatch = /^\[(.+)\]$/.exec(segment)
      if (dynamicMatch) return `:${dynamicMatch[1]}`

      return segment.toLowerCase()
    })
    .filter((segment) => segment !== null)

  const routePath = '/' + routeSegments.join('/')
  return routePath.length > 1 ? routePath.replace(/\/$/, '') : routePath
}

// A route group (contract/router/README.md, "Page files"): a folder named
// `_name` adds nothing to its pages' paths or route IDs.
export function isGroupFolder(name) {
  return name.length > 1 && name.startsWith('_')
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
// The layouts a page renders in, outermost first (contract/router/
// README.md, "Layouts"): the nearest _layout.tyx, then, while a layout's
// meta section says `nested true`, the nearest one above its folder.
// Without `nested`, a layout replaces the ones above it, as layouts
// always did.
export async function findLayoutsForFile(pagesDir, filePath, extractImports = (raw) => ({ imports: [], source: raw })) {
  const { describeLayout } = await import('@tylix/compiler')
  const chain = []
  let dir = path.dirname(filePath)
  while (true) {
    const layoutPath = path.join(dir, '_layout.tyx')
    if (await pathExists(layoutPath)) {
      const raw = await fs.readFile(layoutPath, 'utf-8')
      const { imports, source } = extractImports(raw)
      chain.unshift({ source, imports, file: layoutPath })
      let nested = false
      try {
        nested = describeLayout(source).nested
      } catch {
        // A layout that doesn't parse says so when it compiles.
      }
      if (!nested) return chain
    }
    if (dir === pagesDir || !dir.startsWith(pagesDir)) return chain
    dir = path.dirname(dir)
  }
}

// The loading page a page shows while it starts and makes requests: the
// nearest _loading.tyx in its folder or above, up to app/pages, else
// app/loading.tyx.
export async function findLoadingFile(baseDir, pagesDir, filePath) {
  let dir = path.dirname(filePath)
  while (dir.startsWith(pagesDir)) {
    const file = path.join(dir, LOADING_FILE)
    if (await pathExists(file)) return file
    if (dir === pagesDir) break
    dir = path.dirname(dir)
  }
  return path.join(baseDir, 'app', 'loading.tyx')
}

// Adds "In <label>: " to an error message once, so a failure inside a
// component or layout says which file it came from.
export function labelError(err, label) {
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
export async function loadComponents(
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

// A folder's own file comes before those of its subfolders, so for a
// group (which adds no segment) the folder above wins a tie.
export async function collectNotFoundFiles(dir, segments = [], found = []) {
  const entries = await readDirSorted(dir).catch(() => [])
  if (entries.some((entry) => entry.isFile() && entry.name === NOT_FOUND_FILE)) {
    found.push({ segments, file: path.join(dir, NOT_FOUND_FILE) })
  }
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name !== 'components') {
      const dynamic = /^\[(.+)\]$/.exec(entry.name)
      const segment = dynamic ? `:${dynamic[1]}` : entry.name.toLowerCase()
      await collectNotFoundFiles(
        path.join(dir, entry.name),
        isGroupFolder(entry.name) ? segments : [...segments, segment],
        found,
      )
    }
  }
  return found
}

// The deepest not-found file whose folder prefix matches the URL.
export function pickNotFound(found, urlPath) {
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

// Every page of a native app, in the order the server registers them
// (fewest ":param" segments first, Home.tyx also at "/" last), the
// _not-found.tyx files, and the error pages by name ("404", "4xx", ...).
// `routes`: router.routes as written (contract/router/README.md, "Route
// table"); read from the app's tylix.config when not given. With a table,
// the pages are its routes in its order, each with `route` (the
// normalized entry: id, layouts, meta, permissions), and `table` holds
// { routes, problems, configFile }.
export async function discoverPages(pagesDir, { routes } = {}) {
  if (!(await pathExists(pagesDir))) return { pages: [], homeFile: null, notFound: [], errorPages: {} }

  const configured = routes === undefined ? await configuredRoutes(pagesDir) : { routes, configFile: 'tylix.config' }
  let pages
  let homeFile = null
  let table
  if (configured.routes != null) {
    table = { ...(await normalizePageTable(pagesDir, configured.routes)), configFile: configured.configFile }
    pages = table.routes.map((route) => ({ filePath: path.join(pagesDir, ...route.page.split('/')), routePath: route.path, route }))
  } else {
    const files = (await walkPagesDir(pagesDir)).filter((f) => !isErrorPageFile(pagesDir, f))
    pages = files
      .map((filePath) => ({ filePath, routePath: filePathToRoute(pagesDir, filePath) }))
      .sort(bySpecificity)

    const home = path.join(pagesDir, 'Home.tyx')
    homeFile = files.includes(home) ? home : null
    if (homeFile) pages.push({ filePath: homeFile, routePath: '/' })
  }

  const errorPages = {}
  const errorsDir = path.join(pagesDir, ERRORS_DIR)
  for (const entry of await readDirSorted(errorsDir).catch(() => [])) {
    if (entry.isFile() && ERROR_PAGE_NAME.test(entry.name)) {
      errorPages[entry.name.replace(/\.tyx$/, '')] = path.join(errorsDir, entry.name)
    }
  }

  return { pages, homeFile, notFound: await collectNotFoundFiles(pagesDir), errorPages, ...(table ? { table } : {}) }
}

// router.routes from the tylix.config of the app whose pages are at
// pagesDir (<app>/app/pages), with the config file's name for messages.
async function configuredRoutes(pagesDir) {
  const baseDir = path.dirname(path.dirname(pagesDir))
  const language = await detectLanguage(baseDir)
  const configFile = `tylix.config.${language === 'typescript' ? 'ts' : 'js'}`
  if (!(await pathExists(path.join(baseDir, configFile)))) return { routes: undefined, configFile }
  const config = await loadConfig(baseDir, language)
  return { routes: config.router?.routes, configFile }
}

// Every .tyx file under the pages folder, relative, "/"-separated: what a
// table's `page` and `layout` may name.
async function allPageFiles(dir, prefix = '') {
  const out = []
  for (const entry of await readDirSorted(dir).catch(() => [])) {
    if (entry.isDirectory()) out.push(...(await allPageFiles(path.join(dir, entry.name), `${prefix}${entry.name}/`)))
    else if (entry.name.endsWith('.tyx')) out.push(prefix + entry.name)
  }
  return out
}

// The table's routes and problems (@tylix/router/table), plus one the
// server needs: a page file is compiled once, so every entry that lists
// it must give it the same layouts and permissions.
export async function normalizePageTable(pagesDir, routes) {
  const { routes: list, problems } = normalizeRouteTable(routes, { files: await allPageFiles(pagesDir) })
  const first = new Map()
  for (const route of list) {
    const key = JSON.stringify([route.layouts, [...route.permissions].sort()])
    const seen = first.get(route.page)
    if (seen === undefined) first.set(route.page, { key, path: route.path })
    else if (seen.key !== key) {
      problems.push({ code: 'page-conflict', severity: 'error', message: `route ${route.path}: page "${route.page}" is also at ${seen.path} with other layouts or permissions; a page file has one set of each` })
    }
  }
  return { routes: list, problems }
}

// The layout and the components a page is compiled with. `pageImports`
// are the page's own import lines (from extractImports), `loaded` is what
// loadComponents() found under app/pages/components.
//
// Precedence, lowest to highest:
//   1. things components import (packages / relative files)
//   2. components discovered under app/pages/components/
//      (a project can always override a package component by adding
//      its own file)
//   3. what the page or its layout imports explicitly
//
// `layoutFiles`: the layouts a route table gives the page (relative to
// pagesDir, outermost first; [] for none). Absent or null: the folders.
export async function assemblePage({ baseDir, pagesDir, filePath, pageImports, loaded, extractImports, resolveImportedComponents, layoutFiles = null }) {
  const pageLabel = path.relative(baseDir, filePath)

  let layouts
  try {
    layouts = layoutFiles
      ? await Promise.all(
          layoutFiles.map(async (name) => {
            const file = path.join(pagesDir, ...name.split('/'))
            const { imports, source } = extractImports(await fs.readFile(file, 'utf-8'))
            return { source, imports, file }
          }),
        )
      : await findLayoutsForFile(pagesDir, filePath, extractImports)
  } catch (err) {
    throw labelError(err, `the layout for ${pageLabel}`)
  }

  // Imports are resolved PER FILE: a relative path like "./a/Card"
  // only means something relative to the file that wrote it.
  const explicit = {}
  const explicitFrom = {}
  try {
    mergeComponents(
      explicit,
      explicitFrom,
      await resolveImportedComponents(pageImports, { baseDir, fromFile: filePath }),
      pageLabel,
    )
  } catch (err) {
    throw labelError(err, pageLabel)
  }
  for (const layout of layouts) {
    const layoutLabel = path.relative(baseDir, layout.file)
    try {
      mergeComponents(
        explicit,
        explicitFrom,
        await resolveImportedComponents(layout.imports, { baseDir, fromFile: layout.file }),
        layoutLabel,
      )
    } catch (err) {
      throw labelError(err, layoutLabel)
    }
  }

  return {
    // One layout as its source, as before; nested ones outermost first,
    // each with its file (relative to the app, for messages).
    layout:
      layouts.length === 0
        ? null
        : layouts.length === 1
          ? layouts[0].source
          : layouts.map((l) => ({ source: l.source, file: path.relative(baseDir, l.file).split(path.sep).join('/') })),
    components: { ...loaded.imported, ...loaded.components, ...explicit },
  }
}
