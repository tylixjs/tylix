import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadConfig, loadEnv, detectLanguage, parseEnv, exists as pathExists, resolveViewsDir } from '@tylix/shared'
import { discoverFeatures } from '@tylix/core'
import { bootstrapDatabase } from '../bootstrap.js'
import { FRONTEND_PACKAGES, NATIVE_DRIVER, SSR_OUTLET, loadFrontendAdapter } from '../frontend/frontendHost.js'
import { resolveFromProject } from '../frontend/importFromProject.js'
import { findRouteFile, ROUTES_MARKER } from '../frontend/generateFiles.js'
import { HISTORY_FILE } from '../tinker/history.js'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))

const DEV_AUTH_SECRET = 'tylix-dev-secret-change-me'
const LABEL_WIDTH = 30
const MIN_NODE_MAJOR = 22

// Folders the make:* commands write into. Missing ones aren't errors: the
// commands create them. They're reported so an unusual layout is visible.
const APP_FOLDERS = ['controllers', 'models', 'routes', 'services', 'middleware', 'validators', 'jobs', 'observers', 'traits', 'mail', 'seeders']

// Channels on the database store: PostgreSQL tells each process about new
// messages, other databases are asked by every process four times a second.
// A warning's text, or null when there is nothing to say.
export function pollingChannels(config, channels, cpus = os.availableParallelism()) {
  const workers = config.server.workers === 'auto' ? cpus : Number(config.server.workers)
  if (channels === 0 || workers <= 4 || config.store.driver !== 'database' || config.database.driver === 'postgres') return null
  return `${workers} workers each poll the database for channel messages 4 times a second: STORE_DRIVER=redis sends them instead`
}

// The app/server/channels settings as [key, "value  (from …)"] rows.
function settingRows(config) {
  const rows = []
  const walk = (prefix, object) => {
    for (const [name, value] of Object.entries(object)) {
      const key = `${prefix}.${name}`
      if (value && typeof value === 'object' && !Array.isArray(value)) walk(key, value)
      else if (config.sources[key]) rows.push([key, describeSetting(value, config.sources[key])])
    }
  }
  for (const section of ['app', 'server', 'store', 'channels', 'observability']) walk(section, config[section])
  return rows
}

function describeSetting(value, { from, env }) {
  let shown = Array.isArray(value) ? value.join(', ') || '(none)' : value === undefined ? '(unset)' : String(value)
  if (shown.length > 40) shown = `${shown.slice(0, 37)}...`
  const origin = from === 'default' ? 'default' : from === 'tylix.config' ? 'tylix.config' : `${env} in ${from}`
  return `${shown}  (${origin})`
}

// A check returns a detail string (pass), warn('...') (shown, not a
// failure), or throws (failure).
class Warning {
  constructor(message) {
    this.message = message
  }
}
export const warn = (message) => new Warning(message)


async function walk(dir, keep) {
  if (!(await pathExists(dir))) return []
  const files = []
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...(await walk(full, keep)))
    else if (keep(entry.name, full)) files.push(full)
  }
  return files
}

export function createReporter() {
  const counts = { ok: 0, warn: 0, fail: 0 }
  async function check(label, fn) {
    // Always at least two spaces between a long label and its detail.
    const name = label.length >= LABEL_WIDTH - 1 ? `${label}  ` : label.padEnd(LABEL_WIDTH)
    try {
      const result = await fn()
      if (result instanceof Warning) {
        counts.warn++
        console.log(`⚠ ${name}${result.message}`)
      } else {
        counts.ok++
        console.log(`✔ ${name}${result ?? ''}`)
      }
      return result
    } catch (err) {
      counts.fail++
      console.log(`✘ ${name}${err.message}`)
      return null
    }
  }
  return { check, counts }
}

