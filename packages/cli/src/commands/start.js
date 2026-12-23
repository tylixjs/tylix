import cluster from 'node:cluster'
import os from 'node:os'
import {
  printBox,
  printChecklist,
  printLinkSection,
  loadEnv,
  loadConfig,
  detectLanguage,
} from '@tylix/shared'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { Server, flushTraces, startDraining } from '@tylix/core'
import { createApp } from '../server/createApp.js'
import { backendDriver } from '../server/backends/index.js'

const DRIVER_LABELS = {
  sqlite: 'SQLite',
  postgres: 'PostgreSQL',
  mysql: 'MySQL',
  mariadb: 'MariaDB',
  cockroach: 'CockroachDB',
  mongodb: 'MongoDB',
}

const RESTART_WINDOW_MS = 60_000

// How many processes to run: --workers, else WORKERS (config.server.workers).
function workerCount(flag, configured) {
  const value = flag ?? configured
  if (value === 'auto') return os.availableParallelism()
  const count = Number(value)
  if (!Number.isInteger(count) || count < 1) throw new Error(`--workers must be a whole number above 0 or "auto", got "${value}".`)
  return count
}

// The primary process with --workers: runs the workers, which share the
// port (the operating system spreads connections between them), replaces
// any that crash, and stops them all gracefully on SIGTERM.
function runPrimary(count, config) {
  console.log(`\nStarting ${count} workers (one per process, sharing port ${config.server.port})...`)
  if (config.store.driver === 'memory') {
    console.warn(
      '⚠ STORE_DRIVER=memory: each worker keeps its own rate limits and cache. Use database (default) or redis to share them.',
    )
  }
  const crashes = []
  let stopping = false
  const fork = () => cluster.fork({ TYLIX_WORKERS: String(count) })
  for (let i = 0; i < count; i++) fork()

  cluster.on('exit', (worker, code, signal) => {
    if (stopping) {
      if (Object.keys(cluster.workers).length === 0) process.exit(0)
      return
    }
    const now = Date.now()
    crashes.push(now)
    while (crashes[0] < now - RESTART_WINDOW_MS) crashes.shift()
    if (crashes.length > count * 5) {
      console.error('✘ Workers keep crashing (more than 5 each in a minute); stopping. See the errors above.')
      process.exit(1)
    }
    console.error(`Worker ${worker.process.pid} stopped (${signal ?? `exit ${code}`}); starting a replacement.`)
    // Wait longer the more crashes there have been, up to 10 seconds.
    setTimeout(fork, Math.min(250 * 2 ** (crashes.length - 1), 10_000))
  })

  const shutdown = (signal) => {
    if (stopping) process.exit(1)
    stopping = true
    console.log(`\nReceived ${signal}, stopping the workers after their open requests...`)
    for (const worker of Object.values(cluster.workers)) worker.process.kill('SIGTERM')
    setTimeout(() => {
      console.error('Shutdown timed out, exiting.')
      process.exit(1)
    }, config.server.shutdownDelayMs + config.server.shutdownTimeoutMs + 5_000).unref()
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => shutdown(signal))
}

// A compiled backend (Rust, Go, Java): the release binary `tylix build`
// made, with the pages and public/ inside it. One process (it is
// multi-threaded); signals are passed on, and its exit code is ours.
async function runCompiledBackend(baseDir, driver, { port }) {
  const bin = await driver.binary(baseDir, { release: true })
  if (!existsSync(bin)) {
    throw new Error(`${path.relative(baseDir, bin)} doesn't exist yet. Run "tylix build" first.`)
  }
  const { binaryEnv } = await import('../server/backends/compiled.js')
  const env = binaryEnv({ NODE_ENV: 'production' })
  if (port) env.PORT = String(port)
  const child = spawn(bin, [], { cwd: baseDir, env, stdio: 'inherit' })
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal))
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
}

