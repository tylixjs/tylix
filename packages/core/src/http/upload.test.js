import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { Router } from '../router/Router.js'
import { Server, TylixRequest } from './Server.js'
import { fileType } from './fileType.js'
import { MultipartSplitter, multipartBoundary } from './multipart.js'
import { cleanName, sizeText, upload, uploadRules } from './upload.js'
import { requireAuth } from './requireAuth.js'
import { createStorage, setStorage } from '../storage/index.js'
import { s3SignedUrl } from '../storage/s3.js'

const PNG = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), crypto.randomBytes(3000)])

function split(body, boundary, size) {
  const splitter = new MultipartSplitter(boundary)
  const parts = []
  for (let i = 0; i < body.length; i += size) {
    for (const event of splitter.push(body.subarray(i, i + size))) {
      if (event.part) parts.push({ ...event.part, data: '' })
      else if (event.data) parts.at(-1).data += event.data.toString('latin1')
      else parts.at(-1).ended = true
    }
  }
  splitter.finish()
  return parts
}

test('the splitter gives the same parts whatever the chunks are', () => {
  const body = Buffer.from(
    'ignored\r\n--b1\r\nContent-Disposition: form-data; name="title"\r\n\r\nHi\r\n--b\r\n--not\r\n--b1  \r\n' +
      'content-disposition: form-data; name="f"; filename="a\\"b.txt"\r\nContent-Type: text/plain\r\n\r\n\r\n--b1--\r\nafter',
    'latin1',
  )
  const expected = [
    { name: 'title', filename: undefined, type: undefined, data: 'Hi\r\n--b\r\n--not', ended: true },
    { name: 'f', filename: 'a"b.txt', type: 'text/plain', data: '', ended: true },
  ]
  for (const size of [1, 2, 3, 7, 50, 1000]) assert.deepEqual(split(body, 'b1', size), expected, `chunks of ${size}`)
  assert.throws(() => split(body.subarray(0, 120), 'b1', 50), /Invalid form data/)
  assert.throws(() => split(Buffer.from('--b\r\nX: y\r\n\r\nz\r\n--b--'), 'b', 50), /Invalid form data/)
})

test('boundaries, names and sizes', () => {
  assert.equal(multipartBoundary('application/json'), null)
  assert.equal(multipartBoundary('multipart/form-data'), '')
  assert.equal(multipartBoundary('Multipart/Form-Data; charset=x; boundary="a b"'), 'a b')
  assert.equal(cleanName('C:\\fakepath\\..\\my\u0000 file.png'), 'my file.png')
  assert.deepEqual([100, 512 * 1024, 1572864, 2 * 1024 * 1024, 2_200_000].map(sizeText), ['100 bytes', '512 KB', '1.5 MB', '2 MB', '2 MB'])
  assert.throws(() => uploadRules({ maxBytes: 'big' }), /maxBytes/)
  assert.throws(() => uploadRules({ types: ['png'] }), /types/)
})

test('a file is what its bytes say', () => {
  const of = (bytes, claimed) => fileType(Buffer.from(bytes, 'latin1'), claimed)
  assert.equal(of('\x89PNG\r\n\x1a\nxx', 'text/plain'), 'image/png')
  assert.equal(of('hello', 'image/png'), 'application/octet-stream')
  assert.equal(of('a,b', 'text/csv; charset=utf-8'), 'text/csv')
  assert.equal(of('PK\x03\x04', 'application/vnd.oasis.opendocument.text'), 'application/vnd.oasis.opendocument.text')
  assert.equal(of('nope', 'application/vnd.oasis.opendocument.text'), 'application/octet-stream')
  assert.equal(of(' <!-- x --><SVG onload=1>', 'image/png'), 'image/svg+xml')
  assert.equal(of('\n<script>', 'text/plain'), 'text/html')
  assert.equal(of('', undefined), 'application/octet-stream')
})