// The render worker a binary starts, as it finds it: TYLIX_SSR_WORKER
// (which `tylix start` sets to this CLI's), else @tylix/cli's under
// node_modules from the app folder up.
async function findRenderWorker(baseDir) {
  if (process.env.TYLIX_SSR_WORKER) return process.env.TYLIX_SSR_WORKER
  for (let dir = path.resolve(baseDir); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', '@tylix', 'cli', 'src', 'frontend', 'renderWorker.js')
    if (await pathExists(candidate)) return candidate
    if (path.dirname(dir) === dir) break
  }
  const { SSR_WORKER } = await import('../server/backends/compiled.js')
  return SSR_WORKER
}

// The page render worker a binary starts for .tyx pages
// (contract/pages/render.md): TYLIX_PAGE_SSR_WORKER, else @tylix/cli's
// under node_modules from the app folder up.
async function findPageRenderWorker(baseDir) {
  if (process.env.TYLIX_PAGE_SSR_WORKER) return process.env.TYLIX_PAGE_SSR_WORKER
  for (let dir = path.resolve(baseDir); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', '@tylix', 'cli', 'src', 'server', 'pageRenderWorker.js')
    if (await pathExists(candidate)) return candidate
    if (path.dirname(dir) === dir) break
  }
  const { PAGE_SSR_WORKER } = await import('../server/backends/compiled.js')
  return PAGE_SSR_WORKER
}

// Server rendering of .tyx pages (ssr: true) on a Rust or Go backend: Node
// for the workers, a bundle built with ssr, and a worker that starts and
// runs the compiler the bundle was built with. Without them pages still
// work, rendered in the browser.
export async function checkCompiledPageSsr({ check, baseDir, compiled, production = false, rel = (p) => p }) {
  const { probeRenderWorker } = await import('../frontend/probeWorker.js')
  const node = process.env.TYLIX_NODE || 'node'
  const fail = (message) => {
    if (production) throw new Error(message)
    return warn(message)
  }
  await check('SSR Node', async () => {
    let version
    try {
      ;({ stdout: version } = await execFileAsync(node, ['--version']))
    } catch {
      throw new Error(`${node} can't be started: the ${compiled.label} binary renders pages with Node, so they are rendered in the browser instead. Install Node ${MIN_NODE_MAJOR} or newer on this server, or set TYLIX_NODE`)
    }
    version = version.trim().replace(/^v/, '')
    if (Number(version.split('.')[0]) < MIN_NODE_MAJOR) throw new Error(`${node} is ${version}: render workers need Node ${MIN_NODE_MAJOR} or newer`)
    return `${version}${process.env.TYLIX_NODE ? ' (TYLIX_NODE)' : ''}`
  })
  let compiler = null
  const manifestOk = await check('SSR page bundle', async () => {
    const text = await fs.readFile(path.join(baseDir, '.tylix', 'pages', 'manifest.json'), 'utf-8').catch(() => null)
    if (text === null) return fail('.tylix/pages/manifest.json is missing: run "tylix build"')
    const manifest = JSON.parse(text)
    if (manifest.ssr !== true) throw new Error('the page bundle was built without ssr but ssr is on: run "tylix build" again')
    compiler = manifest.builtWith?.compiler ?? null
    return `built with @tylix/compiler ${compiler}`
  })
  if (manifestOk === null) return
  await check('page render worker', async () => {
    const script = await findPageRenderWorker(baseDir)
    if (!(await pathExists(script))) throw new Error(`${script} is missing: run "npm install"`)
    const hello = await probeRenderWorker({ node, script, cwd: baseDir })
    if (!hello.ready) throw new Error(`it can't start: ${String(hello.error ?? 'no reason given').split('\n')[0]}`)
    if (hello.version !== 1) throw new Error(`it speaks protocol ${hello.version}, the binary 1: update @tylix/cli and the backend together`)
    if (compiler && hello.build !== compiler) {
      throw new Error(`it runs @tylix/compiler ${hello.build}, the pages were built with ${compiler}: install the same version or run "tylix build" again`)
    }
    return `starts with @tylix/compiler ${hello.build} (${rel(script)})`
  })
}

