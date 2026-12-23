import fs from 'node:fs/promises'
import { budgetBytes, budgetReport, nativePageSizes } from '../frontend/budget.js'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { detectLanguage, loadEnv, loadConfig, exists as pathExists, resolveViewsDir } from '@tylix/shared'
import {
  NATIVE_DRIVER,
  buildFrontend,
  loadFrontendAdapter,
  resolveFrontendDriver,
} from '../frontend/frontendHost.js'
import { runCheck } from './check.js'
import { BUNDLE_DIR, PageBundleError, buildPageBundle, pageRenderSettings } from '../server/pageBundle.js'
import { createPwa } from '../server/pwa.js'
import { normalizeRouteRules } from '@tylix/router/rules'
import { sitemapSettings, writeSeoFiles } from '../server/sitemap.js'
import { preparePlugins } from '../server/plugins.js'
import { backendDriver } from '../server/backends/index.js'
import { buildBackend, describeBackend, describedRoutes } from '../server/backends/compiled.js'
import { ROUTE_FORM, ROUTE_RULES_FILE, routesApp, writeRouteClient } from './routesTypes.js'

const execFileAsync = promisify(execFile)

const DEV_AUTH_SECRET = 'tylix-dev-secret-change-me'


// Returns true if the config check passed.
async function checkConfig(baseDir, language, isProduction) {
  const ext = language === 'typescript' ? 'ts' : 'js'
  console.log('\nChecking configuration...')

  let config
  try {
    config = await loadConfig(baseDir, language)
  } catch (err) {
    console.log(`✘ Could not load tylix.config.${ext}: ${err.message}`)
    return false
  }

  const secret = config?.auth?.secret
  if (!secret || secret === DEV_AUTH_SECRET) {
    const message = !secret
      ? 'auth.secret is empty -- set AUTH_SECRET in the environment.'
      : 'auth.secret is the public default dev secret -- set AUTH_SECRET.'
    if (isProduction) {
      console.log(`✘ ${message}`)
      return false
    }
    console.log(`⚠ ${message} (this fails the build when NODE_ENV=production)`)
    return true
  }

  console.log('✔ Configuration loaded.')
  return true
}

// Returns true if every .tyx file under app/ parsed (and typechecked).
async function checkTyxFiles(baseDir, typecheck) {
  const { formatDiagnostic } = await import('@tylix/compiler')
  const result = await runCheck({ baseDir, typecheck, lint: false })
  const what = typecheck ? 'Typechecking' : 'Checking'
  console.log(`\n${what} ${result.checked} .tyx file(s)...`)

  const failed = result.files.filter((f) => f.diagnostics.length > 0)
  for (const f of failed) {
    const rel = path.relative(baseDir, f.file)
    console.log(`\n✘ ${rel}`)
    for (const d of f.diagnostics) {
      console.log(
        formatDiagnostic(f.source, d, rel)
          .split('\n')
          .map((l) => `  ${l}`)
          .join('\n'),
      )
    }
  }

  if (failed.length === 0) {
    console.log(typecheck ? '✔ No type errors found.' : '✔ No syntax errors found.')
    return true
  }
  console.log(`\n${failed.length} of ${result.checked} .tyx file(s) failed.`)
  return false
}

// Pages with `form … from` compile their fields from the routes' rules,
// so app/types/api.rules.json is brought up to date before they are
// checked and bundled: from the Node app, or from a compiled backend's
// release build (the build below then only re-embeds the pages).
async function refreshRouteRules(baseDir, config) {
  if (!(await anyTyx(path.join(baseDir, 'app'), (source) => ROUTE_FORM.test(source)))) return true
  console.log("\nReading the API's rules for forms (form … from)...")
  let app
  try {
    app = await routesApp(baseDir, config, { release: true })
    const { changed } = await writeRouteClient(baseDir, app, { rulesOnly: config.typedRoutes === false })
    console.log(changed.includes(ROUTE_RULES_FILE) ? `✔ ${ROUTE_RULES_FILE} updated.` : `✔ ${ROUTE_RULES_FILE} is up to date.`)
    return true
  } catch (err) {
    console.log(`✘ ${err.message}`)
    return false
  } finally {
    await app?.close?.()
  }
}

async function anyTyx(dir, test) {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return false
  }
  for (const entry of entries) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && (await anyTyx(file, test))) return true
    } else if (entry.name.endsWith('.tyx') && test(await fs.readFile(file, 'utf8'))) return true
  }
  return false
}

// Returns true if CSS built (or there was nothing to build).
async function buildCss(baseDir) {
  const binPath = path.join(baseDir, 'node_modules', '.bin', 'tailwindcss')
  const inputPath = path.join(baseDir, 'app', 'tailwind-input.css')
  const outputPath = path.join(baseDir, 'public', 'tailwind.css')

  if (!(await pathExists(binPath)) || !(await pathExists(inputPath))) {
    return true
  }

  console.log('\nBuilding production CSS...')
  try {
    await execFileAsync(binPath, [
      '-i',
      inputPath,
      '-o',
      outputPath,
      '--minify',
    ])
    console.log('✔ Tailwind CSS built and minified.')
    return true
  } catch (err) {
    console.log(`✘ Tailwind build failed: ${err.message}`)
    return false
  }
}

