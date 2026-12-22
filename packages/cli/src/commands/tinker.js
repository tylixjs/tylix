import repl from 'node:repl'
import fs from 'node:fs/promises'
import path from 'node:path'
import { inspect } from 'node:util'
import { createInterface } from 'node:readline/promises'
import os from 'node:os'
import { bootstrapDatabase, closeDatabase } from '../bootstrap.js'
import { loadConfig, detectLanguage, exists as pathExists, resolveViewsDir } from '@tylix/shared'
import { cache, dispatch, logger } from '@tylix/core'
import { ConnectionManager, transaction } from '@tylix/orm'
import { migrate } from './migrate.js'
import { createApp } from '../server/createApp.js'
import { createRequester } from '../testing.js'
import { signToken } from '@tylix/auth'
import { routeFile } from '../frontend/generateFiles.js'
import { createConfirm } from '../tinker/confirm.js'
import { resolveSession } from '../tinker/environment.js'
import { createExportRows } from '../tinker/exportRows.js'
import { appHelpers, databaseHelpers, modelHelpers, queueHelpers, relationLines, scheduleHelper } from '../tinker/framework.js'
import { helpText, helpTopics } from '../tinker/help.js'
import { HISTORY_FILE, createHistory } from '../tinker/history.js'
import { maskConfig, maskValue } from '../tinker/mask.js'
import { appModuleUrl, errorPlace, refreshAppModules } from '../tinker/modules.js'
import { readScript, runScript } from '../tinker/script.js'
import { createShow } from '../tinker/show.js'
import { tableModels } from '../tinker/tableModels.js'

// Special files under app/pages. createApp never serves these as routes.
const LAYOUT_FILE = '_layout.tyx'
const NOT_FOUND_FILE = '_not-found.tyx'

// Every file under `dir` ending in `ext`, as paths relative to `dir`
// (posts/[id].tyx, not just [id].tyx).
async function listFiles(dir, ext, root = dir) {
  if (!(await pathExists(dir))) return []
  const entries = await fs.readdir(dir, { withFileTypes: true })
  const results = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...(await listFiles(full, ext, root)))
    } else if (entry.name.endsWith(ext)) {
      results.push(path.relative(root, full))
    }
  }
  return results
}

// Same rules as createApp: layouts, not-found pages and anything inside a
// "components" folder are not routes.
function isRoutablePage(file) {
  const name = path.basename(file)
  if (name === LAYOUT_FILE || name === NOT_FOUND_FILE) return false
  return !file.split(path.sep).slice(0, -1).includes('components')
}

// posts/[id].tyx -> /posts/:id, posts/Index.tyx -> /posts,
// users/[id]/Profile.tyx -> /users/:id/profile
function pageRoute(file) {
  const segments = file.replace(/\.tyx$/, '').split(path.sep)
  const parts = segments
    .map((segment, i) => {
      if (i === segments.length - 1 && segment === 'Index') return null
      const dynamic = /^\[(.+)\]$/.exec(segment)
      if (dynamic) return `:${dynamic[1]}`
      return segment.toLowerCase()
    })
    .filter((part) => part !== null)
  return '/' + parts.join('/')
}

// Import every file in a folder (app/models, app/services) into `target`,
// by its export named like the file (User.ts -> User). `wrap` may replace
// what is put in scope. A file that fails is reported, with the place; the
// others still load and its name keeps what it had (nothing, at first).
async function loadModels(modelsDir, ext, target, { baseDir, wrap = (value) => value, failed = new Set() }) {
  const loaded = []
  if (!(await pathExists(modelsDir))) return loaded

  const files = (await fs.readdir(modelsDir)).filter((f) => f.endsWith(`.${ext}`) && !f.endsWith(`.d.${ext}`))
  for (const file of files) {
    const exportName = file.slice(0, -ext.length - 1)
    const full = path.join(modelsDir, file)
    try {
      const mod = await import(appModuleUrl(full))
      if (mod[exportName]) {
        target[exportName] = wrap(mod[exportName])
        loaded.push(exportName)
      }
      failed.delete(path.relative(baseDir, full))
    } catch (err) {
      const relative = path.relative(baseDir, full)
      failed.add(relative)
      const place = errorPlace(err, full, baseDir)
      const at = place && !err.message.includes(place) ? ` (${place})` : ''
      console.error(`Could not load ${relative}: ${err.message}${at}. ${exportName} is not available; fix the file and run reload().`)
    }
  }
  return loaded
}

