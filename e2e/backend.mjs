// Scaffold-and-run for a compiled backend (rfcs/0001 R4, rfcs/0002 B0):
// `create-tylix --backend <name>` from this checkout, then the app must work
// in development (tylix dev: Node pages, the API proxied to the backend's
// build, rebuilt on save, compile errors reported) and in production (tylix
// build makes one binary with the pages inside; tylix start runs it), with
// the typed client generated from the backend's routes.
//
//   node e2e/backend.mjs                     the Rust backend
//   node e2e/backend.mjs --backend rust      the same; one name from PROFILES
//   node e2e/backend.mjs --backend go        the Go backend
//   node e2e/backend.mjs --reuse             keep the app from an earlier run
//
// The app goes in $TYLIX_E2E_DIR (default ~/.cache/tylix-e2e: npm install
// needs real disk). Rust builds share $CARGO_TARGET_DIR (default
// <that dir>/rust-target), so later runs build in seconds.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createReport, sleep, waitFor } from './lib/browser.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WORK = process.env.TYLIX_E2E_DIR ?? path.join(os.homedir(), '.cache', 'tylix-e2e')
const CLI = path.join(ROOT, 'packages', 'cli', 'src', 'index.js')
const reuse = process.argv.includes('--reuse')
const backendArg = process.argv.indexOf('--backend')
const BACKEND = backendArg === -1 ? 'rust' : process.argv[backendArg + 1]
const NAME = `${BACKEND}-app`
const APP = path.join(WORK, NAME)
const LOG = path.join(WORK, `${NAME}.log`)

// What differs per backend: the files the scaffold writes, where the
// release binary lands, the toolchain's environment, and the source edit
// the rebuild and compile-error checks make (the starter's /api/hello
// answers "Hello from <Label>").
const CARGO_TARGET_DIR = process.env.CARGO_TARGET_DIR ?? path.join(WORK, 'rust-target')
const PROFILES = {
  rust: {
    label: 'Rust',
    files: ['server/Cargo.toml', 'server/build.rs', 'server/src/main.rs', 'server/src/routes/posts.rs'],
    gitignore: 'server/target/',
    env: { CARGO_TARGET_DIR, PATH: `${process.env.PATH}:${path.join(os.homedir(), '.cargo', 'bin')}` },
    releaseBinary: () => path.join(CARGO_TARGET_DIR, 'release', NAME.replace(/[^a-z0-9_-]/g, '-')),
    helloFile: 'server/src/routes/mod.rs',
    rename: (src) => src.replace('"Hello from Rust"', '"Hello again from Rust"'),
    breakIt: (src) => src.replace('"Hello from Rust".into()', 'not_a_function()'),
    errorFile: /routes[\\/]mod\.rs/,
    generators: 'server/src/routes/product.rs',
    // The starter's server/src/tests.rs (tylix::testing).
    tests: 'server/src/tests.rs',
    // tylix check runs cargo check on server/.
    check: 'cargo check',
  },
  go: {
    label: 'Go',
    files: ['server/go.mod', 'server/main.go', 'server/routes/routes.go', 'server/routes/posts.go', 'server/tylix.pack'],
    gitignore: 'server/bin/',
    env: { PATH: `${process.env.PATH}:/usr/local/go/bin:${path.join(os.homedir(), 'go', 'bin')}` },
    releaseBinary: () => path.join(APP, 'server', 'bin', 'release', NAME),
    helloFile: 'server/routes/routes.go',
    rename: (src) => src.replace('"Hello from Go"', '"Hello again from Go"'),
    breakIt: (src) => src.replace('Message: "Hello from Go"', 'Message: not_a_function()'),
    errorFile: /routes[\\/]routes\.go/,
    // The generators write Go (make:feature, make:job, make:api), which
    // must build and answer as the Node feature controller does. (The file
    // make:feature writes: the step runs once per app.)
    generators: 'server/routes/product.go',
    // The starter's server/main_test.go (tylixtest).
    tests: 'server/main_test.go',
    check: 'go vet',
  },
}
const P = PROFILES[BACKEND]
if (!P) {
  console.error(`Unknown --backend ${BACKEND}: use ${Object.keys(PROFILES).join(', ')}.`)
  process.exit(2)
}
const HELLO = `Hello from ${P.label}`
const ENV = { ...P.env, TYLIX_LOCAL: '1' }

