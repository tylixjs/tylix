import repl from 'node:repl'
import fs from 'node:fs/promises'
import path from 'node:path'
import { inspect } from 'node:util'
import { pathToFileURL } from 'node:url'
import { bootstrapDatabase } from '../bootstrap.js'
import { loadConfig, detectLanguage, exists as pathExists, resolveViewsDir } from '@tylix/shared'
import { cache, discoverFeatures, dispatch } from '@tylix/core'
import { ConnectionManager } from '@tylix/orm'
import { migrate } from './migrate.js'
import { createApp } from '../server/createApp.js'
import { createRequester } from '../testing.js'
import { signToken } from '@tylix/auth'
import { routeFile } from '../frontend/generateFiles.js'

const MASK = '••••••••'

// Special files under app/pages. createApp never serves these as routes.
const LAYOUT_FILE = '_layout.tyx'
const NOT_FOUND_FILE = '_not-found.tyx'

// Names whose values are never printed: AUTH_SECRET, DATABASE_PASSWORD,
// "secret", "password", "apiKey", "STRIPE_KEY", "accessToken", ...
const SECRET_KEY =
  /secret|passw(or)?d|api[_-]?key|private[_-]?key|(^|_)key$|token$/i

// user:password@ inside a URL, e.g. mongodb://user:pass@host
const URL_CREDENTIALS = /(\/\/[^:@/\s]+:)[^@/\s]+@/g

function maskValue(key, value) {
  if (typeof value !== 'string' || value === '') return value
  if (SECRET_KEY.test(key)) return MASK
  return value.replace(URL_CREDENTIALS, `$1${MASK}@`)
}

