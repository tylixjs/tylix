import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import zlib from 'node:zlib'
import { Router } from '../router/Router.js'
import { Server } from './Server.js'
import { createResponseEncoder, responseEncoding } from './enhanceResponse.js'

const PAGE = `<!DOCTYPE html><html><body>${'<p>Tylix</p>'.repeat(200)}</body></html>`

// One raw request (fetch would decode the body and hide the encoding).
function request(port, { method = 'GET', path, headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const raw = Buffer.concat(chunks)
        const encoding = res.headers['content-encoding']
        // A HEAD answer has the headers of a compressed body, but no body.
        const body = !raw.length ? raw : encoding === 'br' ? zlib.brotliDecompressSync(raw) : encoding === 'gzip' ? zlib.gunzipSync(raw) : raw
        resolve({ status: res.statusCode, headers: res.headers, raw, text: body.toString('utf8') })
      })
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

async function serve(register, options) {
  const router = new Router()
  register(router)
  const httpServer = new Server(router, options).listen(0)
  await new Promise((resolve) => httpServer.once('listening', resolve))
  return { port: httpServer.address().port, close: () => httpServer.close() }
}

const pageRoutes = (router) => {
  router.get('/page', (req, res) => {
    res.setHeader('Content-Type', 'text/html')
    res.end(PAGE)
  })
  router.get('/page-buffer', (req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end(Buffer.from(PAGE))
  })
  router.get('/helper', (req, res) => res.html(PAGE))
  router.get('/small', (req, res) => res.html('<p>hi</p>'))
  router.get('/text', (req, res) => {
    res.setHeader('Content-Type', 'text/plain')
    res.end(PAGE)
  })
}

test('an HTML page ended in one piece is compressed: brotli first, then gzip', async () => {
  const { port, close } = await serve(pageRoutes)
  try {
    for (const path of ['/page', '/page-buffer', '/helper']) {
      const br = await request(port, { path, headers: { 'accept-encoding': 'gzip, deflate, br' } })
      assert.equal(br.headers['content-encoding'], 'br', path)
      assert.equal(br.headers.vary, 'Accept-Encoding')
      assert.equal(Number(br.headers['content-length']), br.raw.length)
      assert.ok(br.raw.length < PAGE.length / 10, `${path} was barely compressed`)
      assert.equal(br.text, PAGE)

      const gzip = await request(port, { path, headers: { 'accept-encoding': 'gzip' } })
      assert.equal(gzip.headers['content-encoding'], 'gzip', path)
      assert.equal(gzip.text, PAGE)
    }
    assert.equal((await request(port, { path: '/helper' })).headers['content-type'], 'text/html')
  } finally {
    close()
  }
})

test('HTML is sent as it is when not accepted, small, not HTML, or compression is off', async () => {
  const { port, close } = await serve(pageRoutes)
  try {
    const none = await request(port, { path: '/page', headers: { 'accept-encoding': 'identity, brotli' } })
    assert.equal(none.headers['content-encoding'], undefined)
    assert.equal(none.headers.vary, 'Accept-Encoding')
    assert.equal(none.text, PAGE)

    const small = await request(port, { path: '/small', headers: { 'accept-encoding': 'br' } })
    assert.equal(small.headers['content-encoding'], undefined)
    assert.equal(small.headers.vary, undefined)
    assert.equal(small.text, '<p>hi</p>')

    const text = await request(port, { path: '/text', headers: { 'accept-encoding': 'br' } })
    assert.equal(text.headers['content-encoding'], undefined)
  } finally {
    close()
  }

  const off = await serve(pageRoutes, { compression: false })
  try {
    const page = await request(off.port, { path: '/page', headers: { 'accept-encoding': 'br' } })
    assert.equal(page.headers['content-encoding'], undefined)
    assert.equal(page.text, PAGE)
  } finally {
    off.close()
  }
})

test('HEAD on an HTML page gets the same headers as GET and no body', async () => {
  const { port, close } = await serve(pageRoutes)
  try {
    const get = await request(port, { path: '/page', headers: { 'accept-encoding': 'br' } })
    const head = await request(port, { method: 'HEAD', path: '/page', headers: { 'accept-encoding': 'br' } })
    assert.equal(head.headers['content-encoding'], 'br')
    assert.equal(head.headers['content-length'], get.headers['content-length'])
    assert.equal(head.raw.length, 0)
  } finally {
    close()
  }
})

