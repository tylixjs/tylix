#!/usr/bin/env node
// The document worker a Rust, Go or Java app starts with `node worker.mjs`
// the first time it renders a PDF or a workbook, and keeps for the next
// ones (docs/roadmap/BACKENDS.md §3, D1). It loads documents.js (the
// bundled renderer next to this file, the same script every other host
// loads) and answers requests on stdin with replies on stdout. No port,
// nothing to deploy: the app owns the process and ends it by closing stdin.
//
// Every message, both ways, is two length-prefixed parts:
//
//   u32 big-endian length, a JSON header (UTF-8)
//   u32 big-endian length, a body (bytes; may be empty)
//
// Requests are handled one at a time, in order; replies carry the
// request's `id`. A request:
//
//   { "id": 1, "render": "pdf",  "doc": {...} }          body: empty
//   { "id": 2, "render": "xlsx", "doc": {...} }          body: empty
//   { "id": 3, "read": "xlsx", "sheet"?: "Orders" }      body: the .xlsx
//
// A reply: { "id", "ok": true } with the document as body, or (for read)
// { "id", "ok": true, "sheets": [{ "name", "rows" }] }; on failure
// { "id", "ok": false, "error": "..." }. The first message the worker
// writes, before reading anything, is { "ready": true, "version": 1 }.
//
// Anything the renderer prints goes to stderr, never stdout. A malformed
// frame ends the worker (exit 1): the app starts another.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = path.dirname(fileURLToPath(import.meta.url))
const MAX_HEADER = 64 * 1024 * 1024
const MAX_BODY = 256 * 1024 * 1024

// stdout is the protocol: route console output to stderr.
for (const level of ['log', 'info', 'debug']) console[level] = (...args) => console.error(...args)

// The renderer may look up host names (to refuse URLs that point at a
// private address), but not read files: Go and Rust send bytes.
globalThis.TylixDocumentsHost = {
  importNode: (name) => (name === 'node:dns' ? import('node:dns') : Promise.reject(new Error(`${name} is not available to the document renderer`))),
}

vm.runInThisContext(fs.readFileSync(path.join(here, 'documents.js'), 'utf8'), { filename: path.join(here, 'documents.js') })
const { handle, version } = globalThis.TylixDocuments

function frame(header, body = new Uint8Array(0)) {
  const json = Buffer.from(JSON.stringify(header))
  const out = Buffer.allocUnsafe(8 + json.length + body.length)
  out.writeUInt32BE(json.length, 0)
  json.copy(out, 4)
  out.writeUInt32BE(body.length, 4 + json.length)
  Buffer.from(body.buffer, body.byteOffset, body.byteLength).copy(out, 8 + json.length)
  return out
}

function write(buffer) {
  return new Promise((resolve, reject) => {
    process.stdout.write(buffer, (err) => (err ? reject(err) : resolve()))
  })
}

function fail(message) {
  process.stderr.write(`[documents] ${message}\n`)
  process.exit(1)
}

let pending = Buffer.alloc(0)
let queue = Promise.resolve()

// The next whole message in `pending`, or null.
function take() {
  if (pending.length < 4) return null
  const headerLength = pending.readUInt32BE(0)
  if (headerLength > MAX_HEADER) fail(`a request header of ${headerLength} bytes is too large`)
  if (pending.length < 8 + headerLength) return null
  const bodyLength = pending.readUInt32BE(4 + headerLength)
  if (bodyLength > MAX_BODY) fail(`a request body of ${bodyLength} bytes is too large`)
  const end = 8 + headerLength + bodyLength
  if (pending.length < end) return null
  let header
  try {
    header = JSON.parse(pending.subarray(4, 4 + headerLength).toString('utf8'))
  } catch (err) {
    fail(`a request header is not JSON: ${err.message}`)
  }
  const body = new Uint8Array(pending.subarray(8 + headerLength, end))
  pending = pending.subarray(end)
  return { header, body }
}

async function answer({ header, body }) {
  const id = header?.id ?? null
  const reply = await handle(header, body)
  await write(frame({ id, ...reply.header }, reply.body))
}

process.stdin.on('data', (chunk) => {
  pending = pending.length ? Buffer.concat([pending, chunk]) : chunk
  for (let message = take(); message; message = take()) {
    const m = message
    queue = queue.then(() => answer(m)).catch((err) => fail(`could not write a reply: ${err.message}`))
  }
})
process.stdin.on('end', () => {
  queue.then(() => process.exit(pending.length ? 1 : 0))
})

await write(frame({ ready: true, version }))
