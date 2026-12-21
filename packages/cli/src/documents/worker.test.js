import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const worker = path.resolve(here, '..', '..', 'renderer', 'worker.mjs')
const vectors = JSON.parse(fs.readFileSync(path.resolve(here, '..', '..', '..', '..', 'contract', 'documents', 'vectors.json'), 'utf8'))

function frame(header, body = Buffer.alloc(0)) {
  const json = Buffer.from(JSON.stringify(header))
  const len = (n) => {
    const b = Buffer.alloc(4)
    b.writeUInt32BE(n)
    return b
  }
  return Buffer.concat([len(json.length), json, len(body.length), body])
}

// A worker and a function that reads its next message.
function start() {
  const child = spawn(process.execPath, [worker], { env: { ...process.env, TZ: 'UTC' }, stdio: ['pipe', 'pipe', 'pipe'] })
  let buffer = Buffer.alloc(0)
  const waiting = []
  const drain = () => {
    while (waiting.length && buffer.length >= 4) {
      const h = buffer.readUInt32BE(0)
      if (buffer.length < 8 + h) return
      const b = buffer.readUInt32BE(4 + h)
      if (buffer.length < 8 + h + b) return
      const header = JSON.parse(buffer.subarray(4, 4 + h).toString())
      const body = buffer.subarray(8 + h, 8 + h + b)
      buffer = buffer.subarray(8 + h + b)
      waiting.shift()({ header, body })
    }
  }
  child.stdout.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    drain()
  })
  let stderr = ''
  child.stderr.on('data', (c) => (stderr += c))
  const next = () =>
    new Promise((resolve) => {
      waiting.push(resolve)
      drain()
    })
  const exited = new Promise((resolve) => child.on('close', (code) => resolve({ code, stderr })))
  return { child, next, exited, send: (header, body) => child.stdin.write(frame(header, body)) }
}

test('the worker renders the contract/documents vectors byte for byte', async () => {
  const w = start()
  assert.deepEqual((await w.next()).header, { ready: true, version: 1 })
  let id = 0
  // Pipelined: every request is written before the first reply is read.
  const cases = [...vectors.pdf.map((c) => ['pdf', c]), ...vectors.xlsx.map((c) => ['xlsx', c])]
  for (const [kind, c] of cases) w.send({ id: ++id, render: kind, doc: c.doc })
  for (const [i, [, c]] of cases.entries()) {
    const { header, body } = await w.next()
    assert.deepEqual(header, { id: i + 1, ok: true }, c.id)
    assert.equal(body.length, c.size, c.id)
    assert.equal(createHash('sha256').update(body).digest('hex'), c.sha256, c.id)
  }
  w.child.stdin.end()
  assert.equal((await w.exited).code, 0)
})

test('reading a workbook, and the errors a request can get', async () => {
  const w = start()
  await w.next()
  w.send({ id: 'a', render: 'xlsx', doc: vectors.xlsx[0].doc })
  const xlsx = (await w.next()).body
  w.send({ id: 'b', read: 'xlsx' }, xlsx)
  assert.deepEqual((await w.next()).header, { id: 'b', ok: true, sheets: [{ name: 'Sheet1', rows: [['a', 1], ['b', 2]] }] })
  w.send({ id: 'c', read: 'xlsx', sheet: 'Nope' }, xlsx)
  assert.deepEqual((await w.next()).header, { id: 'c', ok: false, error: 'No sheet "Nope" in this workbook (Sheet1).' })
  w.send({ id: 'd', render: 'docx' })
  assert.deepEqual((await w.next()).header, { id: 'd', ok: false, error: 'Can\'t do "docx": use pdf or xlsx.' })
  w.send({ id: 'e', render: 'pdf', doc: { content: [{ image: 'logo.png' }] } })
  assert.match((await w.next()).header.error, /Can't read the file "logo.png" here: pass bytes/)
  // Still serving after the failures.
  w.send({ id: 'f', render: 'pdf', doc: 'Hello' })
  const last = await w.next()
  assert.equal(last.header.ok, true)
  assert.equal(last.body.subarray(0, 5).toString(), '%PDF-')
  w.child.stdin.end()
  assert.equal((await w.exited).code, 0)
})

test('the worker refuses URLs whose host name points at a private address', async () => {
  const w = start()
  await w.next()
  // A name, not an IP: only a DNS lookup shows it is loopback.
  w.send({ id: 'a', render: 'pdf', doc: { content: [{ image: 'http://localhost:9/a.png' }] } })
  assert.match((await w.next()).header.error, /localhost is a private address/)
  w.send({ id: 'b', render: 'pdf', doc: { content: [{ html: '<img src="http://169.254.169.254/latest/x.png">' }] } })
  assert.match((await w.next()).header.error, /private address/)
  w.child.stdin.end()
  assert.equal((await w.exited).code, 0)
})

test('a malformed frame ends the worker with a message', async () => {
  const w = start()
  await w.next()
  const bad = Buffer.from('not json')
  const len = Buffer.alloc(4)
  len.writeUInt32BE(bad.length)
  w.child.stdin.write(Buffer.concat([len, bad, Buffer.alloc(4)]))
  const { code, stderr } = await w.exited
  assert.equal(code, 1)
  assert.match(stderr, /\[documents\] a request header is not JSON/)
})
