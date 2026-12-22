import repl from 'node:repl'
import fs from 'node:fs/promises'
import path from 'node:path'
import { inspect } from 'node:util'
import { createInterface } from 'node:readline/promises'
import { bootstrapDatabase, closeDatabase } from '../bootstrap.js'
import { loadConfig, detectLanguage, exists as pathExists, resolveViewsDir } from '@tylix/shared'
import { cache, discoverFeatures, dispatch } from '@tylix/core'
import { ConnectionManager, transaction } from '@tylix/orm'
import { migrate } from './migrate.js'
import { createApp } from '../server/createApp.js'
import { createRequester } from '../testing.js'
import { signToken } from '@tylix/auth'
import { routeFile } from '../frontend/generateFiles.js'
import { createConfirm } from '../tinker/confirm.js'
import { resolveSession } from '../tinker/environment.js'
import { HISTORY_FILE, createHistory } from '../tinker/history.js'
import { maskConfig, maskValue } from '../tinker/mask.js'
import { appModuleUrl, errorPlace, refreshAppModules } from '../tinker/modules.js'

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
async function loadModels(modelsDir, ext, target, { baseDir, wrap = (value) => value }) {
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
    } catch (err) {
      const relative = path.relative(baseDir, full)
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
  console.log('')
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
//
// Options (tinker/environment.js, confirm.js, history.js):
//   production, write, readOnly, connection   which database, and what
//                                             may be done to it
//   safe, yes                                 confirm deletes
//   verbose                                   --eval errors with the stack
//   history                                   true / false: save it or not
export async function tinker({ evalCode = null, ...options } = {}) {
  const baseDir = process.cwd()
  const language = await detectLanguage(baseDir)
  const ext = language === 'typescript' ? 'ts' : 'js'

  // Settled before anything connects; throws when it must not go on.
  const session = await resolveSession(options, { baseDir, language })
  const { readOnly } = session
  if (session.production && options.production && evalCode === null) {
    if (!isTerminal()) throw new Error('An interactive production session needs a terminal. Use --eval to run code from a script.')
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
  let requestAs = null
  const buildApp = async () => {
    try {
      app = await createApp(baseDir, { frontend: false })
      requestAs = createRequester(app)
    } catch (err) {
      app = null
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

  await loadModels(modelsDir, ext, context, { baseDir, wrap })
  const serviceNames = await loadModels(servicesDir, ext, context, { baseDir, wrap })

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
  context.show = async (value) => {
    const rows = await value
    if (Array.isArray(rows) && rows.length > 0) console.table(rows)
    else if (Array.isArray(rows)) console.log('(no rows)')
    else if (rows && rows.data && Array.isArray(rows.data)) {
      console.table(rows.data)
      console.log(rows.meta)
    } else console.log(rows)
  }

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

  const reloadModels = async () => {
    refreshAppModules(baseDir)
    const loaded = await loadModels(modelsDir, ext, scope(), { baseDir, wrap })
    console.log(`Reloaded: ${loaded.join(', ') || '(no models found)'}`)
  }
  // Builds the app's API again from the files as they are now.
  const reloadRoutes = async () => {
    if (compiled) {
      await backendServer?.close()
      backendServer = null
      await startBackend()
      console.log(`Rebuilt the ${compiled.label} backend.`)
      return
    }
    refreshAppModules(baseDir)
    await closeDatabase()
    await buildApp()
    scope().db = openDatabase()
    if (app) console.log(`Rebuilt the app: ${app.routes.length} API routes.`)
  }
  context.reload = Object.assign(() => reloadModels(), { models: reloadModels, routes: reloadRoutes })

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

  context.help = () => {
    console.log(`
CRUD (no "await" needed)
  Customer.all()                          every row
  Customer.find(1)                        one row by id
  Customer.findOrFail(1)                  one row, throws if missing
  Customer.create({ name: "Ann" })        insert (fillable fields only)
  Customer.update(1, { name: "Bob" })     update by id, returns the row
  Customer.delete(1)                      delete by id (always returns true)
  Customer.destroy(1, 2, 3)               delete several, returns how many existed
  Customer.first()                        first row
  Customer.count()                        number of rows
  Customer.exists()                       true if the table has any row
  Customer.paginate({ page: 2, limit: 10, where: { status: "active" } })

Find or create
  Customer.firstOrCreate({ email: "a@b.com" }, { name: "Ann" })
  Customer.updateOrCreate({ email: "a@b.com" }, { name: "Anna" })

Queries
  Customer.where("status", "active").get()
  Customer.where("age", ">", 18).latest().limit(5).get()
  Customer.where("name", "LIKE", "A%").get()
  Customer.where("status", "<>", "banned").get()
  Customer.where("email", "a@b.com").first()
  Customer.where("deleted_at", null).get()      same as whereNull
  Customer.whereNull("deleted_at").get()
  Customer.whereNotNull("email_verified_at").get()
  Customer.whereIn("id", [1, 2, 3]).get()
  Customer.whereNotIn("status", ["banned", "spam"]).get()
  Customer.latest().first()                     newest row (also: oldest())
  Customer.pluck("email")                       one column as an array
  Customer.pluck("email", "id")                 { id: email, ... }
  Customer.query().where(...).orderBy("name", "ASC").get()

  Conditions can be chained: Customer.whereNull("deleted_at").where("age", ">", 18).get()
  Operators: =  !=  <>  >  <  >=  <=  LIKE (any case)  IN  NOT IN
  Column names must be plain identifiers (letters, digits, underscore).
  IN lists take at most 1000 values and can't contain null.

Relations
  Post.belongsTo(post, "customer_id", Customer)
  Customer.hasMany(customer, Post, "customer_id")

Your API (same middleware and auth as a real request${compiled ? `; the ${compiled.label} binary is built and started on first use` : ''})
  request("GET", "/api/posts", { as: 1 })               as user 1
  request("POST", "/api/posts", { as: 1, body: { title: "Hi", body: "…" } })
  request("GET", "/api/public/posts")                   as a guest
  routes()              every API route; 🔒 marks login-required ones

Jobs and services
  dispatch("SendWelcomeEmail", { userId: 1 })   queue a job (run: tylix queue:work)
  Services in app/services are loaded by name, like models.

Inspect
  models()              list loaded models and their tables
  info(Model)           table, fillable fields, timestamps, row count
  methods(Model)        list the methods a model has
  show(Customer.all())  print rows as a table
  reload()              re-import models after editing them
  reload.routes()       build the app's API again after editing it

Database
  db.all(sql, params)   raw SELECT returning many rows
  db.get(sql, params)   raw SELECT returning one row
  db.run(sql, params)   raw INSERT/UPDATE/DELETE
  transaction(async () => { ... })   commit when it ends, roll back if it throws
  tables()              list tables/collections in the connected database
  migrate()             run pending migrations
  seed()                ${compiled ? `run the seeders the ${compiled.label} backend registers (tylix db:seed)` : `run app/seeders/DatabaseSeeder.${ext}`}

Project
  features()            print each feature's feature.json
  pages()               list page files (app/pages or app/views/pages)
  config()              print the resolved config (secrets masked)
  env()                 print environment variables (secrets masked)
  mail()                show the mail driver and load mailer functions
  cacheEntries()        list current cache table rows
  cache                 cache.get/set/has/forget/clear

Safety
  tylix tinker --read-only             the database refuses every write
  tylix tinker --production            open the production database, read-only
  tylix tinker --production --write    ... and change data; deletes ask first
  tylix tinker --safe                  ask before deletes and bulk updates
  --connection <url> (TINKER_DATABASE_URL)   use another database or user
  history.clear()                      forget the lines typed so far
                                       (--no-history or TINKER_HISTORY=0: never save them)

Scripting
  tylix tinker --eval 'User.count()'           prints the value, then exits
  tylix tinker --eval 'const u = await User.first(); return u.email'
                        several statements: return what should be printed
  --yes                 delete without a question    --verbose   errors with the stack

REPL
  .exit / exit()        leave Tinker
  .clear                reset the current multi-line input
`)
  }

  const loadedNames = Object.keys(context).filter((k) => context[k]?.getTable)

  if (evalCode !== null) {
    await runEval(evalCode, context, { verbose: options.verbose })
    await backendServer?.close()
    await ConnectionManager.getAdapter()?.close?.()
    return
  }

  // A compiled backend's models are in its language; its data is reachable
  // through db and request().
  const modelsLine = compiled && loadedNames.length === 0
    ? `API: ${compiled.label} (${compiled.dir(baseDir)}/). routes() and request() use it; db.all(sql) reads the tables directly.`
    : `Models loaded: ${loadedNames.join(', ') || '(none found in app/models)'}`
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
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor

// tylix tinker --eval: runs `code` with tinker's helpers in scope. An
// expression's value is printed; statements just run. await is implicit.
// Names are looked up in `context` as the code runs (a `with` block; code
// built by AsyncFunction is sloppy mode), so names a helper adds, such as
// the mailer functions mail() loads, are callable on the following lines.
// An error prints its message only, so CI logs stay readable; the stack
// with --verbose.
async function runEval(code, context, { verbose = false } = {}) {
  try {
    let fn
    try {
      fn = new AsyncFunction('__tinker', `with (__tinker) { return (${code}\n) }`)
    } catch {
      fn = new AsyncFunction('__tinker', `with (__tinker) {\n${code}\n}`)
    }
    const result = await fn(context)
    if (result !== undefined) {
      console.log(inspect(result, { colors: process.stdout.isTTY, depth: 6, maxArrayLength: 100, breakLength: 100 }))
    }
  } catch (err) {
    if (verbose || !(err instanceof Error || err?.message)) console.error(err)
    else console.error(err.name && err.name !== 'Error' ? `${err.name}: ${err.message}` : err.message)
    process.exitCode = 1
  }
}
