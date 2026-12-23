// What every compiled backend (Rust, Go, Java) shares in the CLI
// (rfcs/0002-go-and-java-backends.md, step B0). Each takes a driver from
// index.js; nothing here names a language.
//
//   tylix dev         builds the backend, runs the binary on a private port
//                     and proxies the API to it; rebuilds and restarts it
//                     when a source file is saved, then reloads the browser.
//                     A compile error is shown in the terminal, on every page
//                     (the dev error page, with the file and line) and
//                     answers every API request until fixed.
//   tylix build       compiles the pages, then the release build, which
//                     embeds them and public/ in the binary.
//   tylix start       runs that binary.
//   routes:types      asks the binary for its routes and their types
//                     (TYLIX_DESCRIBE=1) for app/types/api.d.ts.
//   db:seed, queue:work, schedule:work, channels:work
//                     run `<binary> <command>` (contract/describe).

import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { HttpError, buildBackendDebugPayload, renderDebugPage } from '@tylix/core'
import { detectLanguage, loadConfig, loadEnv } from '@tylix/shared'
import { watchDirectoryTree } from '../../hotReload.js'
import { readUserConfig, writeBackendConfig } from '../backendConfig.js'
import { backendDriver } from './index.js'

// The document worker this CLI ships (renderer/worker.mjs; BACKENDS.md §3,
// D1). A binary renders PDFs and workbooks through it, with this Node.
export const DOCUMENT_WORKER = fileURLToPath(new URL('../../../renderer/worker.mjs', import.meta.url))

// The render worker this CLI ships (contract/frontend/render.md, rfcs/0003
// F3): a binary server-renders a hosted frontend's pages through it.
export const SSR_WORKER = fileURLToPath(new URL('../../frontend/renderWorker.js', import.meta.url))

// The page render worker (contract/pages/render.md): a binary server-renders
// native .tyx pages (`ssr: true`) through it.
export const PAGE_SSR_WORKER = fileURLToPath(new URL('../pageRenderWorker.js', import.meta.url))

// The environment a backend binary runs with: the caller's, plus where the
// document and render workers and Node are (unless already set), plus `extra`.
export function binaryEnv(extra = {}) {
  return {
    TYLIX_RENDERER: DOCUMENT_WORKER,
    TYLIX_SSR_WORKER: SSR_WORKER,
    TYLIX_PAGE_SSR_WORKER: PAGE_SSR_WORKER,
    TYLIX_NODE: process.execPath,
    ...process.env,
    ...extra,
  }
}

// Writes .tylix/config.json (tylix.config for the binary; see
// backendConfig.js). Runs before every build, so a release build embeds
// the current settings and a dev rebuild picks up an edited config file.
export async function prepareBackendConfig(baseDir) {
  const language = await detectLanguage(baseDir)
  return writeBackendConfig(baseDir, await readUserConfig(baseDir, language))
}

// Builds the backend. Resolves { ok, output, diagnostics }.
export async function buildBackend(driver, baseDir, options = {}) {
  await prepareBackendConfig(baseDir)
  return driver.build(baseDir, options)
}

// The driver of an app whose tylix.config picks a compiled backend and
// whose backend folder exists; null for a Node app. `config` is read when
// not given.
export async function appBackend(baseDir, config = null) {
  config ??= await loadConfig(baseDir, await detectLanguage(baseDir))
  const driver = backendDriver(config.backend)
  return driver?.present(baseDir) ? driver : null
}

// Every description a binary prints (TYLIX_DESCRIBE=1) is checked against
// contract/describe/schema.json's required shape before anything uses it.
export function parseDescription(stdout, who = 'The backend') {
  const line = String(stdout).trim().split('\n').pop()
  let description
  try {
    description = JSON.parse(line)
  } catch {
    throw new Error(`${who} printed no route description (TYLIX_DESCRIBE=1).`)
  }
  if (description?.version !== 1 || !Array.isArray(description.routes)) {
    throw new Error(`${who} printed an unexpected route description.`)
  }
  return description
}