fs.mkdirSync(WORK, { recursive: true })

function run(cmd, args, { cwd = APP, env = {} } = {}) {
  return new Promise((resolve) => {
    const out = fs.openSync(LOG, 'a')
    fs.writeSync(out, `\n$ ${cmd} ${args.join(' ')}\n`)
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...ENV, ...env }, stdio: ['ignore', out, out] })
    child.on('exit', (code) => {
      fs.closeSync(out)
      resolve(code ?? 1)
    })
  })
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
    server.on('error', reject)
  })
}

// A long-running command; its output is kept for checks (the verification
// link the log mail driver prints).
function serve(args, { env = {} } = {}) {
  const child = spawn(process.execPath, [CLI, ...args], { cwd: APP, env: { ...process.env, ...ENV, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  child.output = ''
  const keep = (d) => {
    child.output += d
    fs.appendFileSync(LOG, d)
  }
  child.stdout.on('data', keep)
  child.stderr.on('data', keep)
  return child
}

function stop(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve()
    const force = setTimeout(() => child.kill('SIGKILL'), 8000)
    child.once('exit', () => {
      clearTimeout(force)
      resolve()
    })
    child.kill('SIGTERM')
  })
}

// Processes still running this app's binaries (Linux only: it reads /proc).
function leftoverBackends() {
  if (process.platform !== 'linux') return []
  return fs.readdirSync('/proc').filter((pid) => {
    if (!/^\d+$/.test(pid)) return false
    try {
      const exe = fs.readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, '')
      return path.basename(exe) === NAME && exe.startsWith(`${WORK}${path.sep}`)
    } catch {
      return false
    }
  }).map(Number)
}

const check = (condition, message) => {
  if (!condition) throw new Error(message)
}

async function request(base, urlPath, { method = 'GET', body, headers = {}, jar } = {}) {
  const all = { ...headers }
  if (body !== undefined) all['content-type'] = 'application/json'
  if (jar && Object.keys(jar).length) all.cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ')
  const res = await fetch(base + urlPath, { method, headers: all, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' })
  const text = await res.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {}
  if (jar) {
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';')
      const [name, value] = [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]
      if (/Path=\/api\/auth\/refresh/.test(line)) continue
      if (value === '') delete jar[name]
      else jar[name] = value
    }
  }
  return { status: res.status, headers: res.headers, text, json }
}

async function waitUntilUp(base, child, what) {
  await waitFor(
    async () => {
      if (child.exitCode !== null) throw new Error(`${what} exited:\n${child.output.slice(-2000)}`)
      const res = await fetch(`${base}/health`)
      return res.status === 200
    },
    { timeout: 600000, interval: 500, what },
  )
}