test('a signed S3 link matches the example in the AWS documentation', () => {
  const url = s3SignedUrl(
    { bucket: 'examplebucket', region: 'us-east-1', endpoint: 'https://s3.amazonaws.com', pathStyle: false, accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' },
    'test.txt',
    86400,
    new Date('2013-05-24T00:00:00Z'),
  )
  assert.ok(url.startsWith('https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&'), url)
  assert.ok(url.endsWith('&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404'), url)
})

test('storage: S3 requests, one retry, errors and keys', async () => {
  const calls = []
  const answers = [new Response('', { status: 503 }), new Response(''), new Response('<Error><Code>AccessDenied</Code><Message>No.</Message></Error>', { status: 403 }), new Response('', { status: 404 })]
  const storage = createStorage(
    { STORAGE_DRIVER: 's3', S3_BUCKET: 'b', S3_ENDPOINT: 'http://minio:9000', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's' },
    { fetch: async (url, init) => (calls.push([init.method, url, init.headers['content-type']]), answers.shift()) },
  )
  assert.deepEqual(await storage.put('a b/c.txt', Buffer.from('x'), { type: 'text/plain' }), { key: 'a b/c.txt', url: 'http://minio:9000/b/a%20b/c.txt' })
  assert.deepEqual(calls, Array(2).fill(['PUT', 'http://minio:9000/b/a%20b/c.txt', 'text/plain']))
  await assert.rejects(storage.put('c', Buffer.from('x')), /S3 answered 403 AccessDenied No\./)
  await storage.delete('gone')
  for (const key of ['', '/a', 'a//b', '../a', 'a/..', 'a\\b', 'a\n']) assert.throws(() => storage.url(key), /storage key/, JSON.stringify(key))
  assert.throws(() => createStorage({ STORAGE_DRIVER: 's3' }), /S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY/)
})

async function app(t, routes, options = {}) {
  const cwd = process.cwd()
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-upload-'))
  process.chdir(dir)
  setStorage(null)
  const router = new Router()
  routes(router)
  const server = new Server(router, { port: 0, ...options })
  const listener = http.createServer({ IncomingMessage: TylixRequest }, server.createHandler())
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    listener.closeAllConnections()
    listener.close()
    process.chdir(cwd)
    setStorage(null)
    await fs.rm(dir, { recursive: true, force: true })
  })
  return { dir, port: listener.address().port, url: `http://127.0.0.1:${listener.address().port}` }
}

test('nothing is read or written before the guards let the request in', async (t) => {
  const { dir, port } = await app(t, (r) => r.post('/up', (req, res) => res.status(401).json({ error: 'no' }), upload(), (req, res) => res.json({})))
  const answer = await new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1')
    let text = ''
    socket.on('data', (d) => (text += d))
    socket.on('close', () => resolve(text))
    socket.on('error', reject)
    socket.write('POST /up HTTP/1.1\r\nHost: x\r\nContent-Type: multipart/form-data; boundary=b\r\nContent-Length: 50000\r\n\r\n--b\r\n')
  })
  assert.match(answer, /^HTTP\/1\.1 401 /)
  assert.match(answer, /connection: close/i)
  await assert.rejects(fs.access(path.join(dir, 'storage')))
})

const form = (parts) => {
  const data = new FormData()
  for (const [name, value, filename, type] of parts) {
    if (filename === undefined) data.append(name, value)
    else data.append(name, new Blob([value], { type }), filename)
  }
  return data
}

test('files and fields reach the handler, store() keeps a file, the rest is deleted', async (t) => {
  const { dir, url } = await app(t, (r) =>
    r.post('/up', upload({ maxBytes: '4kb', maxFiles: 2, types: ['image/*', 'text/plain'] }), async (req, res) => {
      const picture = req.file('picture')
      res.json({ body: req.body, files: req.files.map(({ path: at, ...file }) => file), stored: picture ? await picture.store('covers') : null, none: req.file('none') })
    }),
  )
  const res = await fetch(`${url}/up`, { method: 'POST', body: form([['title', 'old'], ['title', 'Zoë'], ['picture', PNG, '../x/é.png', 'text/html'], ['note', 'hi', 'n.txt', 'text/plain']]) })
  assert.equal(res.status, 200)
  assert.notEqual(res.headers.get('connection'), 'close')
  const out = await res.json()
  assert.deepEqual(out.body, { title: 'Zoë' })
  assert.deepEqual(out.files, [
    { field: 'picture', name: 'é.png', type: 'image/png', size: PNG.length, sha256: crypto.createHash('sha256').update(PNG).digest('hex') },
    { field: 'note', name: 'n.txt', type: 'text/plain', size: 2, sha256: crypto.createHash('sha256').update('hi').digest('hex') },
  ])
  assert.equal(out.none, null)
  assert.match(out.stored.key, /^covers\/[0-9a-f]{32}\.png$/)
  assert.equal(out.stored.url, `/uploads/${out.stored.key}`)
  assert.deepEqual(await fs.readFile(path.join(dir, 'public', 'uploads', out.stored.key)), PNG)
  assert.deepEqual(await fs.readdir(path.join(dir, 'storage', 'tmp')), [])

  // JSON to the same route is a normal body, without files.
  const json = await fetch(`${url}/up`, { method: 'POST', body: '{"a":1}', headers: { 'content-type': 'application/json' } })
  assert.deepEqual(await json.json(), { body: { a: 1 }, files: [], stored: null, none: null })
})