// What the binary says about its routes, jobs, seeders, schedule and
// channels (TYLIX_DESCRIBE=1).
export async function describeBackend(driver, baseDir, { release = false } = {}) {
  const bin = await driver.binary(baseDir, { release })
  const result = spawnSync(bin, [], {
    cwd: baseDir,
    env: { ...process.env, TYLIX_DESCRIBE: '1' },
    encoding: 'utf8',
    timeout: 30000,
  })
  const who = path.relative(baseDir, bin)
  if (result.status !== 0) throw new Error(`${who} failed to describe its routes:\n${result.stderr}`)
  return parseDescription(result.stdout, who)
}

// The routes of a description, as createApp's route recorder lists them.
export function describedRoutes(driver, description) {
  return description.routes.map((r) => ({
    method: r.method,
    pattern: r.pattern,
    source: driver.name,
    auth: Boolean(r.auth),
    permissions: r.permission ? r.permission.split(' + ') : [],
    upload: r.upload ?? undefined,
    body: r.body ?? undefined,
    response: r.response ?? undefined,
    validation: r.validation ?? undefined,
  }))
}

// For `tylix build`: the routes the Node app has that the binary doesn't,
// which won't exist in production.
export function missingFromBackend(nodeRoutes, routes) {
  const have = new Set(routes.map((r) => `${r.method} ${r.pattern}`))
  return nodeRoutes.filter((r) => r.pattern.startsWith('/api/') && !r.pattern.startsWith('/api/_tylix/') && !have.has(`${r.method} ${r.pattern}`))
}

// Production for a worker: NODE_ENV or APP_ENV is "production", in the
// environment or in .env. A worker started by supervisor or systemd often
// has no NODE_ENV of its own; without reading .env it would compile a debug
// build on the server instead of running the release binary.
export async function isProductionWorker(baseDir) {
  await loadEnv(baseDir)
  return process.env.NODE_ENV === 'production' || process.env.APP_ENV === 'production'
}

// The binary a worker command runs: the release build in production
// (`tylix build` made it), else a fresh debug build.
export async function workerBinary(driver, baseDir, { production } = {}) {
  if (production === undefined) production = await isProductionWorker(baseDir)
  if (production) {
    const bin = await driver.binary(baseDir, { release: true })
    if (!existsSync(bin)) throw new Error(`${path.relative(baseDir, bin)} doesn't exist yet. Run "tylix build" first.`)
    return { bin, release: true }
  }
  console.log(`Building the ${driver.label} backend (${driver.buildCommand})...`)
  const result = await buildBackend(driver, baseDir)
  if (!result.ok) throw new Error(`The ${driver.label} backend failed to compile:\n\n${driver.compileErrors(result.output)}`)
  return { bin: await driver.binary(baseDir), release: false }
}

// For an app with a compiled backend: its driver, the binary a command runs
// and what it registers (TYLIX_DESCRIBE=1: jobs, channels, seeders,
// schedule). Null for a Node app.
export async function backendApp(baseDir, config = null) {
  const driver = await appBackend(baseDir, config)
  if (!driver) return null
  const { bin, release } = await workerBinary(driver, baseDir)
  return { driver, bin, release, description: await describeBackend(driver, baseDir, { release }) }
}

// Runs `<binary> <command>` in this terminal: signals are passed on and the
// promise resolves with its exit code.
export function runBinary(baseDir, bin, args) {
  const child = spawn(bin, args, { cwd: baseDir, env: binaryEnv(), stdio: 'inherit' })
  const forward = (signal) => child.kill(signal)
  process.on('SIGINT', forward)
  process.on('SIGTERM', forward)
  return new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      process.off('SIGINT', forward)
      process.off('SIGTERM', forward)
      resolve(code ?? (signal ? 1 : 0))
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

function waitForHealth(driver, port, child, timeoutMs = 30000) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const attempt = () => {
      if (child.exitCode !== null) return reject(new Error(`the ${driver.label} backend exited with code ${child.exitCode}`))
      const req = http.get({ host: '127.0.0.1', port, path: '/health', agent: false }, (res) => {
        res.resume()
        if (res.statusCode === 200) resolve()
        else retry()
      })
      req.on('error', retry)
    }
    const retry = () => {
      if (Date.now() - started > timeoutMs) reject(new Error(`the ${driver.label} backend did not start within ${timeoutMs / 1000} s`))
      else setTimeout(attempt, 100)
    }
    attempt()
  })
}