// Sign-up, verification (the link the log mail driver printed), login,
// /api/me and a post: the starter's API, end to end.
async function accountFlow(report, base, server, label) {
  const email = `${label}.${Date.now()}@example.com`
  const password = 'correct horse battery'
  const jar = {}
  await report.step(`${label}: register, verify, log in, /api/me`, async () => {
    const reg = await request(base, '/api/register', { method: 'POST', body: { name: 'Rusty', email, password } })
    check(reg.status === 201, `register ${reg.status} ${reg.text}`)
    const link = await waitFor(() => new RegExp(`To: ${email.replace(/[.]/g, '\\.')}[\\s\\S]*?(http\\S+verify-email\\?token=[\\w.-]+)`).exec(server.output)?.[1], {
      timeout: 10000,
      what: 'the verification link in the server log',
    })
    const verify = await request(base, new URL(link).pathname + new URL(link).search)
    check(verify.status === 200 && verify.json?.ok === true, `verify ${verify.status} ${verify.text}`)
    const login = await request(base, '/api/login', { method: 'POST', body: { email, password }, jar })
    check(login.status === 200 && jar.tylix_access_token, `login ${login.status} ${login.text}`)
    const me = await request(base, '/api/me', { jar })
    check(me.status === 200 && me.json?.email === email && !('password' in me.json), `me ${me.status} ${me.text}`)
  })
  await report.step(`${label}: posts (create, list, public, delete)`, async () => {
    const created = await request(base, '/api/posts', { method: 'POST', body: { title: `From ${label}`, body: 'Written through the API.' }, jar })
    check(created.status === 201 && created.json?.title === `From ${label}`, `store ${created.status} ${created.text}`)
    const invalid = await request(base, '/api/posts', { method: 'POST', body: { title: '' }, jar })
    check(invalid.status === 422 && invalid.json?.errors?.title?.[0] === 'Give the post a title.', `invalid ${invalid.status} ${invalid.text}`)
    const mine = await request(base, '/api/posts', { jar })
    check(mine.status === 200 && mine.json.some((p) => p.id === created.json.id), `index ${mine.status}`)
    const pub = await request(base, '/api/public/posts')
    const listed = pub.json?.find((p) => p.id === created.json.id)
    check(pub.status === 200 && listed?.author === 'Rusty' && !('user_id' in listed), `public ${pub.status} ${pub.text.slice(0, 200)}`)
    const anonymous = await request(base, '/api/posts')
    check(anonymous.status === 401, `anonymous ${anonymous.status}`)
    const gone = await request(base, `/api/posts/${created.json.id}`, { method: 'DELETE', jar })
    check(gone.status === 204, `destroy ${gone.status}`)
  })
  await report.step(`${label}: passkeys in the browser (e2e/passkeys.mjs)`, async () => {
    const code = await run(process.execPath, [path.join(ROOT, 'e2e', 'passkeys.mjs'), base.replace('127.0.0.1', 'localhost'), `${email}:${password}`])
    check(code === 0, `passkeys failed (see ${LOG})`)
  })
  await report.step(`${label}: two-factor sign-in in the browser (e2e/two-factor.mjs)`, async () => {
    const code = await run(process.execPath, [path.join(ROOT, 'e2e', 'two-factor.mjs'), base.replace('127.0.0.1', 'localhost'), `${email}:${password}`])
    check(code === 0, `two-factor sign-in failed (see ${LOG})`)
  })
  return jar
}

// The Product feature make:feature wrote: CRUD answering as the Node
// feature controller does.
async function featureFlow(report, base, jar, label) {
  await report.step(`${label}: the generated Product feature (CRUD, 422, 404, login)`, async () => {
    const created = await request(base, '/api/product', { method: 'POST', body: { name: 'Desk', price: 120.5, in_stock: true }, jar })
    check(created.status === 201 && created.json?.data?.name === 'Desk' && created.json.data.in_stock === true, `store ${created.status} ${created.text}`)
    const id = created.json.data.id
    const invalid = await request(base, '/api/product', { method: 'POST', body: { price: 'x' }, jar })
    check(invalid.status === 422 && invalid.json?.errors?.name && invalid.json.errors.price, `invalid ${invalid.status} ${invalid.text}`)
    const list = await request(base, '/api/product?limit=5', { jar })
    check(list.status === 200 && list.json?.data?.some((p) => p.id === id) && list.json.meta?.limit === 5 && typeof list.json.meta.totalPages === 'number', `index ${list.status} ${list.text.slice(0, 300)}`)
    const updated = await request(base, `/api/product/${id}`, { method: 'PUT', body: { name: 'Standing desk', price: 300, in_stock: false }, jar })
    check(updated.status === 200 && updated.json?.data?.name === 'Standing desk' && updated.json.data.in_stock === false, `update ${updated.status} ${updated.text}`)
    const missing = await request(base, '/api/product/999999', { jar })
    check(missing.status === 404 && missing.json?.error === 'Product not found', `missing ${missing.status} ${missing.text}`)
    const anonymous = await request(base, '/api/product')
    check(anonymous.status === 401, `anonymous ${anonymous.status}`)
    const gone = await request(base, `/api/product/${id}`, { method: 'DELETE', jar })
    check(gone.status === 204, `destroy ${gone.status}`)
    const after = await request(base, `/api/product/${id}`, { jar })
    check(after.status === 404, `after destroy ${after.status}`)
    const stats = await request(base, '/api/stats')
    check(stats.status === 200 && stats.json?.ok === true, `make:api route ${stats.status} ${stats.text}`)
  })
}

