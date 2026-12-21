import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createStaticFiles, parseRange } from './staticFiles.js'

// A response that records what was sent; streams are collected too.
function fakeResponse() {
  const chunks = []
  let done
  const finished = new Promise((resolve) => (done = resolve))
  const res = {
    statusCode: 200,
    headers: {},
    compressMinBytes: 1024,
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = String(value)
    },
    write(chunk) {
      chunks.push(Buffer.from(chunk))
      return true
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.from(chunk))
      done()
    },
    on(event, fn) {
      if (event === 'close') this.onClose = fn
      return this
    },
    once() {
      return this
    },
    emit() {
      return true
    },
    destroy() {
      done()
    },
    get body() {
      return Buffer.concat(chunks)
    },
    finished,
  }
  return res
}

async function send(files, filePath, headers = {}, { method = 'GET', url = '/file' } = {}) {
  const res = fakeResponse()
  const stat = await fs.stat(filePath)
  await files.send({ method, url, headers }, res, filePath, stat, { contentType: 'text/css', cacheControl: 'public, max-age=3600', versioned: true })
  await res.finished
  return res
}

const tagOf = (bytes) => `"${crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16)}"`

test('parseRange: one range, clamped; several or malformed ones are ignored', () => {
  assert.deepEqual(parseRange('bytes=0-99', 1000), { start: 0, end: 99 })
  assert.deepEqual(parseRange('bytes=900-', 1000), { start: 900, end: 999 })
  assert.deepEqual(parseRange('bytes=-50', 1000), { start: 950, end: 999 })
  assert.deepEqual(parseRange('bytes=-5000', 1000), { start: 0, end: 999 })
  assert.deepEqual(parseRange('bytes=990-5000', 1000), { start: 990, end: 999 })
  assert.equal(parseRange('bytes=1000-', 1000), 'unsatisfiable')
  assert.equal(parseRange('bytes=-0', 1000), 'unsatisfiable')
  assert.equal(parseRange('bytes=5-1', 1000), null)
  assert.equal(parseRange('bytes=0-1,5-6', 1000), null)
  assert.equal(parseRange('bytes=abc', 1000), null)
  assert.equal(parseRange('items=0-1', 1000), null)
})

test('a changed file gets a new ETag; the old one no longer answers 304', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-static-'))
  try {
    const file = path.join(dir, 'site.css')
    await fs.writeFile(file, 'body { color: red }')
    const files = createStaticFiles()
    const first = await send(files, file)
    assert.equal(first.headers.etag, tagOf('body { color: red }'))
    assert.equal((await send(files, file, { 'if-none-match': first.headers.etag })).statusCode, 304)

    await fs.writeFile(file, 'body { color: blue; }')
    // A different size is enough to notice, whatever the clock.
    const second = await send(files, file, { 'if-none-match': first.headers.etag })
    assert.equal(second.statusCode, 200)
    assert.equal(second.body.toString(), 'body { color: blue; }')
    assert.equal(second.headers.etag, tagOf('body { color: blue; }'))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('a file over 1 MiB is streamed from disk, whole or a range of it', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-static-'))
  try {
    const file = path.join(dir, 'big.bin')
    const bytes = crypto.randomBytes(3 * 1024 * 1024)
    await fs.writeFile(file, bytes)
    const files = createStaticFiles()
    const whole = await send(files, file)
    assert.equal(whole.statusCode, 200)
    assert.equal(whole.headers['content-length'], String(bytes.length))
    assert.equal(whole.headers.etag, tagOf(bytes))
    assert.ok(whole.body.equals(bytes))

    const part = await send(files, file, { range: 'bytes=2000000-2000099' })
    assert.equal(part.statusCode, 206)
    assert.equal(part.headers['content-range'], `bytes 2000000-2000099/${bytes.length}`)
    assert.ok(part.body.equals(bytes.subarray(2000000, 2000100)))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('a text file is compressed once; the copy is reused', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-static-'))
  try {
    const file = path.join(dir, 'app.css')
    const css = '.a { color: red }\n'.repeat(500)
    await fs.writeFile(file, css)
    const files = createStaticFiles()
    const first = await send(files, file, { 'accept-encoding': 'br' })
    const again = await send(files, file, { 'accept-encoding': 'br' })
    assert.equal(first.headers['content-encoding'], 'br')
    assert.equal(first.headers.etag, `W/${tagOf(css)}`)
    assert.ok(first.body.length < css.length / 20)
    assert.ok(first.body.equals(again.body))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