// The server leaves a multipart body unread on routes with this middleware
// (upload() in @tylix/core): the binary reads the files, not Node.
const UPLOAD_MARK = Symbol.for('tylix.upload')
export const leaveFiles = Object.assign((req, res, next) => next(), { [UPLOAD_MARK]: true })

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer'])

// A browser loading a page, not a script calling the API.
function isPageRequest(req) {
  const accept = String(req.headers?.accept ?? '')
  return (
    req.method === 'GET' &&
    (req.headers?.['sec-fetch-mode'] === 'navigate' ||
      req.headers?.['sec-fetch-dest'] === 'document' ||
      (!String(req.url).startsWith('/api/') && accept.includes('text/html')))
  )
}

// Headers of the binary's error response that the dev server sets itself.
const OWN_HEADERS = new Set(['content-type', 'content-length', 'content-encoding', 'date', 'cache-control', 'x-request-id'])

// The binary's JSON error ({"error": ...}) as the HttpError abort() throws:
// its status, its message (shown for 4xx, as the binary would), and
// headers such as Retry-After.
// A crash the binary answered with APP_DEBUG's `debug` payload (where it
// happened: crates/tylix-http src/trace.rs, go/tylix/debugtrace.go), made
// whole for the debug page and the overlay; null for any other answer.
export function backendDebug(response, buffer, req, baseDir) {
  if (response.statusCode < 500 || !String(response.headers['content-type'] ?? '').includes('json')) return null
  try {
    const body = JSON.parse(buffer.toString('utf8'))
    if (!body || typeof body.debug !== 'object' || !body.debug) return null
    return { body, debug: buildBackendDebugPayload(body.debug, req, { baseDir }) }
  } catch {
    return null
  }
}

export function backendHttpError(response, buffer) {
  let message
  try {
    const body = JSON.parse(buffer.toString('utf8'))
    if (typeof body?.error === 'string') message = body.error
  } catch {
    // Not JSON: the status alone.
  }
  const headers = {}
  for (const [name, value] of Object.entries(response.headers)) {
    if (!HOP_BY_HOP.has(name) && !OWN_HEADERS.has(name)) headers[name] = value
  }
  return new HttpError(response.statusCode, message, { headers })
}

