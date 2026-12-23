#!/usr/bin/env node
// The render worker a Rust or Go app starts to server-render its native
// .tyx pages (`ssr: true`; the protocol is contract/pages/render.md):
//
//   node pageRenderWorker.js
//
// It renders a page from the page's finished document, as Node's own
// server does in-process (pageSsr.js, @tylix/compiler's
// renderPageOnServer). It reads nothing from the app: the app sends the
// document with each render, and the worker asks the app for the shared
// script files it names (kept here after the first time: their names
// carry a hash of their contents) and for the page's API calls (answered
// in-process, as the visitor).
//
// Frames and pings are those of the hosted-frontend worker
// (src/frontend/renderWorker.js, contract/frontend/render.md).
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { errorText } from '../frontend/renderPermissions.js'

export const PAGE_RENDER_PROTOCOL_VERSION = 1
const MAX_HEADER = 64 * 1024 * 1024
const MAX_BODY = 256 * 1024 * 1024
const ASSETS_PATH = '/_tylix/assets/'
const MAX_ASSETS = 16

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

function send(header, body) {
  process.stdout.write(frame(header, body))
}

// The version of @tylix/compiler this worker renders with. A bundle built
// by another one has another runtime, so the app refuses the worker
// (manifest.json's builtWith.compiler).
function compilerVersion() {
  const require = createRequire(import.meta.url)
  try {
    return require('@tylix/compiler/package.json').version
  } catch {
    const entry = require.resolve('@tylix/compiler')
    let dir = entry
    for (let i = 0; i < 4; i++) {
      dir = dir.slice(0, dir.lastIndexOf('/'))
      try {
        const pkg = JSON.parse(fs.readFileSync(`${dir}/package.json`, 'utf8'))
        if (pkg.name === '@tylix/compiler') return pkg.version
      } catch {}
    }
    return 'unknown'
  }
}

async function main() {
  let renderPageOnServer
  let build
  try {
    ;({ renderPageOnServer } = await import('@tylix/compiler'))
    build = compilerVersion()
  } catch (err) {
    process.stdout.write(frame({ ready: false, error: errorText(err) }), () => process.exit(1))
    return
  }
  send({ ready: true, version: PAGE_RENDER_PROTOCOL_VERSION, build, ping: true })

  const timeoutMs = Number(process.env.TYLIX_RENDER_TIMEOUT_MS) > 0 ? Number(process.env.TYLIX_RENDER_TIMEOUT_MS) : 2000
  const assets = new Map() // URL -> code
  const renders = new Map() // id -> { loads: Map<seq, resolve>, seq, cancelled }

  // With `stream`, the document goes back in `part`s as they are ready
  // (renderPageOnServer's onPart): the head before the render, the page,
  // then each {{#await}} block as it settles. A part's `resume` is the byte
  // offset in the document the backend sent where it goes on after that
  // part, should the render fail. `done.html` is then only what follows the
  // last part.
  async function start(id, { url, origin, userAgent, language, locale, stream }, document) {
    const state = { loads: new Map(), seq: 0, cancelled: false }
    renders.set(id, state)
    const ask = (target) => {
      if (state.cancelled) return Promise.reject(new Error('The render was cancelled.'))
      const seq = ++state.seq
      return new Promise((resolve) => {
        state.loads.set(seq, resolve)
        send({ id, load: { seq, url: target } })
      })
    }
    const load = async (path) => {
      const { status, body } = await ask(path)
      return { status, type: 'application/json', body: body.toString('utf8') }
    }
    const readAsset = async (src) => {
      if (!src.startsWith(ASSETS_PATH)) return null
      if (assets.has(src)) return assets.get(src)
      const { status, body } = await ask(src)
      if (status !== 200) return null
      const code = body.toString('utf8')
      if (assets.size >= MAX_ASSETS) assets.delete(assets.keys().next().value)
      assets.set(src, code)
      return code
    }
    const html = document.toString('utf8')
    const offsets = new Map() // resumeAt -> its byte offset
    const onPart = stream
      ? (text, resumeAt) => {
          if (state.cancelled) return
          if (!offsets.has(resumeAt)) offsets.set(resumeAt, Buffer.byteLength(html.slice(0, resumeAt)))
          send({ id, part: { resume: offsets.get(resumeAt) } }, Buffer.from(text))
        }
      : null
    const out = await renderPageOnServer({
      html,
      onPart,
      url,
      origin: origin || 'http://localhost',
      userAgent: userAgent ?? '',
      language: String(language ?? ''),
      locale: typeof locale === 'string' ? locale : '',
      load,
      readAsset,
      timeoutMs,
      logger: console,
    })
    renders.delete(id)
    if (state.cancelled) return
    if (out.rendered) send({ id, done: { status: 200, html: out.rest ?? out.html } })
    else {
      const failed = { error: errorText(out.error), quiet: Boolean(out.quiet) }
      // A `required` load answered 4xx/5xx, before any part: the backend
      // answers with the app's error page for it (contract/pages/render.md).
      if (out.status) Object.assign(failed, { status: out.status, message: out.message ?? '' })
      send({ id, failed })
    }
  }

  function handle(header, body) {
    if (header.ping !== undefined) {
      send({ pong: header.ping, rss: process.memoryUsage.rss() })
      return
    }
    const { id } = header
    if (header.render) {
      start(id, header.render, body).catch((err) => send({ id, failed: { error: errorText(err), quiet: false } }))
      return
    }
    const state = renders.get(id)
    if (!state) return
    if (header.loaded) {
      const resolve = state.loads.get(header.loaded.seq)
      state.loads.delete(header.loaded.seq)
      resolve?.({ status: header.loaded.status, body })
    } else if (header.cancel) {
      state.cancelled = true
      for (const resolve of state.loads.values()) resolve({ status: 503, body: Buffer.from('{"error":"The render was cancelled."}') })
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
  console.error(`[tylix] page render worker: malformed frame (${what}); exiting.`)
  process.exit(1)
}

const invoked = (() => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href
  } catch {
    return false
  }
})()
if (invoked) main()
