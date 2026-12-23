#!/usr/bin/env node
// The render worker a Rust or Go app starts to server-render a hosted
// frontend's pages (rfcs/0003 F3; the protocol is
// contract/frontend/render.md):
//
//   node renderWorker.js <app>/dist/server/entry-server.js
//
// It loads the server entry `tylix build` wrote and nothing else from the
// app: no router, no database, no secrets. The app sends a render request
// on stdin; the page's load() calls come back to the app as `load`
// messages (the app answers them in-process, as the visitor, so auth and
// permissions run there), and the result goes out on stdout. Renders run
// concurrently, each with its own id.
//
// Messages, both ways, are D1's frames (packages/cli/renderer/worker.mjs):
// a u32 big-endian length and a JSON header, then a u32 big-endian length
// and a body (empty except for `loaded`). stdout is the protocol, so
// console output goes to stderr. A malformed frame ends the worker
// (exit 1); closing stdin ends it (exit 0). The app pings it now and then
// ({ ping: n } -> { pong: n, rss }) to find a worker that hangs and one
// whose memory grew past TYLIX_RENDER_MAX_RSS.
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { errorText } from './renderPermissions.js'
import { errorDocumentUrl, runServerRender, serializeForScript, serverBuildHash } from './serverRender.js'

export const RENDER_PROTOCOL_VERSION = 1
const MAX_HEADER = 64 * 1024 * 1024
const MAX_BODY = 256 * 1024 * 1024

// The same answer Node's internalFetch gives a load() for anything but
// /api/ (the app refuses those too).
const NOT_API = { status: 400, data: { error: 'Server rendering can only load /api/ URLs.' } }

for (const level of ['log', 'info', 'debug']) console[level] = (...args) => console.error(...args)

function frame(header, body = Buffer.alloc(0)) {
  const json = Buffer.from(JSON.stringify(header))
  const out = Buffer.allocUnsafe(8 + json.length + body.length)
  out.writeUInt32BE(json.length, 0)
  json.copy(out, 4)
  out.writeUInt32BE(body.length, 4 + json.length)
  body.copy(out, 8 + json.length)
  return out
}

function send(header) {
  process.stdout.write(frame(header))
}

// A `loaded` body: the API response as JSON, empty for null, text when it
// isn't JSON (what Node's in-process request would hold).
function parseBody(body) {
  if (body.length === 0) return null
  const text = body.toString('utf8')
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

async function main() {
  const entry = process.argv[2]
  if (!entry) {
    console.error('usage: renderWorker.js <dist/server/entry-server.js>')
    process.exit(2)
  }
  let render
  let build
  try {
    build = serverBuildHash(path.dirname(path.resolve(entry)))
    ;({ render } = await import(pathToFileURL(path.resolve(entry)).href))
    if (typeof render !== 'function') throw new Error(`${entry} has no render() export.`)
  } catch (err) {
    process.stdout.write(frame({ ready: false, error: errorText(err) }), () => process.exit(1))
    return
  }
  // `ping: true`: this worker answers pings (older ones aren't pinged).
  send({ ready: true, version: RENDER_PROTOCOL_VERSION, build, ping: true })

  // id -> { loads: Map<seq, resolve>, seq, cancelled }
  const renders = new Map()

  async function start(id, { url, session = null, error = null }) {
    const state = { loads: new Map(), seq: 0, cancelled: false }
    renders.set(id, state)
    const load = (loadUrl) => {
      if (typeof loadUrl !== 'string' || !loadUrl.startsWith('/api/')) return Promise.resolve(structuredClone(NOT_API))
      if (state.cancelled) return Promise.reject(new Error('the render was cancelled'))
      const seq = ++state.seq
      return new Promise((resolve) => {
        state.loads.set(seq, resolve)
        send({ id, load: { seq, url: loadUrl } })
      })
    }
    const target = error ? errorDocumentUrl(url) : url
    const out = await runServerRender(render, { url: target, session, load, error })
    renders.delete(id)
    if (state.cancelled) return
    if (out.redirect) send({ id, done: { redirect: String(out.redirect) } })
    else if (out.rendered) {
      send({ id, done: { status: out.status, html: String(out.html), head: String(out.head), data: serializeForScript(out.data) } })
    } else {
      send({ id, failed: { error: errorText(out.error), quiet: out.quiet } })
    }
  }

  function handle(header, body) {
    // Answered from the event loop, so a render that blocks it (a loop that
    // never ends) leaves the ping unanswered and the app replaces the worker.
    if (header.ping !== undefined) {
      send({ pong: header.ping, rss: process.memoryUsage.rss() })
      return
    }
    const { id } = header
    if (header.render) {
      start(id, header.render).catch((err) => send({ id, failed: { error: errorText(err), quiet: false } }))
      return
    }
    const state = renders.get(id)
    if (!state) return
    if (header.loaded) {
      const resolve = state.loads.get(header.loaded.seq)
      state.loads.delete(header.loaded.seq)
      resolve?.({ status: header.loaded.status, data: parseBody(body) })
    } else if (header.cancel) {
      state.cancelled = true
      for (const resolve of state.loads.values()) resolve({ status: 503, data: { error: 'The render was cancelled.' } })
      state.loads.clear()
    }
  }

  let buffered = Buffer.alloc(0)
  process.stdin.on('data', (chunk) => {
    buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk
    for (;;) {
      if (buffered.length < 4) return
      const headerLength = buffered.readUInt32BE(0)
      if (headerLength > MAX_HEADER) fatal(`a header of ${headerLength} bytes`)
      if (buffered.length < 8 + headerLength) return
      const bodyLength = buffered.readUInt32BE(4 + headerLength)
      if (bodyLength > MAX_BODY) fatal(`a body of ${bodyLength} bytes`)
      const end = 8 + headerLength + bodyLength
      if (buffered.length < end) return
      let header
      try {
        header = JSON.parse(buffered.subarray(4, 4 + headerLength).toString('utf8'))
      } catch {
        fatal('a header that is not JSON')
      }
      const body = Buffer.from(buffered.subarray(8 + headerLength, end))
      buffered = buffered.subarray(end)
      handle(header, body)
    }
  })
  process.stdin.on('end', () => process.exit(0))
}

function fatal(what) {
  console.error(`[tylix] render worker: malformed frame (${what}); exiting.`)
  process.exit(1)
}

// Run as a program (through node_modules, a link when @tylix/cli is
// linked: Node resolves this module's URL to the real path).
const invoked = (() => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href
  } catch {
    return false
  }
})()
if (invoked) main()