// Builds, runs and watches the backend for `tylix dev` and `tylix tinker`.
//   const backend = createBackendSupervisor(driver, baseDir)
//   await backend.start()          first build (resolves even when it fails)
//   backend.routes                 the routes of the running binary
//   backend.forward(req, res)      proxies one request
export function createBackendSupervisor(driver, baseDir, { log = console.log } = {}) {
  const { label } = driver
  const listeners = new Set()
  const onRestarted = (current) => {
    for (const fn of listeners) {
      try {
        fn(current)
      } catch (err) {
        log(`  ✘ ${err.message}`)
      }
    }
  }
  let child = null
  let port = null
  let state = { status: 'idle', error: null }
  let description = { routes: [], definitions: [] }
  let building = null
  let rebuildQueued = false
  let closed = false
  let watcher = null

  function stopChild() {
    const current = child
    child = null
    if (!current || current.exitCode !== null) return Promise.resolve()
    return new Promise((resolve) => {
      const force = setTimeout(() => current.kill('SIGKILL'), 3000)
      current.once('exit', () => {
        clearTimeout(force)
        resolve()
      })
      current.kill('SIGTERM')
    })
  }

  async function buildAndRun() {
    state = { status: 'building', error: null }
    const started = performance.now()
    const result = await buildBackend(driver, baseDir)
    if (closed) return
    if (!result.ok) {
      await stopChild()
      state = { status: 'failed', error: driver.compileErrors(result.output), diagnostics: result.diagnostics ?? [], baseDir }
      log(`\n  ✘ The ${label} backend failed to compile:\n\n${state.error.replace(/^/gm, '    ')}\n`)
      return
    }
    try {
      description = await describeBackend(driver, baseDir)
      await stopChild()
      port = await freePort()
      const bin = await driver.binary(baseDir)
      // Closed while this waited: nobody would stop what starts now.
      if (closed) return
      const current = spawn(bin, [], {
        cwd: baseDir,
        env: binaryEnv({ PORT: String(port), AUTO_PORT: 'false', TYLIX_DEV: '1' }),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      child = current
      const relay = (chunk) => {
        for (const line of chunk.toString().split('\n')) if (line.trim() && !/listening on/.test(line)) log(`  [${driver.name}] ${line}`)
      }
      current.stdout.on('data', relay)
      current.stderr.on('data', relay)
      current.on('exit', (code, signal) => {
        if (child !== current || closed) return
        child = null
        state = { status: 'failed', error: `The ${label} backend exited (${signal ?? `code ${code}`}). Save a source file to restart it.` }
        log(`  ✘ ${state.error}`)
      })
      await waitForHealth(driver, port, current)
      state = { status: 'ready', error: null }
      log(`  ✔ ${label} backend ready in ${Math.round(performance.now() - started)}ms (${description.routes.length} routes)`)
    } catch (err) {
      if (closed) return
      await stopChild()
      state = { status: 'failed', error: err.message }
      log(`  ✘ ${err.message}`)
    }
  }

  function rebuild() {
    if (building) {
      rebuildQueued = true
      return building
    }
    building = buildAndRun().finally(() => {
      building = null
      if (rebuildQueued && !closed) {
        rebuildQueued = false
        rebuild().then(() => onRestarted(state))
      }
    })
    return building
  }

  // Not fs.watch({ recursive: true }): on Linux that watches the build output
  // as well, thousands of folders, and stops the dev server when the system
  // allows no more.
  function watchSources() {
    const folder = driver.dir(baseDir)
    const root = path.join(baseDir, folder)
    watcher = watchDirectoryTree(
      root,
      (_last, files) => {
        const rel = files.map((file) => path.relative(root, file)).filter((file) => driver.watches(file))
        if (rel.length === 0) return
        log(`  ↻ ${path.join(folder, rel.at(-1))} changed, rebuilding the ${label} backend...`)
        rebuild().then(() => onRestarted(state))
      },
      { log: false, ignore: new Set(['node_modules']), ignorePaths: [path.join(root, driver.outputDir)] },
    )
  }

  // Waits for a build in progress; then the running binary's port, or
  // the reason there is none.
  async function target() {
    if (building) await building
    return state.status === 'ready' ? { port } : { error: state.error ?? `The ${label} backend is not running.` }
  }

  function sendProblem(req, res, error, renderStatusPage) {
    res.status(502)
    if (isPageRequest(req) && renderStatusPage && typeof res.writeHead === 'function') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.end(renderStatusPage({ tone: 'error', code: '502', title: `The ${label} backend is not running`, message: error }))
      return
    }
    res.json({ error: `The ${label} backend is not running.`, details: error })
  }

  // Proxies a request. `body` is what Node already read (a matched
  // route); without it the request stream itself is sent on.
  async function forward(req, res, { body, renderStatusPage } = {}) {
    const found = await target()
    if (found.error) return sendProblem(req, res, found.error, renderStatusPage)
    const headers = { ...req.headers }
    for (const name of Object.keys(headers)) if (HOP_BY_HOP.has(name.toLowerCase())) delete headers[name]
    // Plain answers over loopback, so a crash's debug payload can be read
    // (and completed) here.
    delete headers['accept-encoding']
    // A browser asking for one of the backend's pages (a route outside
    // /api/): the binary answers it as JSON, and an error status is raised
    // here as an HttpError, as abort() in a Node route would be. The dev
    // server then renders the app's own error page (a hosted frontend's
    // document with the error); the binary only has the app's pages in
    // production. /api/ routes keep answering browsers themselves (the
    // email verification page, OAuth redirects).
    const page = isPageRequest(req) && typeof res.writeHead === 'function' && !String(req.url).startsWith('/api/')
    if (page) {
      // Sec-Fetch-Dest: document alone makes a binary answer with a page.
      headers.accept = 'application/json'
      for (const name of ['sec-fetch-mode', 'sec-fetch-dest', 'sec-fetch-user']) delete headers[name]
    }
    const requestId = res.getHeader?.('x-request-id')
    if (requestId) headers['x-request-id'] = String(requestId)
    let payload = null
    const files = req[UPLOAD_MARK]
    if (body !== undefined && !files) {
      payload = Buffer.from(body ?? '', 'utf8')
      delete headers['content-length']
      if (payload.length > 0 || !['GET', 'HEAD'].includes(req.method)) headers['content-length'] = String(payload.length)
    }
    return new Promise((resolve, reject) => {
      let answered = false
      const upstream = http.request(
        { host: '127.0.0.1', port: found.port, method: req.method, path: req.url, headers, agent: false },
        (response) => {
          const chunks = []
          answered = true
          response.on('error', (err) => {
            sendProblem(req, res, err.message, renderStatusPage)
            resolve()
          })
          response.on('data', (c) => chunks.push(c))
          response.on('end', () => {
            let buffer = Buffer.concat(chunks)
            const crash = backendDebug(response, buffer, req, baseDir)
            // A browser opening a page that crashed: the debug page, with
            // the file, the code and the stack, as for a Node route.
            if (crash && (page || isPageRequest(req)) && typeof res.writeHead === 'function') {
              res.statusCode = crash.debug.status
              res.setHeader('Content-Type', 'text/html; charset=utf-8')
              res.setHeader('Cache-Control', 'no-store')
              res.end(renderDebugPage(crash.debug))
              resolve()
              return
            }
            if (page && response.statusCode >= 400) {
              reject(backendHttpError(response, buffer))
              return
            }
            // An API call: the same payload, with the code, for useApi.
            if (crash) buffer = Buffer.from(JSON.stringify({ ...crash.body, debug: crash.debug }))
            const real = typeof res.writeHead === 'function'
            if (files && req.complete) res.shouldKeepAlive = files.keepAlive
            res.status?.(response.statusCode)
            res.statusCode = response.statusCode
            for (const [name, value] of Object.entries(response.headers)) {
              if (HOP_BY_HOP.has(name) || name === 'content-length') continue
              if (!real && name === 'content-type') continue
              res.setHeader(name, value)
            }
            if (real) res.end(buffer)
            else {
              // An in-process request (SSR loading /api/me): hand back data.
              let data = null
              try {
                data = buffer.length ? JSON.parse(buffer.toString('utf8')) : null
              } catch {
                data = buffer.toString('utf8')
              }
              res.json(data)
            }
            resolve()
          })
        },
      )
      upstream.on('error', (err) => {
        // It may answer (a 401, a 413) and close before it has all the files.
        if (answered) return
        sendProblem(req, res, err.message, renderStatusPage)
        resolve()
      })
      if (files) req.on('close', () => req.complete || upstream.destroy())
      if (payload) upstream.end(payload)
      else if (typeof req.pipe === 'function' && !['GET', 'HEAD'].includes(req.method)) req.pipe(upstream)
      else upstream.end()
    })
  }

  return {
    driver,
    get routes() {
      return describedRoutes(driver, description)
    },
    get description() {
      return description
    },
    get state() {
      return state
    },
    async start() {
      await rebuild()
      if (!closed) watchSources()
    },
    forward,
    /** Called after every rebuild (with the new state), for a browser reload. */
    onRestarted(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    async close() {
      closed = true
      watcher?.close()
      await stopChild()
    },
  }
}
