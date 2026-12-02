// The Rust backend (backend: 'rust' in tylix.config; rfcs/0001-rust-backend.md).
//
// The app's API lives in backend/, a Cargo crate built on the `tylix`
// crate. The Node CLI keeps doing what it does for every app (pages, the
// compiler, Tailwind, HMR, migrations) and:
//
//   tylix dev         builds backend/ with cargo, runs the binary on a
//                     private port and proxies the API to it; rebuilds and
//                     restarts it when a .rs file is saved, then reloads
//                     the browser. A compile error is shown in the terminal
//                     and answers every API request until it is fixed.
//   tylix build       compiles the pages, then `cargo build --release`,
//                     which embeds them and public/ in the binary.
//   tylix start       runs that binary.
//   routes:types      asks the binary for its routes and their types
//                     (TYLIX_DESCRIBE=1) for app/types/api.d.ts.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, watch } from 'node:fs'
import fs from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

export const RUST_DIR = 'backend'

export function rustManifest(baseDir) {
  return path.join(baseDir, RUST_DIR, 'Cargo.toml')
}

export function hasRustBackend(baseDir) {
  return existsSync(rustManifest(baseDir))
}

// cargo from PATH, else rustup's default location.
export function cargoCommand() {
  const found = spawnSync('cargo', ['--version'], { stdio: 'ignore' })
  if (found.status === 0) return 'cargo'
  const home = path.join(os.homedir(), '.cargo', 'bin', process.platform === 'win32' ? 'cargo.exe' : 'cargo')
  if (existsSync(home)) return home
  throw new Error('backend: "rust" needs Rust and cargo. Install them from https://rustup.rs, then run this again.')
}

// The binary's name: the [package] name in backend/Cargo.toml.
export async function crateName(baseDir) {
  const text = await fs.readFile(rustManifest(baseDir), 'utf8')
  const section = /^\[package\]([\s\S]*?)(^\[|(?![\s\S]))/m.exec(text)?.[1] ?? ''
  const name = /^\s*name\s*=\s*"([^"]+)"/m.exec(section)?.[1]
  if (!name) throw new Error(`${RUST_DIR}/Cargo.toml has no [package] name.`)
  return name
}

// Where cargo puts the binary: backend/target, or CARGO_TARGET_DIR
// (relative to the app folder, where cargo runs).
export async function binaryPath(baseDir, { release = false } = {}) {
  const exe = process.platform === 'win32' ? '.exe' : ''
  const target = process.env.CARGO_TARGET_DIR ? path.resolve(baseDir, process.env.CARGO_TARGET_DIR) : path.join(baseDir, RUST_DIR, 'target')
  return path.join(target, release ? 'release' : 'debug', `${await crateName(baseDir)}${exe}`)
}

// Runs cargo build. Resolves { ok, output } (output: what cargo printed).
export function cargoBuild(baseDir, { release = false, onLine, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    let cargo
    try {
      cargo = cargoCommand()
    } catch (err) {
      return reject(err)
    }
    const args = ['build', '--manifest-path', rustManifest(baseDir), '--color', 'never']
    if (release) args.push('--release')
    const child = spawn(cargo, args, {
      cwd: baseDir,
      env: { ...process.env, TYLIX_APP_DIR: baseDir, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    const take = (chunk) => {
      const text = chunk.toString()
      output += text
      if (onLine) for (const line of text.split('\n')) if (line.trim()) onLine(line)
    }
    child.stdout.on('data', take)
    child.stderr.on('data', take)
    child.on('error', reject)
    child.on('close', (code) => resolve({ ok: code === 0, output }))
  })
}

// The compiler's errors, without the "Compiling ..." progress lines.
export function compileErrors(output) {
  const lines = output.split('\n')
  const start = lines.findIndex((l) => /^error(\[E\d+\])?:/.test(l))
  return (start === -1 ? lines : lines.slice(start)).join('\n').trim()
}

// What the binary says about its routes (TYLIX_DESCRIBE=1).
export async function describeRust(baseDir, { release = false } = {}) {
  const bin = await binaryPath(baseDir, { release })
  const result = spawnSync(bin, [], {
    cwd: baseDir,
    env: { ...process.env, TYLIX_DESCRIBE: '1' },
    encoding: 'utf8',
    timeout: 30000,
  })
  if (result.status !== 0) throw new Error(`${path.relative(baseDir, bin)} failed to describe its routes:\n${result.stderr}`)
  const line = result.stdout.trim().split('\n').pop()
  const description = JSON.parse(line)
  if (description?.version !== 1 || !Array.isArray(description.routes)) {
    throw new Error(`${path.relative(baseDir, bin)} printed an unexpected route description.`)
  }
  return description
}

// The routes of a description, as createApp's route recorder lists them.
export function rustRoutes(description) {
  return description.routes.map((r) => ({
    method: r.method,
    pattern: r.pattern,
    source: 'rust',
    auth: Boolean(r.auth),
    body: r.body ?? undefined,
    response: r.response ?? undefined,
  }))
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

function waitForHealth(port, child, timeoutMs = 30000) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const attempt = () => {
      if (child.exitCode !== null) return reject(new Error(`the Rust backend exited with code ${child.exitCode}`))
      const req = http.get({ host: '127.0.0.1', port, path: '/health', agent: false }, (res) => {
        res.resume()
        if (res.statusCode === 200) resolve()
        else retry()
      })
      req.on('error', retry)
    }
    const retry = () => {
      if (Date.now() - started > timeoutMs) reject(new Error('the Rust backend did not start within 30 s'))
      else setTimeout(attempt, 100)
    }
    attempt()
  })
}

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer'])