// Deep copy of a config object with every secret masked.
function maskConfig(node, key = '') {
  if (Array.isArray(node)) return node.map((item) => maskConfig(item, key))
  if (node && typeof node === 'object') {
    return Object.fromEntries(
      Object.entries(node).map(([k, v]) => [k, maskConfig(v, k)]),
    )
  }
  return maskValue(key, node)
}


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
// by its export named like the file (User.ts -> User).
// `bust` adds a query string so edited files are re-imported fresh.
async function loadModels(modelsDir, ext, target, bust = false) {
  const loaded = []
  if (!(await pathExists(modelsDir))) return loaded

  const files = (await fs.readdir(modelsDir)).filter((f) =>
    f.endsWith(`.${ext}`),
  )
  for (const file of files) {
    const exportName = file.replace(new RegExp(`\\.${ext}$`), '')
    const href = pathToFileURL(path.join(modelsDir, file)).href
    try {
      const mod = await import(bust ? `${href}?t=${Date.now()}` : href)
      if (mod[exportName]) {
        target[exportName] = mod[exportName]
        loaded.push(exportName)
      }
    } catch (err) {
      console.error(`Could not load model ${file}: ${err.message}`)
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

// tylix tinker               interactive REPL
// tylix tinker --eval "code"  run code (await is implicit), print, exit
export async function tinker({ evalCode = null } = {}) {
  const baseDir = process.cwd()
  const language = await detectLanguage(baseDir)
  const ext = language === 'typescript' ? 'ts' : 'js'

  // The app's API, without a frontend: every route the server would serve,
  // for routes() and request(). It also connects the database. If the app
  // can't be built (say, a broken routes file), connect directly so tinker
  // still opens and can help find the problem.
  let app = null
  try {
    app = await createApp(baseDir, { frontend: false })
  } catch (err) {
    console.warn(`⚠ Could not build the app (${err.message}). routes() and request() are unavailable.`)
    await bootstrapDatabase()
  }
  const config = app?.config ?? (await loadConfig(baseDir, language))
  const requestAs = app ? createRequester(app) : null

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

  // The REPL gets a copy of `context` when it starts; helpers that read or
  // add names use scope() so they work both there and in --eval, where
  // there is no REPL and `context` itself is the scope.
  let replServer = null
  const scope = () => replServer?.context ?? context

  await loadModels(modelsDir, ext, context)
  const serviceNames = await loadModels(servicesDir, ext, context)

  // Reads values through descriptors: the REPL context also holds Node
  // globals whose getters throw when read off it (crypto, for one).
  const modelNames = () =>
    Object.entries(Object.getOwnPropertyDescriptors(scope()))
      .filter(([, desc]) => typeof desc.value?.getTable === 'function')
      .map(([name]) => name)

  context.migrate = migrate
  context.cache = cache
  context.dispatch = dispatch

  // Calls the app's own API in-process, through the same middleware and
  // auth as a real request:
  //   request('GET', '/api/posts', { as: 1 })                as user 1
  //   request('POST', '/api/posts', { as: user, body: { title: 'Hi', body: '...' } })
  //   request('GET', '/api/public/posts')                    as a guest
  context.request = async (method, url, options) => {
    if (compiled) return requestBackend(method, url, options)
    if (!requestAs) throw new Error('The app could not be built; see the warning above.')
    return requestAs(method, url, options)
  }
  context.methods = listMethods
  context.info = describeModel

  // Raw database access, like Laravel's DB facade:
  //   db.all("SELECT * FROM customers WHERE id > ?", [10])
  //   db.get("SELECT * FROM customers WHERE id = ?", [1])
  //   db.run("UPDATE customers SET name = ? WHERE id = ?", ["Ann", 1])
  context.db = ConnectionManager.getAdapter()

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

  context.seed = async () => {
    // A compiled backend's seeders are in server/: "tylix db:seed" runs them.
    if (compiled) {
      const { dbSeed } = await import('./dbSeed.js')
      return dbSeed()
    }
    const seederPath = path.join(
      baseDir,
      'app',
      'seeders',
      `DatabaseSeeder.${ext}`,
    )
    if (!(await pathExists(seederPath)))
      throw new Error(`No seeder found at app/seeders/DatabaseSeeder.${ext}`)
    const mod = await import(pathToFileURL(seederPath).href)
    return mod.seed()
  }

  context.models = () => {
    for (const name of modelNames()) {
      const table = tableOf(scope()[name])
      console.log(`  ${name}${table ? `  →  ${table}` : ''}`)
    }
  }

  context.reload = async () => {
    const loaded = await loadModels(modelsDir, ext, scope(), true)
    console.log(`Reloaded: ${loaded.join(', ') || '(no models found)'}`)
  }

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
    const mod = await import(pathToFileURL(mailerPath).href)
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

Database
  db.all(sql, params)   raw SELECT returning many rows
  db.get(sql, params)   raw SELECT returning one row
  db.run(sql, params)   raw INSERT/UPDATE/DELETE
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

Scripting
  tylix tinker --eval 'User.count()'           prints the value, then exits
  tylix tinker --eval 'const u = await User.first(); return u.email'
                        several statements: return what should be printed

REPL
  .exit / exit()        leave Tinker
  .clear                reset the current multi-line input
`)
  }

  const loadedNames = Object.keys(context).filter((k) => context[k]?.getTable)

  if (evalCode !== null) {
    await runEval(evalCode, context)
    await backendServer?.close()
    await ConnectionManager.getAdapter()?.close?.()
    return
  }

  // A compiled backend's models are in its language; its data is reachable
  // through db and request().
  const modelsLine = compiled && loadedNames.length === 0
    ? `API: ${compiled.label} (${compiled.dir(baseDir)}/). routes() and request() use it; db.all(sql) reads the tables directly.`
    : `Models loaded: ${loadedNames.join(', ') || '(none found in app/models)'}`
  console.log(
    `Tylix Tinker — type help() for commands.\n${modelsLine}${
      serviceNames.length ? `\nServices loaded: ${serviceNames.join(', ')}` : ''
    }\n`,
  )

  replServer = repl.start({
    prompt: 'tylix> ',
    useGlobal: false,
    ignoreUndefined: true,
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
  replServer.setupHistory(path.join(baseDir, '.tylix_tinker_history'), (err) => {
    if (err) console.error(`Could not set up history: ${err.message}`)
  })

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
async function runEval(code, context) {
  let fn
  try {
    fn = new AsyncFunction('__tinker', `with (__tinker) { return (${code}\n) }`)
  } catch {
    fn = new AsyncFunction('__tinker', `with (__tinker) {\n${code}\n}`)
  }
  try {
    const result = await fn(context)
    if (result !== undefined) {
      console.log(inspect(result, { colors: process.stdout.isTTY, depth: 6, maxArrayLength: 100, breakLength: 100 }))
    }
  } catch (err) {
    console.error(err)
    process.exitCode = 1
  }
}