// Compiles every page into .tylix/pages, the bundle `tylix start` (and
// the Rust backend) serves. Runs after the CSS build, because pages link
// the stylesheets by the hash of their contents. Returns true on success.
async function bundlePages(baseDir, config) {
  console.log('\nCompiling pages...')
  try {
    // The same config the server will see: plugins can change it.
    const plugins = await preparePlugins(baseDir, config)
    await plugins.close()
    const pwa = await createPwa(baseDir, config, { production: true })
    const budget = budgetBytes(config)
    const settings = await pageRenderSettings(baseDir, config, { extraHead: pwa?.head ?? '' })
    const { manifest } = await buildPageBundle(baseDir, { settings, pwa })
    const count = Object.keys(manifest.files).length
    console.log(`✔ ${count} page file(s) compiled to ${BUNDLE_DIR}.`)
    const prerendered = manifest.pages.filter((page) => page.prerendered).length
    if (prerendered) console.log(`✔ ${prerendered} of ${manifest.pages.length} page route(s) prerendered: they are the same for every visitor.`)
    for (const line of budgetReport(await nativePageSizes(path.join(baseDir, BUNDLE_DIR), manifest), budget)) console.log(line)
    return true
  } catch (err) {
    if (!(err instanceof PageBundleError)) {
      console.log(`✘ Compiling pages failed: ${err.message}`)
      return false
    }
    for (const { file, error } of err.failures) {
      console.log(`✘ ${path.relative(baseDir, file)}: ${error.message}`)
    }
    console.log(`${err.failures.length} page(s) failed to compile; ${BUNDLE_DIR} was left as it was.`)
    return false
  }
}

// A compiled backend (Rust, Go, Java): the release build of server/, which
// embeds .tylix/pages and public/ in the binary (so it runs after
// bundlePages). Also refreshes the typed client from the binary's routes.
async function buildCompiledBackend(baseDir, config, driver) {
  console.log(`\nBuilding the ${driver.label} backend (${driver.releaseBuildCommand})...`)
  try {
    const result = await buildBackend(driver, baseDir, { release: true })
    if (!result.ok) {
      console.log(`✘ The ${driver.label} backend failed to compile:\n\n${driver.compileErrors(result.output)}`)
      return false
    }
    for (const line of result.output.split('\n')) {
      const embedded = /warning: .*?(Embedded .*)$/.exec(line)?.[1]
      if (embedded) console.log(`  ${embedded}`)
    }
    const bin = await driver.binary(baseDir, { release: true })
    console.log(`✔ ${path.relative(baseDir, bin)} built (pages and public/ inside).`)
    if (config.typedRoutes !== false) {
      const description = await describeBackend(driver, baseDir, { release: true })
      // A hosted frontend gets the client next to its source
      // (app/views/api.generated.ts), as with the Node backend.
      const app = { routes: describedRoutes(driver, description), apiDefinitions: description.definitions, features: [], frontend: { driver: resolveFrontendDriver(config) } }
      const { changed } = await writeRouteClient(baseDir, app)
      if (changed.length) console.log(`✔ Typed API client updated: ${changed.join(', ')}`)
    }
    return true
  } catch (err) {
    console.log(`✘ ${err.message}`)
    return false
  }
}

// router.rules: a rule with a mistake fails the build (the dev server
// leaves it out with a warning). The compiled backends get the valid ones
// in .tylix/config.json (backendConfig.js).
export function checkRouteRules(config) {
  const { problems } = normalizeRouteRules(config?.router?.rules)
  for (const p of problems) console.log(`✘ ${p.message}`)
  return problems.length === 0
}

// sitemap in tylix.config: sitemap.xml and robots.txt in .tylix/public,
// which every backend serves after public/ (a release binary embeds them).
// A sitemap with no address fails the build; a bad export.paths entry too.
async function buildSitemap(baseDir, config) {
  if (!sitemapSettings(config)) {
    await writeSeoFiles(baseDir, {}, [])
    return true
  }
  try {
    const { collectRoutes } = await import('./routes.js')
    const { pages } = await collectRoutes(baseDir, { api: false, config })
    const { written, problems, count } = await writeSeoFiles(baseDir, config, pages)
    for (const p of problems) console.log(`✘ ${p}`)
    if (problems.length) return false
    if (written.length) console.log(`✔ Sitemap: ${count} URL(s); ${written.join(', ')} written to .tylix/public.`)
    return true
  } catch (err) {
    console.log(`✘ Sitemap: ${err.message}`)
    return false
  }
}

