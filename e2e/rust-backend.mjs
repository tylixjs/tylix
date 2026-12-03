// Scaffold-and-run for the Rust backend (rfcs/0001-rust-backend.md, R4):
// `create-tylix --backend rust` from this checkout, then the app must work
// in development (tylix dev: Node pages, the API proxied to cargo's build,
// rebuilt on save, compile errors reported) and in production (tylix build
// makes one binary with the pages inside; tylix start runs it), with the
// typed client generated from the Rust routes.
//
//   node e2e/rust-backend.mjs            scaffold fresh, run every check
//   node e2e/rust-backend.mjs --reuse    keep the app from an earlier run
//
// The app goes in $TYLIX_E2E_DIR (default ~/.cache/tylix-e2e: npm install
// needs real disk). Cargo builds share $CARGO_TARGET_DIR (default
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
const NAME = 'rust-app'
const APP = path.join(WORK, NAME)
const CLI = path.join(ROOT, 'packages', 'cli', 'src', 'index.js')
const LOG = path.join(WORK, `${NAME}.log`)
const CARGO_TARGET_DIR = process.env.CARGO_TARGET_DIR ?? path.join(WORK, 'rust-target')
const reuse = process.argv.includes('--reuse')
const cargoBin = path.join(os.homedir(), '.cargo', 'bin')
const ENV = { CARGO_TARGET_DIR, PATH: `${process.env.PATH}:${cargoBin}`, TYLIX_LOCAL: '1' }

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
    const created = await request(base, '/api/posts', { method: 'POST', body: { title: `From ${label}`, body: 'Written through the Rust API.' }, jar })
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
}