test('what the rules refuse', async (t) => {
  let ran = 0
  const { dir, url } = await app(
    t,
    (r) => r.post('/up', upload({ maxBytes: '4kb', maxFiles: 1, types: 'image/png' }), (req, res) => (ran++, res.json({}))),
    { maxBodyBytes: 2048 },
  )
  const post = async (body, headers) => {
    const res = await fetch(`${url}/up`, { method: 'POST', body, headers })
    return [res.status, await res.json()]
  }
  assert.deepEqual(await post(form([['a', Buffer.concat([PNG, PNG]), 'a.png'], ['b', '<svg>', 'b.png', 'image/png']])), [413, { error: 'Request body too large' }])
  assert.deepEqual(await post(form([['a', Buffer.concat([PNG, Buffer.alloc(1200)]), 'a.png']])), [422, { errors: { a: ['The file must be 4 KB or smaller.'] } }])
  assert.deepEqual(await post(form([['b', '<svg>', 'b.png', 'image/png']])), [422, { errors: { b: ["This type of file isn't allowed."] } }])
  assert.deepEqual(await post(form([['a', PNG, 'a.png'], ['b', PNG.subarray(0, 600), 'b.png']])), [422, { errors: { b: ['Only one file can be uploaded.'] } }])
  assert.deepEqual(await post(form([['t', 'x'.repeat(2100)]])), [413, { error: 'Request body too large' }])
  assert.deepEqual(await post('--b\r\n', { 'content-type': 'multipart/form-data; boundary=b' }), [400, { error: 'Invalid form data' }])
  assert.deepEqual(await post('x', { 'content-type': 'multipart/form-data' }), [400, { error: 'Invalid form data' }])
  assert.equal(ran, 0)
  assert.deepEqual(await fs.readdir(path.join(dir, 'storage', 'tmp')), [])
})

test('a client that stops sending gets a 408, one that goes away leaves nothing', async (t) => {
  const { dir, port } = await app(t, (r) => r.post('/up', upload(), (req, res) => res.json({})), { bodyTimeoutMs: 300 })
  const head = 'POST /up HTTP/1.1\r\nHost: x\r\nContent-Type: multipart/form-data; boundary=b\r\nContent-Length: 50000\r\n\r\n--b\r\nContent-Disposition: form-data; name="f"; filename="a.txt"\r\n\r\n' + 'x'.repeat(2000)
  const send = (after) =>
    new Promise((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => socket.write(head))
      let text = ''
      socket.on('data', (d) => (text += d))
      socket.on('error', () => {})
      socket.on('close', () => resolve(text))
      after?.(socket)
    })
  assert.match(await send(), /^HTTP\/1\.1 408 [^]*Request body took too long/)
  await send((socket) => setTimeout(() => socket.destroy(), 80))
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.deepEqual(await fs.readdir(path.join(dir, 'storage', 'tmp')), [])
})

test('a guard runs before the files are read, or the app does not start', async (t) => {
  const handler = (req, res) => res.json({ files: req.files.length })
  const secret = 'a-secret-that-is-long-enough-for-this-0123456789'
  assert.throws(() => new Router().post('/up', upload(), requireAuth(handler, secret)), /POST \/up: upload\(\) comes before the route's guard/)
  const { url } = await app(t, (r) => r.post('/up', requireAuth(upload(), secret), handler))
  const res = await fetch(`${url}/up`, { method: 'POST', body: form([['a', PNG, 'a.png']]) })
  assert.deepEqual([res.status, res.headers.get('connection'), await res.json()], [401, 'close', { error: 'Not authenticated.' }])
})
