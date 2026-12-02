import crypto from 'node:crypto'
import { Worker } from 'node:worker_threads'

// Dev-only type checking of .tyx pages, off the request path.
//
// A page is rendered at once. Its check runs on a worker thread, and the
// result is cached by content (page source, useApi helpers, compiler
// options), so a page is only checked again after something it depends
// on changed. When a check finds errors, `onErrors(file)` fires; the dev
// server then reloads the browser, and the next render finds the cached
// errors and shows the usual error page.

const MAX_ENTRIES = 1000

export function createPageTypechecker({ onErrors = () => {}, entryUrl = () => null } = {}) {
  const results = new Map() // key -> diagnostics[]
  const inFlight = new Map() // key -> Promise<diagnostics[]>
  const pending = new Map() // message id -> { resolve, reject }
  let worker = null
  let nextId = 1
  // Set by close(): the checks still running are dropped, not reported.
  let closed = false

  function getWorker() {
    if (worker) return worker
    worker = new Worker(new URL('./typecheckWorker.js', import.meta.url))
    // Never keep the process alive just for type checks.
    worker.unref()
    worker.on('message', ({ id, diagnostics, error }) => {
      const p = pending.get(id)
      if (!p) return
      pending.delete(id)
      if (error) p.reject(new Error(error))
      else p.resolve(diagnostics)
    })
    const fail = (err) => {
      for (const p of pending.values()) p.reject(err)
      pending.clear()
      worker = null
    }
    worker.on('error', fail)
    worker.on('exit', (code) => fail(new Error(`type-check worker exited (${code})`)))
    return worker
  }

  function run(source, options) {
    if (closed) return Promise.reject(new Error('type checker closed'))
    return new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      getWorker().postMessage({ id, entryUrl: entryUrl(), source, options })
    })
  }

  function keyOf(source, options) {
    return crypto
      .createHash('sha256')
      .update(String(entryUrl() ?? ''))
      .update('\0')
      .update(JSON.stringify(options))
      .update('\0')
      .update(source)
      .digest('hex')
  }

  function remember(key, diagnostics) {
    if (results.size >= MAX_ENTRIES) results.delete(results.keys().next().value)
    results.set(key, diagnostics)
  }

  return {
    // Cached diagnostics for this exact source, or undefined if it has
    // not been checked yet (a check is then started in the background).
    lookup(file, source, options) {
      const key = keyOf(source, options)
      if (results.has(key)) return results.get(key)
      if (!inFlight.has(key)) {
        const job = run(source, options)
          .then((diagnostics) => {
            remember(key, diagnostics)
            if (diagnostics.length > 0) onErrors(file, diagnostics)
            return diagnostics
          })
          .catch((err) => {
            if (closed) return []
            // A broken checker must not break pages: log it and treat the
            // page as clean, so it isn't retried on every request.
            console.warn(`⚠ Type check of ${file} failed: ${err.message.split('\n')[0]}`)
            remember(key, [])
            return []
          })
          .finally(() => inFlight.delete(key))
        inFlight.set(key, job)
      }
      return undefined
    },
    // Loads TypeScript and the lib files before the first page needs them.
    warm(options = {}) {
      if (closed) return
      run('page Warm\n\nstate\n  n: 0\n\ntemplate\n  <div>{{ n }}</div>\n', options).catch(() => {})
    },
    close() {
      closed = true
      const w = worker
      worker = null
      return w?.terminate()
    },
  }
}