// Typechecks a hosted frontend against app/views/tsconfig.json with the
// checker its adapter names (tsc for React, svelte-check for Svelte), run
// from the project's own node_modules. Skipped when the tsconfig or the
// checker is missing, e.g. in a JavaScript project.
async function typecheckFrontend(baseDir, driver) {
  const { adapter } = await loadFrontendAdapter(baseDir, driver)
  const checker = adapter.typecheck ?? {
    bin: 'tsc',
    args: (tsconfig) => ['--noEmit', '-p', tsconfig],
  }
  const binPath = path.join(baseDir, 'node_modules', '.bin', checker.bin)
  const tsconfig = path.join(resolveViewsDir(baseDir), 'tsconfig.json')
  if (!(await pathExists(binPath)) || !(await pathExists(tsconfig))) return true

  console.log(`\nTypechecking the frontend (${checker.bin})...`)
  try {
    await execFileAsync(binPath, checker.args(tsconfig), { cwd: baseDir })
    console.log('✔ No type errors found.')
    return true
  } catch (err) {
    console.log(`${err.stdout ?? ''}${err.stderr ?? ''}`.trim() || err.message)
    console.log('✘ The frontend has type errors.')
    return false
  }
}

// Bundles a hosted frontend into dist/client with Vite, and writes
// .tylix/frontend (the manifest every backend serves the document from).
async function bundleFrontend(baseDir, driver, config) {
  console.log('\nBuilding the frontend...')
  try {
    // The same config the server will see: plugins can change it.
    const plugins = await preparePlugins(baseDir, config)
    await plugins.close()
    const pwa = await createPwa(baseDir, config, { production: true })
    const budget = budgetBytes(config)
    const { outDir, label, pageSizes } = await buildFrontend(baseDir, { driver, config, extraHead: pwa?.head ?? '' })
    console.log(`✔ ${label} app built to ${path.relative(baseDir, outDir)}.`)
    for (const line of budgetReport(pageSizes, budget)) console.log(line)
    return true
  } catch (err) {
    console.log(`✘ Frontend build failed: ${err.message}`)
    return false
  }
}

// `tylix build` gets an app ready for production. It checks the config,
// typechecks every page, builds minified CSS, and compiles every native
// page into .tylix/pages (each page's HTML with a slot for its props,
// which `tylix start` and the Rust backend fill per request). Hosted
// frontends are bundled by Vite into dist/client instead. Exits non-zero
// on any failure so CI and deploy tooling can stop a bad release.
export async function build() {
  const baseDir = process.cwd()
  const isProduction = process.env.NODE_ENV === 'production'

  await loadEnv(baseDir)
  const language = await detectLanguage(baseDir)

  console.log('Tylix Build')
  console.log('─'.repeat(28))

  const results = []
  results.push(await checkConfig(baseDir, language, isProduction))

  let driver = NATIVE_DRIVER
  let config = null
  try {
    config = await loadConfig(baseDir, language)
    driver = resolveFrontendDriver(config)
  } catch (err) {
    // A config that doesn't load already failed checkConfig above.
    if (config) {
      console.log(`✘ ${err.message}`)
      results.push(false)
    }
  }

  if (config && !results.includes(false)) results.push(checkRouteRules(config))

  if (driver === NATIVE_DRIVER) {
    if (config && !results.includes(false)) results.push(await refreshRouteRules(baseDir, config))
    // Every .tyx file is parsed (so a syntax error fails the build in
    // JavaScript projects too); TypeScript projects are typechecked.
    results.push(await checkTyxFiles(baseDir, language === 'typescript'))
    results.push(await buildCss(baseDir))
    if (!results.includes(false) && config) {
      results.push(await bundlePages(baseDir, config))
    }
    if (!results.includes(false) && config) results.push(await buildSitemap(baseDir, config))
    const backend = backendDriver(config?.backend)
    if (!results.includes(false) && backend) {
      results.push(await buildCompiledBackend(baseDir, config, backend))
    }
  } else {
    if (language === 'typescript') {
      results.push(await typecheckFrontend(baseDir, driver))
    }
    // Tailwind runs inside the Vite build for hosted frontends.
    if (!results.includes(false)) {
      results.push(await bundleFrontend(baseDir, driver, config))
    }
    if (!results.includes(false) && config) results.push(await buildSitemap(baseDir, config))
    // A compiled backend serves the frontend itself (rfcs/0003): its
    // release build packs dist/client and .tylix/frontend.
    const backend = backendDriver(config?.backend)
    if (!results.includes(false) && backend) {
      // With SSR the binary renders pages through @tylix/cli's render
      // worker (contract/frontend/render.md): Node and dist/server must be
      // on the server next to it.
      results.push(await buildCompiledBackend(baseDir, config, backend))
    }
  }

  console.log()
  if (results.includes(false)) {
    console.log('Build failed — fix the errors above before deploying.')
    process.exitCode = 1
  } else {
    console.log('Build passed. Ready to deploy.')
  }
}