import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { serializeForScript, serverBuildHash } from './serverRender.js'

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'renderWorker.js')

// A server entry that exercises each kind of result.
const ENTRY = `
export async function render({ url, session, load, error }) {
  if (url === '/throw') throw new Error('boom')
  if (url === '/go') return { redirect: '/elsewhere' }
  if (error) return { html: '<p>error ' + error.status + ' at ' + url + '</p>', status: 200 }
  if (url === '/outside') return { html: JSON.stringify(await load('https://example.com/')), data: {} }
  const posts = await load('/api/posts')
  const again = await load('/api/empty')
  return { html: '<ul>' + posts.data.length + '</ul>', head: '<title>x</title>', status: 201,
    data: { '/api/posts': posts.data, user: session?.user ?? null, empty: again.data } }
}
`

function frame(header, body = Buffer.alloc(0)) {
  const json = Buffer.from(JSON.stringify(header))
  const out = Buffer.alloc(8 + json.length + body.length)
  out.writeUInt32BE(json.length, 0)
  json.copy(out, 4)
  out.writeUInt32BE(body.length, 4 + json.length)
  body.copy(out, 8 + json.length)
  return out
}

// Messages from the worker, as an async queue.
function reader(stream) {
  let buffered = Buffer.alloc(0)
  const queue = []
  const waiting = []
  stream.on('data', (chunk) => {
    buffered = Buffer.concat([buffered, chunk])
    for (;;) {
      if (buffered.length < 4) break
      const h = buffered.readUInt32BE(0)
      if (buffered.length < 8 + h) break
      const b = buffered.readUInt32BE(4 + h)
      if (buffered.length < 8 + h + b) break
      const msg = JSON.parse(buffered.subarray(4, 4 + h).toString())
      buffered = buffered.subarray(8 + h + b)
      if (waiting.length) waiting.shift()(msg)
      else queue.push(msg)
    }
  })
  return () => (queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve) => waiting.push(resolve)))
}

async function withWorker(entrySource, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-render-worker-'))
  const serverDir = path.join(dir, 'dist', 'server')
  await fs.mkdir(serverDir, { recursive: true })
  const entry = path.join(serverDir, 'entry-server.js')
  await fs.writeFile(entry, entrySource)
  const child = spawn(process.execPath, [WORKER, entry], { stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', (d) => (stderr += d))
  try {
    await fn({ child, next: reader(child.stdout), send: (h, b) => child.stdin.write(frame(h, b)), serverDir, stderr: () => stderr })
  } finally {
    child.stdin.end()
    await new Promise((resolve) => (child.exitCode !== null ? resolve() : child.on('exit', resolve)))
    await fs.rm(dir, { recursive: true, force: true })
  }
}

test('the render worker renders with loads answered by the app, and reports its build', async () => {
  await withWorker(ENTRY, async ({ next, send, serverDir }) => {
    assert.deepEqual(await next(), { ready: true, version: 1, build: serverBuildHash(serverDir), ping: true })

    const session = { user: { id: 1, name: '</script>&' } }
    send({ id: 1, render: { url: '/posts', session, error: null } })
    assert.deepEqual(await next(), { id: 1, load: { seq: 1, url: '/api/posts' } })
    send({ id: 1, loaded: { seq: 1, status: 200 } }, Buffer.from('[{"id":1},{"id":2}]'))
    assert.deepEqual(await next(), { id: 1, load: { seq: 2, url: '/api/empty' } })
    send({ id: 1, loaded: { seq: 2, status: 204 } })
    const done = await next()
    assert.deepEqual(done, {
      id: 1,
      done: {
        status: 201,
        html: '<ul>2</ul>',
        head: '<title>x</title>',
        data: serializeForScript({ '/api/posts': [{ id: 1 }, { id: 2 }], user: session.user, empty: null }),
      },
    })
    assert.ok(!done.done.data.includes('<'), 'data is written for a script')
  })
})

test('redirects, failures, error renders and loads outside /api/', async () => {
  await withWorker(ENTRY, async ({ next, send }) => {
    await next()
    send({ id: 1, render: { url: '/go', session: null } })
    assert.deepEqual(await next(), { id: 1, done: { redirect: '/elsewhere' } })

    send({ id: 2, render: { url: '/throw', session: null } })
    const failed = await next()
    assert.equal(failed.id, 2)
    assert.equal(failed.failed.quiet, false)
    assert.match(failed.failed.error, /boom/)

    // An error render: a URL that can't be decoded renders as "/".
    send({ id: 3, render: { url: '/%E0%A4%A', session: null, error: { status: 400 } } })
    assert.deepEqual(await next(), { id: 3, done: { status: 200, html: '<p>error 400 at /</p>', head: '', data: '{}' } })

    // Answered by the worker itself, never sent to the app.
    send({ id: 4, render: { url: '/outside', session: null } })
    const outside = await next()
    assert.deepEqual(JSON.parse(outside.done.html), { status: 400, data: { error: 'Server rendering can only load /api/ URLs.' } })
  })
})

test('a ping is answered with the worker\'s memory, between renders', async () => {
  await withWorker(ENTRY, async ({ next, send }) => {
    await next()
    send({ id: 1, render: { url: '/posts', session: null } })
    assert.deepEqual(await next(), { id: 1, load: { seq: 1, url: '/api/posts' } })
    send({ ping: 7 })
    const pong = await next()
    assert.equal(pong.pong, 7)
    assert.ok(Number.isInteger(pong.rss) && pong.rss > 0, `rss ${pong.rss}`)
  })
})

test('renders run side by side, and a cancelled one never answers', async () => {
  await withWorker(ENTRY, async ({ next, send }) => {
    await next()
    send({ id: 1, render: { url: '/a', session: null } })
    send({ id: 2, render: { url: '/b', session: null } })
    const first = await next()
    const second = await next()
    assert.deepEqual([first.id, second.id].sort(), [1, 2])
    send({ id: 1, cancel: true })
    send({ id: 2, loaded: { seq: 1, status: 200 } }, Buffer.from('[]'))
    assert.deepEqual(await next(), { id: 2, load: { seq: 2, url: '/api/empty' } })
    send({ id: 2, loaded: { seq: 2, status: 200 } }, Buffer.from('null'))
    const done = await next()
    assert.equal(done.id, 2)
    assert.equal(done.done.html, '<ul>0</ul>')
  })
})

test('a server entry that fails to load is reported before exiting', async () => {
  await withWorker('throw new Error("bad entry")', async ({ next, child }) => {
    const hello = await next()
    assert.equal(hello.ready, false)
    assert.match(hello.error, /bad entry/)
    const code = await new Promise((resolve) => (child.exitCode !== null ? resolve(child.exitCode) : child.on('exit', resolve)))
    assert.equal(code, 1)
  })
})