function tableOf(model) {
  try {
    return typeof model.getTable === 'function' ? model.getTable() : null
  } catch {
    return null
  }
}

// List the methods available on a model (static + instance), walking the
// prototype chain so inherited ORM methods show up too.
function listMethods(model) {
  if (typeof model !== 'function') {
    console.log('Pass a model class, e.g. methods(Customer)')
    return
  }

  const collect = (obj, stopAt) => {
    const names = new Set()
    let current = obj
    while (current && current !== stopAt) {
      for (const name of Object.getOwnPropertyNames(current)) {
        if (
          ['constructor', 'prototype', 'length', 'name'].includes(name) ||
          name.startsWith('_')
        )
          continue
        const desc = Object.getOwnPropertyDescriptor(current, name)
        if (typeof desc.value === 'function') names.add(name)
      }
      current = Object.getPrototypeOf(current)
    }
    return [...names].sort()
  }

  console.log(`\n${model.name}`)
  console.log('  Static:  ', collect(model, Function.prototype).join(', '))
  console.log(
    '  Instance:',
    collect(model.prototype, Object.prototype).join(', '),
  )
  console.log('')
}

// Table, fillable fields, timestamps and row count for a model.
async function describeModel(model) {
  if (typeof model !== 'function' || typeof model.getTable !== 'function') {
    console.log('Pass a model class, e.g. info(Customer)')
    return
  }
  const table = tableOf(model)
  console.log(`\n${model.name}`)
  console.log(`  table:      ${table ?? '(not defined)'}`)
  console.log(`  fillable:   ${(model.fillable ?? []).join(', ') || '(none)'}`)
  console.log(`  timestamps: ${model.timestamps ? 'yes' : 'no'}`)
  try {
    console.log(`  rows:       ${await model.count()}`)
  } catch (err) {
    console.log(`  rows:       could not count (${err.message})`)
  }
  relationLines(model).forEach(([name, text], i) => console.log(`  ${i ? '           ' : 'relations: '} ${name}: ${text}`))
  console.log('')
}

// Who runs this session: the person behind sudo, when there is one.
function operatorName() {
  if (process.env.SUDO_USER) return process.env.SUDO_USER
  try {
    return os.userInfo().username
  } catch {
    return `uid ${process.getuid?.() ?? '?'}`
  }
}

const isTerminal = () => Boolean(process.stdin.isTTY && process.stdout.isTTY)

// Asks one question outside the REPL.
async function askTerminal(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return await rl.question(question)
  } finally {
    rl.close()
  }
}

