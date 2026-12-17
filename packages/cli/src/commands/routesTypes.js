import fs from 'node:fs/promises'
import path from 'node:path'
import { detectLanguage, exists, resolveViewsDir } from '@tylix/shared'
import { generateRouteClient } from '../routes/routeTypes.js'
import { writeNativeRouterTypes } from '../routes/nativeRouterTypes.js'
import { withRouteRules } from '../server/routeRules.js'

// Where the typed client goes. A hosted frontend gets the client next to
// its source (app/views/api.generated.ts); a native .tyx app gets the
// types in app/types/api.d.ts.
export async function routeClientTargets(baseDir, { hosted, language }) {
  if (hosted) {
    const dir = resolveViewsDir(baseDir)
    return language === 'typescript'
      ? [{ file: path.join(dir, 'api.generated.ts'), kind: 'ts' }]
      : [
          { file: path.join(dir, 'api.generated.js'), kind: 'js' },
          { file: path.join(dir, 'api.generated.d.ts'), kind: 'dts' },
        ]
  }
  return [{ file: path.join(baseDir, 'app', 'types', 'api.d.ts'), kind: 'dts' }]
}

// The body rules of the routes that have them (validated() in Node,
// Valid<T> in Rust, a JSON body in Go), by "METHOD /pattern": what a .tyx
// form built from a route reads (`form signup from POST /api/signup`).
export const ROUTE_RULES_FILE = path.join('app', 'types', 'api.rules.json')

export function routeRulesJson(routes) {
  const byRoute = {}
  for (const route of routes ?? []) {
    if (!route.validation || !route.pattern?.startsWith('/')) continue
    const key = `${route.method} ${route.pattern}`
    if (!(key in byRoute)) byRoute[key] = route.validation
  }
  return JSON.stringify({ version: 1, routes: byRoute }, null, 2) + '\n'
}

// Writes the client for an app built by createApp. Only files whose
// content changed are written, so watchers don't fire for nothing.
// Returns the files that are (check: would be) out of date.
// rulesOnly: just app/types/api.rules.json (a build with typedRoutes off
// still needs it for `form … from`).
export async function writeRouteClient(baseDir, app, { check = false, rulesOnly = false } = {}) {
  const language = await detectLanguage(baseDir)
  const hosted = app.frontend?.driver !== undefined && app.frontend.driver !== 'tylix'
  const generated = rulesOnly ? null : generateRouteClient({ routes: app.routes, features: app.features, definitions: app.apiDefinitions ?? [] })
  const changed = []
  for (const target of rulesOnly ? [] : await routeClientTargets(baseDir, { hosted, language })) {
    const content = generated[target.kind]
    const current = (await exists(target.file)) ? await fs.readFile(target.file, 'utf8') : null
    if (current === content) continue
    changed.push(path.relative(baseDir, target.file))
    if (check) continue
    await fs.mkdir(path.dirname(target.file), { recursive: true })
    await fs.writeFile(target.file, content)
  }
  // Native .tyx pages: their route IDs, params and search for href() and
  // navigateTo() (app/types/router.d.ts).
  if (!hosted && !rulesOnly) {
    const pages = await writeNativeRouterTypes(baseDir, { language: withRouteRules(app.config?.compiler, baseDir), check })
    changed.push(...pages.changed)
  }
  // Native .tyx pages: the route rules for forms.
  if (!hosted) {
    const file = path.join(baseDir, ROUTE_RULES_FILE)
    const content = routeRulesJson(app.routes)
    const current = (await exists(file)) ? await fs.readFile(file, 'utf8') : null
    if (current !== content) {
      changed.push(ROUTE_RULES_FILE)
      if (!check) {
        await fs.mkdir(path.dirname(file), { recursive: true })
        await fs.writeFile(file, content)
      }
    }
  }
  return { changed, routes: generated?.routes ?? app.routes }
}

// A compiled backend's routes, from a fresh build of server/.
async function compiledApp(baseDir, driver, config, { release = false } = {}) {
  const { resolveFrontendDriver } = await import('../frontend/frontendHost.js')
  const { buildBackend, describeBackend, describedRoutes } = await import('../server/backends/compiled.js')
  const built = await buildBackend(driver, baseDir, { release })
  if (!built.ok) throw new Error(`The ${driver.label} backend failed to compile:\n${driver.compileErrors(built.output)}`)
  const description = await describeBackend(driver, baseDir, { release })
  return { routes: describedRoutes(driver, description), apiDefinitions: description.definitions, features: [], frontend: { driver: resolveFrontendDriver(config) }, close: async () => {} }
}

// The app's API routes, as registered: the Node app without its
// frontend, or a compiled backend's description (release: from the
// release build, which `tylix build` makes anyway). Close it after.
export async function routesApp(baseDir, config, { release = false } = {}) {
  const { backendDriver } = await import('../server/backends/index.js')
  const driver = backendDriver(config.backend)
  if (driver) return compiledApp(baseDir, driver, config, { release })
  const { createApp } = await import('../server/createApp.js')
  return createApp(baseDir, { frontend: false })
}

// A page uses `form signup from POST /api/signup` (its fields come from
// app/types/api.rules.json).
export const ROUTE_FORM = /^[ \t]*form[ \t]+[A-Za-z_$][\w$]*[ \t]+from\b/m

// tylix routes:types [--check]
export async function routesTypes({ check = false } = {}) {
  const baseDir = process.cwd()
  const { loadEnv, loadConfig } = await import('@tylix/shared')
  await loadEnv(baseDir)
  const config = await loadConfig(baseDir, await detectLanguage(baseDir))
  // A hosted frontend on the Tylix router: its pages as types
  // (app/views/router.generated.ts). Needs no running app.
  const { usesTylixRouter } = await import('../frontend/hostedPages.js')
  if (usesTylixRouter(config)) {
    const { writeRouterTypes } = await import('../frontend/routerTypes.js')
    const pages = await writeRouterTypes(baseDir, config, { check })
    for (const p of pages.problems) console.error(`✘ app/views/pages/${p.file}: ${p.message}`)
    if (pages.problems.length) process.exitCode = 1
    if (check && pages.changed.length) {
      console.error(`✘ The page types are out of date: ${pages.changed.join(', ')}. Run "tylix routes:types".`)
      process.exitCode = 1
    } else if (check) console.log('✔ The page types are up to date.')
    else console.log(pages.changed.length ? `✔ Page types: ${pages.changed.join(', ')}` : '✔ Page types are up to date.')
  }
  // The real app, without its frontend: every API route, as registered.
  const app = await routesApp(baseDir, config)
  try {
    const { changed, routes } = await writeRouteClient(baseDir, app, { check })
    if (check) {
      if (changed.length) {
        console.error(`✘ The route types are out of date: ${changed.join(', ')}. Run "tylix routes:types".`)
        process.exitCode = 1
      } else console.log('✔ The route types are up to date.')
      return
    }
    console.log(changed.length ? `✔ Route types (${routes.length} API routes): ${changed.join(', ')}` : `✔ Route types are up to date (${routes.length} API routes).`)
  } finally {
    await app.close()
  }
}