const report = createReport(`${P.label} backend: scaffold and run (e2e/backend.mjs --backend ${BACKEND})`)
let server = null
try {
  if (!reuse || !fs.existsSync(APP)) {
    fs.rmSync(APP, { recursive: true, force: true })
    fs.writeFileSync(LOG, '')
    await report.step(`create-tylix --backend ${BACKEND}`, async () => {
      const code = await run(process.execPath, [path.join(ROOT, 'packages', 'create-tylix', 'src', 'index.js'), NAME, '--yes', '--backend', BACKEND, '--language', 'ts', '--styling', 'tailwind', '--no-git'], { cwd: WORK })
      check(code === 0, `scaffolding failed (see ${LOG})`)
    })
  }

  await report.step(`the project is set up for ${P.label}`, async () => {
    check(fs.readFileSync(path.join(APP, 'tylix.config.ts'), 'utf8').includes(`backend: "${BACKEND}"`), `tylix.config.ts lacks backend: "${BACKEND}"`)
    for (const file of P.files) {
      check(fs.existsSync(path.join(APP, file)), `${file} is missing`)
    }
    check(fs.readFileSync(path.join(APP, '.gitignore'), 'utf8').includes(P.gitignore), `.gitignore lacks ${P.gitignore}`)
  })

  // (Once per app: --reuse keeps what they wrote.)
  if (P.generators && !fs.existsSync(path.join(APP, P.generators))) {
    await report.step('tylix make:feature, make:job, make:api write the backend\'s code', async () => {
      for (const args of [['make:feature', 'Product', 'name:string', 'price:number', 'in_stock:boolean'], ['make:job', 'SendInvoice'], ['make:api', 'stats', '--method=get', '--public'], ['migrate']]) {
        const code = await run(process.execPath, [CLI, ...args])
        check(code === 0, `tylix ${args.join(' ')} failed (see ${LOG})`)
      }
    })
  }

  await report.step(`tylix routes:types writes the ${P.label} routes and types`, async () => {
    const code = await run(process.execPath, [CLI, 'routes:types'])
    check(code === 0, `routes:types failed (see ${LOG})`)
    const dts = fs.readFileSync(path.join(APP, 'app', 'types', 'api.d.ts'), 'utf8')
    for (const text of ['export interface Hello {', 'export interface Post {', '  cover_image: string | null', '"GET /api/hello": {', 'response: Hello', 'body: PostInput', 'response: PublicPost[]', '"POST /api/login": {']) {
      check(dts.includes(text), `api.d.ts lacks ${JSON.stringify(text)}`)
    }
  })

  // The route table (contract/router/manifest.md): pages from app/pages, API
  // routes from the backend's TYLIX_DESCRIBE. Golden per backend
  // (TYLIX_UPDATE_GOLDEN=1 rewrites it); the pages are the same on both.
  await report.step(`tylix routes lists the pages and the ${P.label} API routes`, async () => {
    const out = path.join(APP, '.tylix', 'routes.json')
    const code = await run(process.execPath, [CLI, 'routes:export', '--out', out])
    check(code === 0, `routes:export failed (see ${LOG})`)
    const text = fs.readFileSync(out, 'utf8')
    const manifest = JSON.parse(text)
    check(manifest.api.some((r) => r.method === 'GET' && r.path === '/api/hello' && r.source === BACKEND), `no GET /api/hello from ${BACKEND} in ${out}`)
    const golden = path.join(ROOT, 'contract', 'router', 'golden', `starter.${BACKEND}.json`)
    if (process.env.TYLIX_UPDATE_GOLDEN) fs.writeFileSync(golden, text)
    check(fs.existsSync(golden) && fs.readFileSync(golden, 'utf8') === text, `${out} differs from ${path.relative(ROOT, golden)} (TYLIX_UPDATE_GOLDEN=1 to accept it)`)
    const otherBackend = BACKEND === 'rust' ? 'go' : 'rust'
    const other = path.join(ROOT, 'contract', 'router', 'golden', `starter.${otherBackend}.json`)
    if (fs.existsSync(other)) {
      check(JSON.stringify(JSON.parse(fs.readFileSync(other, 'utf8')).pages) === JSON.stringify(manifest.pages), `the pages differ from starter.${otherBackend}.json`)
    }
    const checked = await run(process.execPath, [CLI, 'routes:check', '--compare'])
    check(checked === 0, `routes:check --compare failed (see ${LOG})`)
  })

  if (P.check) {
    await report.step(`tylix check runs ${P.check} on server/`, async () => {
      const code = await run(process.execPath, [CLI, 'check'])
      check(code === 0, `tylix check failed (see ${LOG})`)
    })
  }

  if (P.tests) {
    await report.step(`tylix test runs the ${P.label} tests (${P.tests})`, async () => {
      const code = await run(process.execPath, [CLI, 'test'])
      check(code === 0, `tylix test failed (see ${LOG})`)
    })
  }

  // Tinker on a backend that isn't Node (docs/roadmap/TINKER.md, T18): its
  // API, models made from its tables, and a session that can't write.
  await report.step(`tylix tinker: request(), routes(), models and read-only on ${P.label}`, async () => {
    const from = fs.statSync(LOG).size
    const script = path.join(APP, 'tinker-check.js')
    fs.writeFileSync(
      script,
      `const user = await User.create({ name: 'Tinker', email: 'tinker.' + Date.now() + '@example.com', password: 'x' })
const post = await Post.create({ title: 'From Tinker', body: 'Hi', user_id: user.id })
const found = await Post.with('user').where('id', post.id).first()
const { status, data } = await request('GET', '/api/posts', { as: user })
console.log('CHECK ' + JSON.stringify([found.title, found.user.name, status, data.some((p) => p.id === post.id)]))
await routes()
await User.destroy(user.id)
`,
    )
    try {
      check((await run(process.execPath, [CLI, 'migrate'])) === 0, `tylix migrate failed (see ${LOG})`)
      check((await run(process.execPath, [CLI, 'tinker', '--file', 'tinker-check.js'])) === 0, `tinker --file failed (see ${LOG})`)
      const output = fs.readFileSync(LOG).subarray(from).toString()
      check(output.includes('CHECK ["From Tinker","Tinker",200,true]'), `tinker printed something else (see ${LOG})`)
      check(/GET +\/api\/hello/.test(output), 'routes() lacks GET /api/hello')
      for (const code of ["Post.create({ title: 'no' })", "request('POST', '/api/posts', { body: {} })"]) {
        check((await run(process.execPath, [CLI, 'tinker', '--read-only', '--eval', code])) !== 0, `--read-only allowed ${code}`)
      }
    } finally {
      fs.rmSync(script, { force: true })
    }
  })

  // Production: one binary with the pages inside.
  await report.step('tylix build: pages, then the release binary', async () => {
    const code = await run(process.execPath, [CLI, 'build'])
    check(code === 0, `tylix build failed (see ${LOG})`)
    check(fs.existsSync(P.releaseBinary()), 'no release binary')
  })

  const prodPort = await freePort()
  // Passkeys belong to APP_URL's address, and need a host name.
  server = serve(['start', '--port', String(prodPort)], { env: { APP_URL: `http://localhost:${prodPort}` } })
  const prod = `http://127.0.0.1:${prodPort}`
  await report.step('tylix start runs the binary', async () => {
    await waitUntilUp(prod, server, 'tylix start')
    check(server.output.includes(`Tylix (${P.label}) production server`), `not the ${P.label} server`)
  })
  await report.step('production: pages and files come from the binary', async () => {
    const home = await request(prod, '/', { headers: { accept: 'text/html' } })
    check(home.status === 200 && home.text.startsWith('<!DOCTYPE html>'), `home ${home.status}`)
    const css = await request(prod, '/tailwind.css')
    check(css.status === 200 && css.headers.get('content-type') === 'text/css', `tailwind.css ${css.status}`)
    const missing = await request(prod, '/no/such/page', { headers: { accept: 'text/html', 'sec-fetch-dest': 'document' } })
    check(missing.status === 404 && missing.text.includes('<!DOCTYPE html>'), `404 ${missing.status}`)
    const hello = await request(prod, '/api/hello')
    check(hello.json?.message === HELLO, `hello ${hello.text}`)
  })
  const prodJar = await accountFlow(report, prod, server, 'production')
  if (P.generators) await featureFlow(report, prod, prodJar, 'production')
  await stop(server)
  server = null

  // Development: Node pages, the API proxied to the backend's build.
  const devPort = await freePort()
  server = serve(['dev', '--port', String(devPort)], { env: { TYLIX_DEV_RESTART: 'false' } })
  const dev = `http://127.0.0.1:${devPort}`
  await report.step(`tylix dev builds and proxies the ${P.label} backend`, async () => {
    await waitUntilUp(dev, server, 'tylix dev')
    check(server.output.includes(`${P.label} backend ready`), `no "${P.label} backend ready" line`)
    const hello = await request(dev, '/api/hello')
    check(hello.json?.message === HELLO, `hello ${hello.status} ${hello.text}`)
    const home = await request(dev, '/', { headers: { accept: 'text/html' } })
    check(home.status === 200 && home.text.includes('<!DOCTYPE html>'), `home ${home.status}`)
  })
  await accountFlow(report, dev, server, 'development')

  const routesFile = path.join(APP, P.helloFile)
  const original = fs.readFileSync(routesFile, 'utf8')
  try {
    await report.step(`a saved ${path.extname(P.helloFile)} file rebuilds and restarts the backend`, async () => {
      fs.writeFileSync(routesFile, P.rename(original))
      await waitFor(async () => (await request(dev, '/api/hello')).json?.message === `Hello again from ${P.label}`, { timeout: 300000, interval: 500, what: 'the new /api/hello' })
    })
    await report.step('a compile error is reported, then fixed', async () => {
      fs.writeFileSync(routesFile, P.breakIt(original))
      await waitFor(async () => (await request(dev, '/api/hello')).status === 502, { timeout: 300000, interval: 500, what: 'the compile error' })
      const broken = await request(dev, '/api/hello')
      check(/not_a_function/.test(broken.json?.details ?? ''), `details ${broken.text.slice(0, 300)}`)
      // Pages show the dev error page with the source file and the error.
      const page = await request(dev, '/', { headers: { accept: 'text/html' } })
      check(page.status === 500, `page while broken: ${page.status}`)
      check(P.errorFile.test(page.text) && /not_a_function/.test(page.text), `page while broken: ${page.text.slice(0, 300)}`)
      fs.writeFileSync(routesFile, original)
      await waitFor(async () => (await request(dev, '/api/hello')).json?.message === HELLO, { timeout: 300000, interval: 500, what: 'the fixed /api/hello' })
      const fixed = await request(dev, '/', { headers: { accept: 'text/html' } })
      check(fixed.status === 200, `page once fixed: ${fixed.status}`)
    })
  } finally {
    fs.writeFileSync(routesFile, original)
  }
} catch (err) {
  await report.step('unexpected error', () => {
    throw err
  })
} finally {
  await stop(server)
  await sleep(100)
}
await report.step('stopping tylix dev stops the backend too', async () => {
  const left = leftoverBackends()
  for (const pid of left) process.kill(pid)
  check(left.length === 0, `still running after the stop: pid ${left.join(', ')}`)
})
report.print()
console.log(`Log: ${LOG}`)
process.exit(report.failed ? 1 : 0)