// tylix tinker               interactive REPL
// tylix tinker --eval "code"  run code (await is implicit), print, exit
// tylix tinker --file x.js    run a file with the same names in scope
//
// Options (tinker/environment.js, confirm.js, history.js):
//   production, write, readOnly, connection   which database, and what
//                                             may be done to it
//   safe, yes                                 confirm deletes
//   verbose                                   --eval errors with the stack
//   build                                     build a Rust or Go backend first
//   history                                   true / false: save it or not
export async function tinker({ evalCode = null, file = null, ...options } = {}) {
  const baseDir = process.cwd()
  if (file !== null) evalCode = await readScript(file, { baseDir })
  const language = await detectLanguage(baseDir)
  const ext = language === 'typescript' ? 'ts' : 'js'

  // Settled before anything connects; throws when it must not go on.
  const session = await resolveSession(options, { baseDir, language })
  const { readOnly } = session
  if (session.production && options.production && evalCode === null) {
    if (!isTerminal()) throw new Error('An interactive production session needs a terminal. Use --eval or --file to run code from a script.')
    const { name } = session.config.app
    console.log(`This is the production database (${session.database}).`)
    const typed = await askTerminal(`Type the app's name (${name}) to continue: `)
    if (typed.trim() !== name) throw new Error('That is not the name. Nothing was opened.')
  }

  // The app's API, without a frontend: every route the server would serve,
  // for routes() and request(). It also connects the database. If the app
  // can't be built (say, a broken routes file), connect directly so tinker
  // still opens and can help find the problem.
  let app = null
  let appError = null
  let requestAs = null
  const buildApp = async () => {
    try {
      app = await createApp(baseDir, { frontend: false })
      requestAs = createRequester(app)
    } catch (err) {
      app = null
      appError = err.message
      requestAs = null
      // What createApp opened before it failed.
      await closeDatabase()
      await bootstrapDatabase()
      const place = errorPlace(err, '', baseDir)
      console.warn(
        `⚠ Could not build the app: ${err.message}${place && !err.message.includes(place) ? ` (${place})` : ''}\n` +
          '  request() and routes() are unavailable. db, the models that loaded, tables() and transaction() work.\n' +
          '  Fix the problem and run reload.routes() to try again.',
      )
    }
  }
  await buildApp()
  const config = app?.config ?? session.config

  // A compiled backend (Rust, Go, Java): the API is server/, so routes() and
  // request() go to its binary, built and started on first use (cargo
  // takes a while; tinker itself opens at once). It is rebuilt when a .rs
  // file changes, as in "tylix dev".
  const { backendDriver } = await import('../server/backends/index.js')
  const compiled = backendDriver(config.backend)
  let backendServer = null
  // One start, shared by calls that come in while it builds (lines pasted
  // or piped together); a failed start is tried again on the next call.
  let starting = null
  const startBackend = async () => {
    if (!backendServer) {
      starting ??= (async () => {
        const { createBackendSupervisor } = await import('../server/backends/compiled.js')
        if (!compiled.present(baseDir)) throw new Error(`backend is "${compiled.name}" but ${path.relative(baseDir, compiled.manifest(baseDir))} is missing.`)
        console.log(`Building and starting the ${compiled.label} backend (${compiled.firstBuildNote})...`)
        const supervisor = createBackendSupervisor(compiled, baseDir)
        await supervisor.start()
        backendServer = supervisor
      })().finally(() => {
        starting = null
      })
      await starting
    }
    if (backendServer.state.status !== 'ready') throw new Error(backendServer.state.error ?? `The ${compiled.label} backend is not running.`)
    return backendServer
  }
  // Each request made as a user on production goes to the app's log, with
  // who ran it.
  const audit = (method, url, as) => {
    if (!session.production || as == null) return
    logger.notice('Tinker request as a user', {
      userId: typeof as === 'object' ? as.id : as,
      method: String(method).toUpperCase(),
      path: String(url).split('?')[0],
      operator: operatorName(),
    })
  }
  const requestBackend = async (method, url, { body = null, as = null, headers = {} } = {}) => {
    if (typeof url !== 'string' || !url.startsWith('/')) {
      throw new Error(`Pass a path such as "/api/posts", not ${JSON.stringify(url)}.`)
    }
    const server = await startBackend()
    const finalHeaders = { accept: 'application/json', ...headers }
    if (body != null) finalHeaders['content-type'] ??= 'application/json'
    if (as != null) {
      const userId = typeof as === 'object' ? as.id : as
      if (userId == null) throw new Error('`as` needs a user id or a user with an id.')
      finalHeaders.authorization = `Bearer ${signToken({ userId }, config.auth.secret, { expiresInSeconds: 300 })}`
    }
    let status = 200
    let data = null
    const res = {
      statusCode: 200,
      status(code) {
        status = code
        return this
      },
      setHeader() {},
      getHeader() {},
      json(value) {
        data = value
        return this
      },
    }
    await server.forward({ method: String(method).toUpperCase(), url, headers: finalHeaders }, res, { body: body == null ? '' : JSON.stringify(body) })
    return { status, data }
  }

  const modelsDir = path.join(baseDir, 'app', 'models')
  const servicesDir = path.join(baseDir, 'app', 'services')
  const context = {}

  // In a read-only session the database refuses every write by itself. The
  // helpers that exist to write say so up front, with what to do instead.
  const refuseReadOnly = (what) => {
    if (readOnly) throw new Error(`${what} is refused: this session is read-only. ${session.writeHint}`)
  }
  const writes = (name, fn) => async (...args) => {
    refuseReadOnly(name)
    return fn(...args)
  }

  // The REPL gets a copy of `context` when it starts; helpers that read or
  // add names use scope() so they work both there and in --eval, where
  // there is no REPL and `context` itself is the scope.
  let replServer = null
  const scope = () => replServer?.context ?? context

  const historyOn = options.history ?? (process.env.TINKER_HISTORY !== '0' && !session.production)
  const history = createHistory(path.join(baseDir, HISTORY_FILE), { enabled: historyOn })
  context.history = { clear: history.clear }

  // A question while the REPL is open goes through its own input.
  const askRepl = (question) =>
    new Promise((resolve) => {
      replServer.question(question, (answer) => {
        history.forget(answer)
        resolve(answer)
      })
    })
  const confirm = createConfirm({
    ask: () => (isTerminal() ? (replServer ? askRepl : askTerminal) : null),
    yes: options.yes,
    environment: session.environment,
    database: session.database,
  })
  const isModel = (value) => typeof value === 'function' && typeof value.getTable === 'function'
  const wrap = (value) => (session.safe && isModel(value) ? confirm.model(value) : value)
  const openDatabase = () => (session.safe ? confirm.database(ConnectionManager.getAdapter()) : ConnectionManager.getAdapter())

  const failed = new Set()
  // A Rust or Go app's models are in its language: here they are made from
  // its tables. A Node model of the same name (app/models) wins.
  const loadTableModels = async (target) => {
    if (!compiled) return []
    try {
      const found = await tableModels(ConnectionManager.getAdapter())
      for (const [name, model] of Object.entries(found)) target[name] = wrap(model)
      return Object.keys(found)
    } catch (err) {
      console.warn(`⚠ Could not read the tables: ${err.message}`)
      return []
    }
  }
  const loadAllModels = async (target) => [...new Set([...(await loadTableModels(target)), ...(await loadModels(modelsDir, ext, target, { baseDir, wrap, failed }))])]
  const loadServices = (target) => loadModels(servicesDir, ext, target, { baseDir, wrap, failed })
  await loadAllModels(context)
  let serviceNames = await loadServices(context)

  // Reads values through descriptors: the REPL context also holds Node
  // globals whose getters throw when read off it (crypto, for one).
  const modelNames = () =>
    Object.entries(Object.getOwnPropertyDescriptors(scope()))
      .filter(([, desc]) => typeof desc.value?.getTable === 'function')
      .map(([name]) => name)

  context.migrate = writes('migrate()', async () => {
    // migrate() opens a connection of its own and closes it.
    const adapter = ConnectionManager.getAdapter()
    try {
      return await migrate()
    } finally {
      ConnectionManager.setAdapter(adapter)
    }
  })
  context.cache = readOnly
    ? { ...cache, ...Object.fromEntries(['set', 'forget', 'clear', 'remember'].map((name) => [name, writes(`cache.${name}()`, cache[name])])) }
    : cache
  context.dispatch = writes('dispatch()', dispatch)

  // Commits when fn resolves, rolls back when it throws (@tylix/orm):
  //   transaction(async () => { await Account.update(1, ...); await Account.update(2, ...) })
  context.transaction = writes('transaction()', transaction)

  // Calls the app's own API in-process, through the same middleware and
  // auth as a real request:
  //   request('GET', '/api/posts', { as: 1 })                as user 1
  //   request('POST', '/api/posts', { as: user, body: { title: 'Hi', body: '...' } })
  //   request('GET', '/api/public/posts')                    as a guest
  context.request = async (method, url, options) => {
    if (!/^(GET|HEAD|OPTIONS)$/i.test(method)) refuseReadOnly(`request("${String(method).toUpperCase()}", ...)`)
    audit(method, url, options?.as)
    if (compiled) return requestBackend(method, url, options)
    if (!requestAs) throw new Error('The app could not be built; see the warning above. After fixing it, run reload.routes().')
    return requestAs(method, url, options)
  }
  context.methods = listMethods
  context.info = describeModel

  // Raw database access, like Laravel's DB facade:
  //   db.all("SELECT * FROM customers WHERE id > ?", [10])
  //   db.get("SELECT * FROM customers WHERE id = ?", [1])
  //   db.run("UPDATE customers SET name = ? WHERE id = ?", ["Ann", 1])
  context.db = openDatabase()

  // Print rows as a table: show(Customer.all())
  const show = createShow({ ask: () => (replServer && isTerminal() ? askRepl : null) })
  context.show = show
  // exportRows(Post.where("status", "live"), "live.csv")
  context.exportRows = createExportRows({ baseDir })
  Object.assign(
    context,
    databaseHelpers({ show }),
    modelHelpers,
    queueHelpers({ baseDir, compiled, show, writes, wrap }),
    { schedule: scheduleHelper({ baseDir, ext, compiled, show, describe: async () => (await startBackend()).description }) },
    appHelpers({
      baseDir,
      config,
      session,
      ext,
      compiled,
      state: () => ({ app, error: appError }),
      loaded: () => ({ names: [...modelNames(), ...serviceNames], failed: [...failed] }),
    }),
  )

  context.seed = writes('seed()', async () => {
    // A compiled backend's seeders are in server/: "tylix db:seed" runs them.
    if (compiled) {
      const { dbSeed } = await import('./dbSeed.js')
      const adapter = ConnectionManager.getAdapter()
      try {
        return await dbSeed()
      } finally {
        ConnectionManager.setAdapter(adapter) // it opens and closes its own
      }
    }
    const seederPath = path.join(
      baseDir,
      'app',
      'seeders',
      `DatabaseSeeder.${ext}`,
    )
    if (!(await pathExists(seederPath)))
      throw new Error(`No seeder found at app/seeders/DatabaseSeeder.${ext}`)
    const mod = await import(appModuleUrl(seederPath))
    return mod.seed()
  })

  context.models = () => {
    for (const name of modelNames()) {
      const table = tableOf(scope()[name])
      console.log(`  ${name}${table ? `  →  ${table}` : ''}`)
    }
  }

  // Reads the edited files again. What was in a variable before stays the
  // old class or row, which is worth saying.
  const announce = (what, names) => console.log(`Reloaded ${what}: ${names.join(', ') || '(none)'}`)
  const readModels = async () => announce('models', await loadAllModels(scope()))
  const readServices = async () => {
    serviceNames = await loadServices(scope())
    announce('services', serviceNames)
  }
  // Builds the app's API again from the files as they are now.
  const readRoutes = async () => {
    if (compiled) {
      await backendServer?.close()
      backendServer = null
      await startBackend()
      console.log(`Rebuilt the ${compiled.label} backend.`)
      return
    }
    await closeDatabase()
    await buildApp()
    scope().db = openDatabase()
    if (app) console.log(`Rebuilt the app: ${app.routes.length} API routes.`)
  }
  const reloading = (...steps) => async () => {
    // Once, so models and the routes that use them share their classes.
    refreshAppModules(baseDir)
    for (const step of steps) await step()
    if (steps.includes(readModels)) console.log('Rows and classes you kept in a variable are still the old ones.')
  }
  context.reload = Object.assign(
    // A backend that isn't running yet is built when it is first needed.
    async () => reloading(readModels, readServices, ...(compiled && !backendServer ? [] : [readRoutes]))(),
    { models: reloading(readModels), services: reloading(readServices), routes: reloading(readRoutes) },
  )

  // The resolved config (defaults, tylix.config and .env combined), with
  // passwords, secrets and URL credentials masked.
  context.config = async () => {
    console.log(maskConfig(await loadConfig(baseDir, language)))
  }

  context.env = () => {
    const safe = {}
    for (const [key, value] of Object.entries(process.env)) {
      if (!key.startsWith('npm_') && !key.startsWith('_')) {
        safe[key] = maskValue(key, value)
      }
    }
    console.log(safe)
  }

  const driver = config.frontend.driver
  const hosted = driver !== 'tylix'

  context.pages = async () => {
    if (hosted) {
      console.log(`${driver} pages (routes in app/views/${routeFile(driver, language === 'typescript')}):`)
      console.log(await listFiles(path.join(resolveViewsDir(baseDir), 'pages'), ''))
      return
    }
    console.log(await listFiles(path.join(baseDir, 'app', 'pages'), '.tyx'))
  }

  context.features = async () => {
    const featuresDir = path.join(baseDir, 'app', 'Features')
    if (!(await pathExists(featuresDir))) return console.log([])
    const entries = await fs.readdir(featuresDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const manifestPath = path.join(featuresDir, entry.name, 'feature.json')
      if (!(await pathExists(manifestPath))) continue
      console.log(JSON.parse(await fs.readFile(manifestPath, 'utf-8')))
    }
  }

  context.tables = async () => {
    const adapter = ConnectionManager.getAdapter()
    console.log(await adapter.listTables())
  }

  context.cacheEntries = async () => {
    const { CacheRecord } = await import('@tylix/core')
    console.log(await CacheRecord.all())
  }

  context.exit = async () => {
    await backendServer?.close()
    await ConnectionManager.getAdapter()?.close?.()
    process.exit(0)
  }

  // Every API route the server registers (feature CRUD, app/routes files,
  // auth), as recorded while building the app, plus where pages come from.
  context.routes = async () => {
    // A compiled backend's API is the binary's routes, plus any a Node
    // feature adds.
    let apiRoutes = app?.routes ?? null
    if (compiled) apiRoutes = [...(apiRoutes ?? []), ...(await startBackend()).routes]
    if (apiRoutes) {
      const width = Math.max(...apiRoutes.map((r) => r.pattern.length), 10)
      console.log('API routes:')
      for (const route of apiRoutes) {
        const method = route.method.padEnd(7)
        const from = { routes: 'app/routes', feature: 'feature', auth: 'built-in auth', ...(compiled ? { [compiled.name]: 'server/' } : {}) }[route.source] ?? route.source
        const note = [route.auth ? '🔒 login required' : '', `(${from})`].filter(Boolean).join('  ')
        console.log(`  ${method} ${route.pattern.padEnd(width)}  ${note}`)
      }
      if (apiRoutes.length === 0) console.log('  (none)')
    } else {
      console.log('API routes: unavailable (the app could not be built).')
    }

    console.log('')
    if (hosted) {
      console.log(`Pages: a ${driver} app; its routes are in app/views/${routeFile(driver, language === 'typescript')}.`)
      return
    }
    const pageFiles = await listFiles(path.join(baseDir, 'app', 'pages'), '.tyx')
    const routable = pageFiles.filter(isRoutablePage)
    const pageRoutes = routable.map(pageRoute).sort()
    // Home.tyx is served at both /home and /
    if (routable.includes('Home.tyx')) pageRoutes.unshift('/')
    console.log('Page routes:')
    for (const route of pageRoutes) console.log(`  GET     ${route}`)
  }

  context.mail = async () => {
    const { mail } = await loadConfig(baseDir, language)
    console.log(
      `Driver: ${mail.driver}${mail.driver === 'log' ? ' (messages are logged, not sent)' : ''}`,
    )
    console.log(`From:   ${mail.from}`)
    if (mail.host) {
      console.log(
        `SMTP:   ${mail.host}:${mail.port}${mail.secure ? ' (secure)' : ''}`,
      )
    }

    const mailerPath = path.join(baseDir, 'app', 'mail', `mailer.${ext}`)
    if (!(await pathExists(mailerPath))) {
      console.log(`No Mailer file found at app/mail/mailer.${ext}.`)
      return
    }
    const mod = await import(appModuleUrl(mailerPath))
    const available = [
      'sendVerificationEmail',
      'sendPasswordResetEmail',
    ].filter((fn) => typeof mod[fn] === 'function')
    console.log(`Mailer: app/mail/mailer.${ext}`)
    console.log(`Functions: ${available.join(', ') || '(none found)'}`)

    for (const fn of available) {
      scope()[fn] = mod[fn]
    }
  }

  const about = { compiled, ext }
  // help(), help("request"), help(Post) or help("Post")
  context.help = async (topic) => {
    const target = typeof topic === 'string' ? Object.getOwnPropertyDescriptor(scope(), topic)?.value : topic
    if (isModel(target)) return describeModel(target)
    const name = typeof topic === 'function' ? helperNames.find((helper) => context[helper] === topic) : topic
    const text = helpText(name, about)
    if (text !== null) return console.log(text)
    console.log(`No help for ${JSON.stringify(String(name ?? topic))}. Topics: ${helpTopics(about).join(', ')}, or a model's name.`)
  }
  context.globals = () => {
    const list = (title, names) => names.length && console.log(`${title}:\n  ${names.join(', ')}`)
    list('Models', modelNames())
    list('Services', serviceNames)
    list('Helpers', helperNames)
  }
  const helperNames = Object.keys(context).filter((name) => !isModel(context[name]) && !serviceNames.includes(name)).sort()

  const loadedNames = Object.keys(context).filter((k) => context[k]?.getTable)

  // --build, or a script that needs the backend: build it now, so a compile
  // error comes before anything ran.
  if (compiled && (options.build || (evalCode !== null && /\b(request|routes|schedule)\(/.test(evalCode)))) {
    try {
      await startBackend()
    } catch (err) {
      await backendServer?.close()
      if (evalCode !== null) {
        await closeDatabase()
        throw err
      }
      backendServer = null
      console.warn(`⚠ ${err.message}\n  Fix it and run reload.routes().`)
    }
  } else if (options.build && !compiled) console.warn('--build does nothing here: this app has no Rust or Go backend.')

  if (evalCode !== null) {
    await runScript(evalCode, context, { verbose: options.verbose, file })
    await backendServer?.close()
    await ConnectionManager.getAdapter()?.close?.()
    return
  }

  const modelsLine = compiled && loadedNames.length === 0
    ? `API: ${compiled.label} (${compiled.dir(baseDir)}/). routes() and request() use it. No tables to make models of yet: run "tylix migrate".`
    : `Models loaded: ${loadedNames.join(', ') || '(none found in app/models)'}${compiled ? ` (from the tables; the API is ${compiled.label})` : ''}`
  const paint = (code, text) => (process.stdout.isTTY ? `\x1b[${code}m${text}\x1b[0m` : text)
  const mode = readOnly ? ' [read-only]' : session.safe ? ' [asks before deletes]' : ''
  const environmentLine = [
    paint(session.production ? '1;31' : '2', `Environment: ${session.environment}, ${session.config.database.driver} ${session.database}${mode}`),
    ...(readOnly && session.config.database.driver === 'mongodb'
      ? ['MongoDB has no read-only session: Tinker refuses the writes itself. Only a database user with the "read" role guarantees it (--connection).']
      : []),
  ].join('\n')
  console.log(
    `Tylix Tinker — type help() for commands.\n${environmentLine}\n${modelsLine}${
      serviceNames.length ? `\nServices loaded: ${serviceNames.join(', ')}` : ''
    }\n`,
  )

  replServer = repl.start({
    prompt: 'tylix> ',
    useGlobal: false,
    ignoreUndefined: true,
    historySize: 1000,
    writer: (value) =>
      inspect(value, {
        colors: true,
        depth: 4,
        maxArrayLength: 50,
        breakLength: 80,
      }),
  })

  // Auto-await: `Customer.all()` prints the rows instead of "Promise { <pending> }".
  const defaultEval = replServer.eval
  replServer.eval = function (cmd, ctx, filename, callback) {
    defaultEval.call(this, cmd, ctx, filename, async (err, result) => {
      if (err) return callback(err)
      try {
        callback(null, await result)
      } catch (e) {
        callback(e)
      }
    })
  }

  // Persistent history across sessions.
  history.attach(replServer)

  Object.assign(replServer.context, context)
  replServer.on('exit', async () => {
    await backendServer?.close()
    process.exit(0)
  })
}