// Server rendering on a Rust or Go backend: Node for the workers, the
// manifest matching dist/server, a worker that starts, and the release
// binary pinned to the same build.
export async function checkCompiledSsr({ check, baseDir, compiled, production = false, rel = (p) => p }) {
  const { serverBuildHash } = await import('../frontend/serverRender.js')
  const { readFrontendManifest } = await import('../frontend/manifest.js')
  const { probeRenderWorker } = await import('../frontend/probeWorker.js')
  const { describeBackend } = await import('../server/backends/compiled.js')
  const serverDir = path.join(baseDir, 'dist', 'server')
  const entry = path.join(serverDir, 'entry-server.js')
  if (!(await pathExists(entry))) return
  const node = process.env.TYLIX_NODE || 'node'
  const fail = (message) => {
    if (production) throw new Error(message)
    return warn(message)
  }

  await check('SSR Node', async () => {
    let version
    try {
      ;({ stdout: version } = await execFileAsync(node, ['--version']))
    } catch {
      throw new Error(`${node} can't be started: the ${compiled.label} binary renders pages with Node, so they are sent client-rendered. Install Node ${MIN_NODE_MAJOR} or newer on this server, or set TYLIX_NODE`)
    }
    version = version.trim().replace(/^v/, '')
    if (Number(version.split('.')[0]) < MIN_NODE_MAJOR) throw new Error(`${node} is ${version}: render workers need Node ${MIN_NODE_MAJOR} or newer`)
    return `${version}${process.env.TYLIX_NODE ? ' (TYLIX_NODE)' : ''}`
  })

  let expected = null
  const built = serverBuildHash(serverDir)
  const manifestOk = await check('SSR manifest', async () => {
    const found = await readFrontendManifest(baseDir)
    if (!found) return fail('.tylix/frontend/manifest.json is missing: run "tylix build"')
    if (!found.manifest.ssr) throw new Error('the manifest was written without SSR but frontend.ssr is on: run "tylix build" again')
    expected = found.manifest.serverBuild ?? null
    if (expected !== built) throw new Error('dist/server changed since "tylix build" wrote the manifest: run "tylix build" again, then deploy dist/ and the binary together')
    return `matches dist/server (${built.slice(0, 12)})`
  })

  await check('render worker', async () => {
    const script = await findRenderWorker(baseDir)
    if (!(await pathExists(script))) throw new Error(`${script} is missing: run "npm install"`)
    const hello = await probeRenderWorker({ node, script, entry, cwd: baseDir })
    if (!hello.ready) throw new Error(`it can't load dist/server/entry-server.js: ${String(hello.error ?? 'no reason given').split('\n')[0]}`)
    if (hello.version !== 1) throw new Error(`it speaks protocol ${hello.version}, the binary 1: update @tylix/cli and the backend together`)
    if (hello.build !== built) throw new Error('it reports another build than dist/server')
    return `starts and loads dist/server (${rel(script)})`
  })

  if (manifestOk === null || expected === null) return
  await check('binary SSR build', async () => {
    const release = await compiled.binary(baseDir, { release: true })
    if (!(await pathExists(release))) return fail('no release binary yet: "tylix build" makes it')
    const description = await describeBackend(compiled, baseDir, { release: true })
    if (!description.serverBuild) throw new Error('the release binary has no server-rendered frontend in it: run "tylix build" again')
    if (description.serverBuild !== expected) {
      throw new Error('the release binary was built from another dist/server, so it refuses the workers and pages go out client-rendered: run "tylix build" again, then deploy dist/ and the binary together')
    }
    return `the release binary is pinned to dist/server (${expected.slice(0, 12)})`
  })
}

// Whether .gitignore leaves out Tinker's history; null without a .gitignore.
export async function historyIgnored(baseDir) {
  const text = await fs.readFile(path.join(baseDir, '.gitignore'), 'utf-8').catch(() => null)
  if (text === null) return null
  return text.split(/\r?\n/).some((line) => /^\/?(\*\*\/)?\.tylix(_tinker_history|_\*|\*)$/.test(line.trim()))
}