// Production server: no file watching, no hot reload, no dev-only
// routes, generic error pages. Pages come from the bundle `tylix build`
// wrote to .tylix/pages; without one (or when the app changed since),
// each page is compiled on its first request. Expects `tylix build` and
// `tylix migrate` to have run already.
export async function start({ port, workers } = {}) {
  process.env.NODE_ENV = 'production'

  const baseDir = process.cwd()
  await loadEnv(baseDir)

  if (cluster.isPrimary) {
    let count
    try {
      const config = await loadConfig(baseDir, await detectLanguage(baseDir))
      const backend = backendDriver(config.backend)
      if (backend) return runCompiledBackend(baseDir, backend, { port })
      count = workerCount(workers, config.server.workers)
      if (count > 1) {
        if (port) config.server.port = port
        return runPrimary(count, config)
      }
    } catch (err) {
      console.error(`\n✘ Failed to start: ${err.message}\n`)
      process.exit(1)
    }
  }
  const workerTotal = Number(process.env.TYLIX_WORKERS) || 1
  // Workers print nothing but errors; the first one shows the banner.
  const showBanner = cluster.isPrimary || cluster.worker.id === 1

  let app
  try {
    app = await createApp(baseDir, { production: true })
  } catch (err) {
    console.error(`\n✘ Failed to start: ${err.message}\n`)
    process.exit(1)
  }
  const listenPort = port ?? app.config.server.port

  const settings = app.config.server
  const server = new Server(app.router, {
    notFoundHandler: app.notFoundHandler,
    trustProxy: settings.trustProxy,
    debug: app.config.app.debug,
    maxBodyBytes: settings.maxBodyBytes,
    bodyTimeoutMs: settings.bodyTimeoutMs,
    keepAliveTimeoutMs: settings.keepAliveTimeoutMs,
    maxHeaderBytes: settings.maxHeaderBytes,
    maxInFlight: settings.maxInFlight,
    shedLoopDelayMs: settings.shedLoopDelayMs,
    // Workers must all use the shared port, never move to another.
    autoPort: cluster.isPrimary ? settings.autoPort : false,
    maxPortAttempts: settings.portAttempts,
    trustedOrigins: settings.trustedOrigins,
    appUrl: app.config.app.url,
    cspMode: settings.csp.mode,
    csp: settings.csp.policy,
    cspStrict: settings.csp.strict,
    cspTrustedTypes: settings.csp.trustedTypes,
    hsts: settings.hsts,
    resourcePolicy: settings.resourcePolicy,
    // "tylix off" / "tylix on": storage/framework/maintenance.json.
    maintenance: baseDir,
    ...app.serverOptions,
  })

  const httpServer = server.listen(listenPort, (actualPort = listenPort) => {
    if (!showBanner) return
    console.log()
    printBox('Tylix Framework')
    console.log()
    printChecklist([
      `Environment  ${app.config.app.env}`,
      `Database     ${DRIVER_LABELS[app.config.database.driver] ?? app.config.database.driver}`,
      `Features     ${app.features.length}`,
      `Workers      ${workerTotal}${workerTotal > 1 ? ` (store: ${app.config.store.driver})` : ''}`,
      app.frontend.host
        ? `Frontend     ${app.frontend.label} (dist/client)`
        : `Pages        ${app.pageRoutes.length}${app.pageRoutes.length > 0 ? (app.pagesFromBundle ? ' (precompiled, .tylix/pages)' : ' (compiled on first request)') : ''}`,
    ])
    printLinkSection('Listening on', `http://localhost:${actualPort}`)
    console.log()
  })

  // /ready answers 503 from now on. After SHUTDOWN_DELAY_MS (the time a load
  // balancer needs to notice): stop accepting connections, let running
  // requests finish, then exit. A second signal, or the timeout
  // (SHUTDOWN_TIMEOUT_MS), exits immediately.
  let closing = false
  const shutdown = (signal) => {
    if (closing) process.exit(1)
    closing = true
    if (cluster.isPrimary) console.log(`\nReceived ${signal}, finishing open requests...`)

    startDraining()

    const stop = () => {
      httpServer.close(() => flushTraces().then(() => process.exit(0)))
      // Keep-alive connections with no request in flight would hold close() open.
      httpServer.closeIdleConnections?.()

      setTimeout(() => {
        console.error('Shutdown timed out, exiting.')
        process.exit(1)
      }, settings.shutdownTimeoutMs).unref()
    }
    if (settings.shutdownDelayMs > 0) setTimeout(stop, settings.shutdownDelayMs)
    else stop()
  }

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => shutdown(signal))
  }
}