test('a page streamed with createResponseEncoder arrives piece by piece, compressed', async () => {
  let release
  const held = new Promise((resolve) => (release = resolve))
  const { port, close } = await serve((router) => {
    router.get('/stream', async (req, res) => {
      res.setHeader('Content-Type', 'text/html')
      const encoding = responseEncoding(res)
      res.setHeader('Content-Encoding', encoding)
      const encoder = createResponseEncoder(encoding)
      encoder.pipe(res)
      encoder.write('<!DOCTYPE html><head>')
      encoder.flushPiece()
      await held
      encoder.end('<body>done</body>')
    })
  })
  try {
    for (const encoding of ['br', 'gzip']) {
      const pieces = []
      const finished = new Promise((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port, path: '/stream', headers: { 'accept-encoding': encoding }, agent: false }, (res) => {
            assert.equal(res.headers['content-encoding'], encoding)
            const decoder = encoding === 'br' ? zlib.createBrotliDecompress() : zlib.createGunzip()
            res.pipe(decoder)
            decoder.on('data', (c) => {
              pieces.push(c.toString())
              // The head decodes on its own, before the server goes on.
              if (pieces.join('') === '<!DOCTYPE html><head>') release()
            })
            decoder.on('end', resolve)
            decoder.on('error', reject)
          })
          .on('error', reject)
      })
      await finished
      assert.equal(pieces.join(''), '<!DOCTYPE html><head><body>done</body>')
      assert.ok(pieces.length >= 2, 'the head came in a piece of its own')
    }
  } finally {
    close()
  }
})

test('a big JSON or HTML body is compressed off the event loop, and still arrives whole', async () => {
  const rows = Array.from({ length: 6000 }, (_, i) => ({ id: i, name: `row ${i}`, tags: ['a', 'b'] }))
  const bigPage = `<!DOCTYPE html><html><body>${'<p>Tylix big page</p>'.repeat(6000)}</body></html>`
  let compressingAfterJson = null
  const { port, close } = await serve((router) => {
    router.get('/rows', (req, res) => {
      res.json(rows)
      compressingAfterJson = res.compressing === true
    })
    router.get('/big-page', (req, res) => {
      res.setHeader('Content-Type', 'text/html')
      res.end(bigPage)
    })
    // The handler fails after sending: the response stays the one sent.
    router.get('/rows-then-throw', (req, res) => {
      res.json(rows)
      throw new Error('after the response')
    })
  }, { compression: true, logger: { error() {}, warn() {}, info() {}, debug() {} } })
  try {
    for (const encoding of ['br', 'gzip']) {
      const json = await request(port, { path: '/rows', headers: { 'accept-encoding': encoding } })
      assert.equal(json.status, 200)
      assert.equal(json.headers['content-encoding'], encoding)
      assert.equal(Number(json.headers['content-length']), json.raw.length)
      assert.deepEqual(JSON.parse(json.text), rows)
      assert.equal(compressingAfterJson, true)

      const page = await request(port, { path: '/big-page', headers: { 'accept-encoding': encoding } })
      assert.equal(page.headers['content-encoding'], encoding)
      assert.equal(page.text, bigPage)
    }
    const failed = await request(port, { path: '/rows-then-throw', headers: { 'accept-encoding': 'br' } })
    assert.equal(failed.status, 200)
    assert.deepEqual(JSON.parse(failed.text), rows)
    const head = await request(port, { method: 'HEAD', path: '/rows', headers: { 'accept-encoding': 'br' } })
    assert.equal(head.headers['content-encoding'], 'br')
    assert.equal(head.raw.length, 0)
  } finally {
    close()
  }
})

test('Vary keeps what the app has set', async () => {
  const { port, close } = await serve((router) => {
    for (const [path, vary] of Object.entries({ cookie: 'Cookie', two: ['Cookie', 'Origin'], there: 'accept-encoding', any: '*' })) {
      router.get(`/${path}`, (req, res) => {
        res.setHeader('Vary', vary)
        res.html(PAGE)
      })
    }
    router.get('/json', (req, res) => {
      res.setHeader('Vary', 'Origin')
      res.json({ PAGE })
    })
  })
  const vary = async (path, headers = {}) => (await request(port, { path, headers })).headers.vary
  assert.equal(await vary('/cookie'), 'Cookie, Accept-Encoding')
  assert.equal(await vary('/two'), 'Cookie, Origin, Accept-Encoding')
  assert.equal(await vary('/there'), 'accept-encoding')
  assert.equal(await vary('/any'), '*')
  assert.equal(await vary('/json'), 'Origin, Accept-Encoding')
  // And with a 304.
  const { headers } = await request(port, { path: '/cookie' })
  const again = await request(port, { path: '/cookie', headers: { 'if-none-match': headers.etag } })
  assert.deepEqual([again.status, again.headers.vary], [304, 'Cookie, Accept-Encoding'])
  close()
})