// Which migration files haven't run. Also a check of Tinker's diagnostics().
export async function checkMigrations(adapter, files) {
  const ran = await adapter.all('SELECT * FROM migrations').catch(() => null)
  if (ran === null) return warn('no migrations table yet: run "tylix migrate"')
  const done = new Set(ran.map((r) => r.filename))
  const pending = files.filter((f) => !done.has(f))
  if (pending.length === 0) return `none (${files.length} applied)`
  const shown = pending.slice(0, 3).join(', ') + (pending.length > 3 ? ', …' : '')
  return warn(`${pending.length} pending (${shown}): run "tylix migrate"`)
}

export async function doctor() {
  const baseDir = process.cwd()
  const startedAt = performance.now()
  const { check, counts } = createReporter()
  const language = await detectLanguage(baseDir)
  const ts = language === 'typescript'
  const ext = ts ? 'ts' : 'js'
  const rel = (p) => path.relative(baseDir, p)

  console.log('Tylix Doctor')
  console.log('─'.repeat(40))

  // ---- Environment ----
  console.log('Environment')
  await check('Node.js', async () => {
    const major = Number(process.versions.node.split('.')[0])
    if (major < MIN_NODE_MAJOR) throw new Error(`${process.versions.node}: Tylix needs Node ${MIN_NODE_MAJOR} or newer`)
    return process.versions.node
  })
  await check('npm', async () => {
    const { stdout } = await execFileAsync('npm', ['--version'])
    return stdout.trim()
  })
  await check('Tylix', async () => {
    const pkg = JSON.parse(await fs.readFile(path.resolve(__dirname, '..', '..', 'package.json'), 'utf-8'))
    return pkg.version
  })
  // A compiled backend (backend in the config file below; its folder is
  // enough to know its toolchain is needed).
  const { backendDriver, compiledDrivers } = await import('../server/backends/index.js')
  const { describeBackend } = await import('../server/backends/compiled.js')
  for (const driver of compiledDrivers()) {
    if (driver.present(baseDir)) await check(driver.toolchainName, () => driver.toolchainVersion())
  }
  console.log()

  // ---- Project ----
  console.log('Project')
  await loadEnv(baseDir)

  let config = null
  // A bad value (PORT=abc, CSP_MODE=strict) fails here, by name.
  await check(`tylix.config.${ext}`, async () => {
    config = await loadConfig(baseDir, language)
    const { driver, ssr } = config.frontend
    return `${language}, frontend: ${driver}${ssr ? ' with SSR' : ''}`
  })
  const production = config ? config.app.production : process.env.NODE_ENV === 'production'
  await check('.env', async () => {
    if (!(await pathExists(path.join(baseDir, '.env')))) throw new Error('missing: copy .env.example to .env')
    const layered = ['.env.local', `.env.${config?.app.env}`, `.env.${config?.app.env}.local`]
    const extra = []
    for (const file of layered) if (await pathExists(path.join(baseDir, file))) extra.push(file)
    const env = config?.app.env ?? 'development'
    return extra.length ? `${env} (+ ${extra.join(', ')})` : env
  })
  await check('.env.example', async () => {
    const file = path.join(baseDir, '.env.example')
    if (!(await pathExists(file))) return warn('missing: commit one so others know which variables to set')
    const keys = parseEnv(await fs.readFile(file, 'utf-8')).map(([key]) => key)
    const missing = keys.filter((key) => process.env[key] === undefined)
    if (missing.length) return warn(`not set anywhere: ${missing.join(', ')}`)
    return `${keys.length} variables, all set`
  })
  await check('.gitignore', async () => {
    const ignored = await historyIgnored(baseDir)
    if (ignored === null) return 'no .gitignore'
    if (!ignored) return warn(`add ${HISTORY_FILE}: it holds the lines typed in "tylix tinker"`)
    return `${HISTORY_FILE} is ignored`
  })
  if (config) {
    await check('auth secret', async () => {
      const secret = config.auth?.secret
      if (!secret || secret === DEV_AUTH_SECRET) {
        const message = 'AUTH_SECRET is unset or the public dev default'
        if (production) throw new Error(`${message}: anyone could forge logins. Set AUTH_SECRET.`)
        return warn(`${message} (fine for development; set it before production)`)
      }
      if (secret.length < 32) return warn(`AUTH_SECRET is only ${secret.length} characters; use 32 or more`)
      return 'set'
    })
    await check('debug output', async () => {
      const debug = config.app.debug
      if (debug && production) throw new Error('APP_DEBUG=true in production exposes SQL and stack traces. Set it to false.')
      return debug ? 'on (development)' : 'off'
    })
  }

  // A compiled backend: routes, jobs, seeders and the schedule are in
  // server/.
  const compiled = backendDriver(config?.backend)
  if (compiled) {
    const present = compiled.present(baseDir)
    const manifest = path.relative(baseDir, compiled.manifest(baseDir))
    await check(`${compiled.dir(baseDir)}/`, async () => {
      if (!present) throw new Error(`backend is "${compiled.name}" but ${manifest} is missing`)
      return `${manifest} (${compiled.label} backend)`
    })
    if (present && compiled.versionProblem) {
      await check(`${compiled.label} library`, async () => {
        const { version } = JSON.parse(await fs.readFile(new URL('../../package.json', import.meta.url), 'utf-8'))
        const problem = await compiled.versionProblem(baseDir, version)
        return problem ? warn(problem) : `matches @tylix/cli ${version}`
      })
    }
    // Doctor doesn't compile: it asks the binary last built, which
    // "tylix dev" (debug) or "tylix build" (release) made.
    if (present) {
      await check(`${compiled.label} build`, async () => {
        const release = await compiled.binary(baseDir, { release: true })
        const debug = await compiled.binary(baseDir)
        const bin = (await pathExists(release)) && (production || !(await pathExists(debug))) ? release : debug
        if (!(await pathExists(bin))) {
          const message = production ? 'no release binary: run "tylix build" before "tylix start"' : 'not built yet: "tylix dev" builds it'
          if (production) throw new Error(message)
          return warn(message)
        }
        const description = await describeBackend(compiled, baseDir, { release: bin === release })
        const routes = description.routes.length
        const parts = [`${routes} route${routes === 1 ? '' : 's'}`]
        for (const [key, one] of [['jobs', 'job'], ['seeders', 'seeder'], ['channels', 'channel']]) {
          const count = description[key]?.length ?? 0
          if (count) parts.push(`${count} ${count === 1 ? one : key}`)
        }
        // CARGO_TARGET_DIR can be outside the app: then the full path.
        const shown = rel(bin).startsWith('..') ? bin : rel(bin)
        return `${shown}: ${parts.join(', ')}`
      })
    }
  } else {
    await check(`routes/web.${ext}`, async () => {
      const file = path.join(baseDir, 'app', 'routes', `web.${ext}`)
      if (!(await pathExists(file))) return warn(`app/routes/web.${ext} is missing (optional)`)
      const mod = await import(pathToFileURL(file).href)
      const exported = ['publicRoutes', 'protectedRoutes', 'routes'].filter((name) => typeof mod[name] === 'function')
      if (exported.length === 0) throw new Error('exports none of publicRoutes(), protectedRoutes() or routes()')
      return exported.map((name) => `${name}()`).join(', ')
    })
    await check(`schedule.${ext}`, async () => {
      const file = path.join(baseDir, 'app', `schedule.${ext}`)
      if (!(await pathExists(file))) return warn(`app/schedule.${ext} is missing (only needed for scheduled tasks)`)
      const mod = await import(pathToFileURL(file).href)
      if (typeof mod.schedule !== 'function') throw new Error('does not export a schedule() function')
      return 'schedule()'
    })
    await check('app folders', async () => {
      const missing = []
      for (const folder of APP_FOLDERS) {
        if (!(await pathExists(path.join(baseDir, 'app', folder)))) missing.push(folder)
      }
      if (missing.length) return warn(`no app/${missing.join(', app/')} yet (make:* commands create them)`)
      return `${APP_FOLDERS.length} present`
    })
  }
  console.log()

  // ---- Settings: each value and where it came from ----
  if (config) {
    console.log('Settings')
    for (const [key, value] of settingRows(config)) {
      await check(key, async () => value)
    }
    const channelFiles = await walk(path.join(baseDir, 'app', 'channels'), (name) => /\.(js|ts)$/.test(name))
    const polling = pollingChannels(config, channelFiles.length)
    if (polling) await check('channel messages', async () => warn(polling))
    console.log()
  }

  // ---- Database ----
  console.log('Database')
  let adapter = null
  await check('connection', async () => {
    adapter = await bootstrapDatabase()
    return config?.database?.driver ?? ''
  })

  const migrationsDir = path.join(baseDir, 'database', 'migrations')
  const migrationFiles = (await pathExists(migrationsDir))
    ? (await fs.readdir(migrationsDir)).filter((f) => f.endsWith(`.${ext}`)).sort()
    : []

  await check('duplicate migrations', async () => {
    const byName = new Map()
    for (const file of migrationFiles) {
      const name = file.replace(/^\d+_/, '')
      byName.set(name, [...(byName.get(name) ?? []), file])
    }
    const dupes = [...byName.values()].filter((files) => files.length > 1)
    if (dupes.length) {
      return warn(`${dupes.map((files) => files.join(' and ')).join('; ')} create the same thing`)
    }
    return 'none'
  })

  if (adapter) {
    await check('pending migrations', () => checkMigrations(adapter, migrationFiles))
  }

  // A compiled backend's models are in its own language (server/); app/models is Node's.
  if (!compiled) await check('models', async () => {
    const files = await walk(path.join(baseDir, 'app', 'models'), (name) => name.endsWith(`.${ext}`))
    const broken = []
    for (const file of files) {
      try {
        await import(pathToFileURL(file).href)
      } catch (err) {
        broken.push(`${rel(file)}: ${err.message.split('\n')[0]}`)
      }
    }
    if (broken.length) throw new Error(`${broken.length} failed to load: ${broken.join('; ')}`)
    return `${files.length} loaded`
  })
  await adapter?.close?.()
  console.log()

  // ---- Frontend ----
  const driver = config?.frontend?.driver ?? NATIVE_DRIVER
  console.log(`Frontend (${driver})`)
  if (driver === NATIVE_DRIVER) {
    await check('compiler', async () => {
      const { renderPageDocument } = await import('@tylix/compiler')
      await renderPageDocument('page Doctor\nstate\n  ok: true\ntemplate\n  <div>{{ ok }}</div>\n', {})
      return 'compiles a sample page'
    })
    await check('pages', async () => {
      const pages = await walk(path.join(baseDir, 'app', 'pages'), (name, full) =>
        name.endsWith('.tyx') && name !== '_layout.tyx' && !full.includes(`${path.sep}components${path.sep}`),
      )
      return `${pages.length} .tyx page(s)`
    })
    // The page route table (contract/router): IDs, and pages that can
    // never be shown. `tylix routes:check` lists every problem.
    await check('page routes', async () => {
      const { pageRouteTable } = await import('../server/pageRoutes.js')
      const { withRouteRules } = await import('../server/routeRules.js')
      const { routes, problems } = await pageRouteTable(baseDir, { language: withRouteRules(config?.compiler, baseDir) })
      const errors = problems.filter((p) => p.severity === 'error')
      const first = (list) => `${list[0].file}:${list[0].line}: ${list[0].message}${list.length > 1 ? ` (and ${list.length - 1} more: run "tylix routes:check")` : ''}`
      if (errors.length) throw new Error(first(errors))
      if (problems.length) return warn(first(problems))
      return `${routes.length} route(s), no conflicts`
    })
  } else {
    const frontendDir = resolveViewsDir(baseDir)
    let adapter = null
    await check(FRONTEND_PACKAGES[driver], async () => {
      ;({ adapter } = await loadFrontendAdapter(baseDir, driver))
      return 'installed'
    })
    if (adapter) {
      await check('frontend packages', async () => {
        const missing = []
        for (const name of adapter.requires ?? []) {
          if (!(await resolveFromProject(baseDir, name).catch(() => null))) missing.push(name)
        }
        if (missing.length) throw new Error(`missing ${missing.join(', ')}: run "npm install ${missing.join(' ')}"`)
        return (adapter.requires ?? []).join(', ')
      })
      if (ts && adapter.typecheck) {
        await check('type checker', async () => {
          const bin = path.join(baseDir, 'node_modules', '.bin', adapter.typecheck.bin)
          if (!(await pathExists(bin))) return warn(`${adapter.typecheck.bin} is not installed, so "tylix build" skips the frontend typecheck`)
          return adapter.typecheck.bin
        })
      }
    }
    let html = null
    await check('index.html', async () => {
      html = await fs.readFile(path.join(frontendDir, 'index.html'), 'utf-8').catch(() => null)
      if (html === null) throw new Error('app/views/index.html is missing')
      return 'present'
    })
    if (config.frontend.ssr) {
      await check('SSR entry', async () => {
        const names = ['entry-server.tsx', 'entry-server.ts', 'entry-server.jsx', 'entry-server.js']
        for (const name of names) if (await pathExists(path.join(frontendDir, name))) return name
        throw new Error('frontend.ssr is on but app/views has no entry-server file')
      })
      if (html !== null) {
        await check('SSR outlet', async () => {
          if (!html.includes(SSR_OUTLET)) throw new Error(`index.html has no ${SSR_OUTLET} where rendered pages go`)
          return SSR_OUTLET
        })
      }
    }
    await check('route markers', async () => {
      const file = path.join(frontendDir, await findRouteFile(driver, ts, (f) => pathExists(path.join(frontendDir, f))))
      const source = await fs.readFile(file, 'utf-8').catch(() => null)
      if (source === null) return warn(`${rel(file)} not found, so make:page can't add routes`)
      if (!source.includes(ROUTES_MARKER)) return warn(`${rel(file)} has no "${ROUTES_MARKER}" marker; make:page will print routes to add by hand`)
      return `make:page adds routes to ${rel(file)}`
    })
    await check('production build', async () => {
      const client = await pathExists(path.join(baseDir, 'dist', 'client', 'index.html'))
      const server = await pathExists(path.join(baseDir, 'dist', 'server', 'entry-server.js'))
      if (!client || (config.frontend.ssr && !server)) {
        const message = 'not built yet: run "tylix build" before "tylix start"'
        if (production) throw new Error(message)
        return warn(message)
      }
      return config.frontend.ssr ? 'dist/client and dist/server' : 'dist/client'
    })
    // A compiled backend renders pages through Node render workers
    // (contract/frontend/render.md). Without them pages still work,
    // client-rendered, so a missing piece is easy to miss in production.
    if (compiled && config.frontend.ssr) await checkCompiledSsr({ check, baseDir, compiled, production, rel })
  }
  // .tyx pages rendered on the server by a compiled backend
  // (contract/pages/render.md).
  if (compiled && config?.ssr === true) {
    console.log()
    console.log('Server rendering')
    await checkCompiledPageSsr({ check, baseDir, compiled, production, rel })
  }
  console.log()

  // ---- Summary ----
  const features = await discoverFeatures(baseDir).catch(() => [])
  const elapsed = Math.round(performance.now() - startedAt)
  console.log(`${features.length} feature(s) · checked in ${elapsed}ms`)
  const parts = [`${counts.ok} ok`]
  if (counts.warn) parts.push(`${counts.warn} warning${counts.warn === 1 ? '' : 's'}`)
  if (counts.fail) parts.push(`${counts.fail} failed`)
  console.log(
    counts.fail === 0
      ? `Healthy: ${parts.join(', ')}.`
      : `Needs attention: ${parts.join(', ')}. Fix the ✘ items above.`,
  )
  process.exitCode = counts.fail === 0 ? 0 : 1
}