const report = createReport('Rust backend: scaffold and run (e2e/rust-backend.mjs)')
let server = null
try {
  if (!reuse || !fs.existsSync(APP)) {
    fs.rmSync(APP, { recursive: true, force: true })
    fs.writeFileSync(LOG, '')
    await report.step('create-tylix --backend rust', async () => {
      const code = await run(process.execPath, [path.join(ROOT, 'packages', 'create-tylix', 'src', 'index.js'), NAME, '--yes', '--backend', 'rust', '--language', 'ts', '--styling', 'tailwind', '--no-git'], { cwd: WORK })
      check(code === 0, `scaffolding failed (see ${LOG})`)
    })
  }

  await report.step('the project is set up for Rust', async () => {
    check(/backend: "rust"/.test(fs.readFileSync(path.join(APP, 'tylix.config.ts'), 'utf8')), 'tylix.config.ts lacks backend: "rust"')
    for (const file of ['backend/Cargo.toml', 'backend/build.rs', 'backend/src/main.rs', 'backend/src/routes/posts.rs']) {
      check(fs.existsSync(path.join(APP, file)), `${file} is missing`)
    }
    check(fs.readFileSync(path.join(APP, '.gitignore'), 'utf8').includes('backend/target/'), '.gitignore lacks backend/target/')
  })

  await report.step('tylix routes:types writes the Rust routes and types', async () => {
    const code = await run(process.execPath, [CLI, 'routes:types'])
    check(code === 0, `routes:types failed (see ${LOG})`)
    const dts = fs.readFileSync(path.join(APP, 'app', 'types', 'api.d.ts'), 'utf8')
    for (const text of ['export interface Hello {', 'export interface Post {', '  cover_image: string | null', '"GET /api/hello": {', 'response: Hello', 'body: PostInput', 'response: PublicPost[]', '"POST /api/login": {']) {
      check(dts.includes(text), `api.d.ts lacks ${JSON.stringify(text)}`)
    }
  })

  // Production: one binary with the pages inside.
  await report.step('tylix build: pages, then the release binary', async () => {
    const code = await run(process.execPath, [CLI, 'build'])
    check(code === 0, `tylix build failed (see ${LOG})`)
    check(fs.existsSync(path.join(CARGO_TARGET_DIR, 'release', NAME.replace(/[^a-z0-9_-]/g, '-'))), 'no release binary')
  })

  const prodPort = await freePort()
  server = serve(['start', '--port', String(prodPort)])
  const prod = `http://127.0.0.1:${prodPort}`
  await report.step('tylix start runs the binary', async () => {
    await waitUntilUp(prod, server, 'tylix start')
    check(server.output.includes('Tylix (Rust) production server'), 'not the Rust server')
  })
  await report.step('production: pages and files come from the binary', async () => {
    const home = await request(prod, '/', { headers: { accept: 'text/html' } })
    check(home.status === 200 && home.text.startsWith('<!DOCTYPE html>'), `home ${home.status}`)
    const css = await request(prod, '/tailwind.css')
    check(css.status === 200 && css.headers.get('content-type') === 'text/css', `tailwind.css ${css.status}`)
    const missing = await request(prod, '/no/such/page', { headers: { accept: 'text/html', 'sec-fetch-dest': 'document' } })
    check(missing.status === 404 && missing.text.includes('<!DOCTYPE html>'), `404 ${missing.status}`)
    const hello = await request(prod, '/api/hello')
    check(hello.json?.message === 'Hello from Rust', `hello ${hello.text}`)
  })
  await accountFlow(report, prod, server, 'production')
  await stop(server)
  server = null

  // Development: Node pages, the API proxied to the cargo build.
  const devPort = await freePort()
  server = serve(['dev', '--port', String(devPort)], { env: { TYLIX_DEV_RESTART: 'false' } })
  const dev = `http://127.0.0.1:${devPort}`
  await report.step('tylix dev builds and proxies the Rust backend', async () => {
    await waitUntilUp(dev, server, 'tylix dev')
    check(/Rust backend ready/.test(server.output), 'no "Rust backend ready" line')
    const hello = await request(dev, '/api/hello')
    check(hello.json?.message === 'Hello from Rust', `hello ${hello.status} ${hello.text}`)
    const home = await request(dev, '/', { headers: { accept: 'text/html' } })
    check(home.status === 200 && home.text.includes('<!DOCTYPE html>'), `home ${home.status}`)
  })
  await accountFlow(report, dev, server, 'development')

  const routesFile = path.join(APP, 'backend', 'src', 'routes', 'mod.rs')
  const original = fs.readFileSync(routesFile, 'utf8')
  try {
    await report.step('a saved .rs file rebuilds and restarts the backend', async () => {
      fs.writeFileSync(routesFile, original.replace('"Hello from Rust"', '"Hello again from Rust"'))
      await waitFor(async () => (await request(dev, '/api/hello')).json?.message === 'Hello again from Rust', { timeout: 300000, interval: 500, what: 'the new /api/hello' })
    })
    await report.step('a compile error is reported, then fixed', async () => {
      fs.writeFileSync(routesFile, original.replace('"Hello from Rust".into()', 'not_a_function()'))
      await waitFor(async () => (await request(dev, '/api/hello')).status === 502, { timeout: 300000, interval: 500, what: 'the compile error' })
      const broken = await request(dev, '/api/hello')
      check(/not_a_function/.test(broken.json?.details ?? ''), `details ${broken.text.slice(0, 300)}`)
      // Pages show the dev error page with the Rust file and the error.
      const page = await request(dev, '/', { headers: { accept: 'text/html' } })
      check(page.status === 500, `page while broken: ${page.status}`)
      check(/routes[\\/]mod\.rs/.test(page.text) && /not_a_function/.test(page.text), `page while broken: ${page.text.slice(0, 300)}`)
      fs.writeFileSync(routesFile, original)
      await waitFor(async () => (await request(dev, '/api/hello')).json?.message === 'Hello from Rust', { timeout: 300000, interval: 500, what: 'the fixed /api/hello' })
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
report.print()
console.log(`Log: ${LOG}`)
process.exit(report.failed ? 1 : 0)