// Builds, runs and watches backend/ for `tylix dev`.
//   const rust = createRustSupervisor(baseDir)
//   await rust.start()          first build (resolves even when it fails)
//   rust.routes                 the routes of the running binary
//   rust.forward(req, res)      proxies one request
export function createRustSupervisor(baseDir, { log = console.log } = {}) {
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
    const result = await cargoBuild(baseDir)
    if (closed) return
    if (!result.ok) {
      await stopChild()
      state = { status: 'failed', error: compileErrors(result.output) }
      log(`\n  ✘ The Rust backend failed to compile:\n\n${state.error.replace(/^/gm, '    ')}\n`)
      return
    }
    try {
      description = await describeRust(baseDir)
      await stopChild()
      port = await freePort()
      const bin = await binaryPath(baseDir)
      const current = spawn(bin, [], {
        cwd: baseDir,
        env: { ...process.env, PORT: String(port), AUTO_PORT: 'false', TYLIX_DEV: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      child = current
      const relay = (chunk) => {
        for (const line of chunk.toString().split('\n')) if (line.trim() && !/listening on/.test(line)) log(`  [rust] ${line}`)
      }
      current.stdout.on('data', relay)
      current.stderr.on('data', relay)
      current.on('exit', (code, signal) => {
        if (child !== current || closed) return
        child = null
        state = { status: 'failed', error: `The Rust backend exited (${signal ?? `code ${code}`}). Save a .rs file to restart it.` }
        log(`  ✘ ${state.error}`)
      })
      await waitForHealth(port, current)
      state = { status: 'ready', error: null }
      log(`  ✔ Rust backend ready in ${Math.round(performance.now() - started)}ms (${description.routes.length} routes)`)
    } catch (err) {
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

  function watchSources() {
    const dir = path.join(baseDir, RUST_DIR)
    let timer = null
    watcher = watch(dir, { recursive: true }, (_event, file) => {
      if (!file) return
      const rel = String(file)
      if (rel.startsWith('target') || !(rel.endsWith('.rs') || rel === 'Cargo.toml' || rel.endsWith('.toml'))) return
      clearTimeout(timer)
      timer = setTimeout(() => {
        log(`  ↻ ${path.join(RUST_DIR, rel)} changed, rebuilding the Rust backend...`)
        rebuild().then(() => onRestarted(state))
      }, 150)
    })
  }

  // Waits for a build in progress; then the running binary's port, or
  // the reason there is none.
  async function target() {
    if (building) await building
    return state.status === 'ready' ? { port } : { error: state.error ?? 'The Rust backend is not running.' }
  }

  function sendProblem(req, res, error, renderStatusPage) {
    const accept = String(req.headers?.accept ?? '')
    const html = req.method === 'GET' && (req.headers?.['sec-fetch-dest'] === 'document' || (!String(req.url).startsWith('/api/') && accept.includes('text/html')))
    res.status(502)
    if (html && renderStatusPage && typeof res.writeHead === 'function') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.end(renderStatusPage({ tone: 'error', code: '502', title: 'The Rust backend is not running', message: error }))
      return
    }
    res.json({ error: 'The Rust backend is not running.', details: error })
  }

  // Proxies a request. `body` is what Node already read (a matched
  // route); without it the request stream itself is sent on.
  async function forward(req, res, { body, renderStatusPage } = {}) {
    const found = await target()
    if (found.error) return sendProblem(req, res, found.error, renderStatusPage)
    const headers = { ...req.headers }
    for (const name of Object.keys(headers)) if (HOP_BY_HOP.has(name.toLowerCase())) delete headers[name]
    const requestId = res.getHeader?.('x-request-id')
    if (requestId) headers['x-request-id'] = String(requestId)
    let payload = null
    if (body !== undefined) {
      payload = Buffer.from(body ?? '', 'utf8')
      delete headers['content-length']
      if (payload.length > 0 || !['GET', 'HEAD'].includes(req.method)) headers['content-length'] = String(payload.length)
    }
    return new Promise((resolve) => {
      const upstream = http.request(
        { host: '127.0.0.1', port: found.port, method: req.method, path: req.url, headers, agent: false },
        (response) => {
          const chunks = []
          response.on('data', (c) => chunks.push(c))
          response.on('end', () => {
            const buffer = Buffer.concat(chunks)
            const real = typeof res.writeHead === 'function'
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
        sendProblem(req, res, err.message, renderStatusPage)
        resolve()
      })
      if (payload) upstream.end(payload)
      else if (typeof req.pipe === 'function' && !['GET', 'HEAD'].includes(req.method)) req.pipe(upstream)
      else upstream.end()
    })
  }

  return {
    get routes() {
      return rustRoutes(description)
    },
    get description() {
      return description
    },
    get state() {
      return state
    },
    async start() {
      await rebuild()
      watchSources()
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

// For `tylix build`: the routes the Node app has that the Rust binary
// doesn't, which won't exist in production.
export function missingFromRust(nodeRoutes, rust) {
  const have = new Set(rust.map((r) => `${r.method} ${r.pattern}`))
  return nodeRoutes.filter((r) => r.pattern.startsWith('/api/') && !r.pattern.startsWith('/api/_tylix/') && !have.has(`${r.method} ${r.pattern}`))
}
