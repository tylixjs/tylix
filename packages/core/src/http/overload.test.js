import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { Router } from '../router/Router.js'
import { Server } from './Server.js'
import { createOverloadGuard } from './overload.js'

const quiet = { warn() {}, info() {}, error() {}, isLevelEnabled: () => false }

const get = (url, headers = {}) =>
  new Promise((resolve, reject) => {
    http
      .get(url, { agent: false, headers }, (res) => {
        let text = ''
        res.on('data', (chunk) => (text += chunk)).on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }))
      })
      .on('error', reject)
  })

// The server is closed when the test ends, passed or failed.
async function listening(t, router, options) {
  const server = new Server(router, { logger: quiet, autoPort: false, ...options })
  const httpServer = server.listen(0)
  await new Promise((resolve) => httpServer.once('listening', resolve))
  t.after(() => {
    httpServer.close()
    httpServer.closeAllConnections()
  })
  return { server, httpServer, base: `http://127.0.0.1:${httpServer.address().port}` }
}

test('requests above MAX_IN_FLIGHT get a 503 with Retry-After; health checks and later requests do not', async (t) => {
  const router = new Router()
  let release
  const gate = new Promise((resolve) => (release = resolve))
  router.get('/api/slow', async (req, res) => {
    await gate
    res.json({ done: true })
  })
  router.get('/api/fast', (req, res) => res.json({ ok: true }))
  router.get('/health', (req, res) => res.json({ status: 'ok' }))
  const { base } = await listening(t, router, { maxInFlight: 1 })
  const slow = fetch(`${base}/api/slow`)
  await new Promise((resolve) => setTimeout(resolve, 50))

  const shed = await fetch(`${base}/api/fast`)
  assert.equal(shed.status, 503)
  assert.equal(shed.headers.get('retry-after'), '2')
  assert.equal(shed.headers.get('cache-control'), 'no-store')
  assert.equal(shed.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(await shed.json(), { error: 'The server is busy. Try again shortly.' })

  // node:http, because fetch() sets sec-fetch-mode itself.
  const page = await get(`${base}/api/fast`, { 'sec-fetch-mode': 'navigate' })
  assert.equal(page.status, 503)
  assert.match(page.text, /^<!DOCTYPE html>[\s\S]*Service unavailable/)

  assert.equal((await fetch(`${base}/health`)).status, 200)

  release()
  assert.equal((await slow).status, 200)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal((await fetch(`${base}/api/fast`)).status, 200)
})

test('a request whose client goes away stops counting', async (t) => {
  const router = new Router()
  router.get('/api/never', () => new Promise(() => {}))
  router.get('/api/fast', (req, res) => res.json({ ok: true }))
  const { server, base } = await listening(t, router, { maxInFlight: 1 })
  const request = http.get(`${base}/api/never`)
  request.on('error', () => {})
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(server.overload.inFlight, 1)
  request.destroy()
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(server.overload.inFlight, 0)
  assert.equal((await fetch(`${base}/api/fast`)).status, 200)
})

test('the event loop has to stay late: one slow call is not an overload', () => {
  let clock = 0
  const guard = createOverloadGuard({ loopDelayMs: 1000, now: () => clock })
  guard.start()
  const tick = (ms) => {
    clock += ms
    guard.check()
  }
  tick(3000) // one long synchronous call
  assert.equal(guard.overloaded, false)
  tick(250)
  tick(2000)
  tick(2000)
  assert.equal(guard.overloaded, false)
  tick(2000)
  assert.equal(guard.overloaded, true)
  tick(250) // caught up
  assert.equal(guard.overloaded, false)
  guard.stop()
})

test('headers above MAX_HEADER_BYTES get a 431', async (t) => {
  const router = new Router()
  router.get('/api/fast', (req, res) => res.json({ ok: true }))
  const { base } = await listening(t, router, {})
  const status = async (bytes) => (await get(`${base}/api/fast`, { 'x-big': 'a'.repeat(bytes) })).status
  assert.equal(await status(12 * 1024), 200)
  assert.equal(await status(20 * 1024), 431)
})

test('a handler that throws at once, or later, is answered the same way', async (t) => {
  const router = new Router()
  router.get('/api/now', () => {
    throw new Error('boom')
  })
  router.get('/api/later', async () => {
    await null
    throw new Error('boom')
  })
  const { base } = await listening(t, router, {})
  for (const path of ['/api/now', '/api/later']) {
    const res = await fetch(base + path)
    assert.equal(res.status, 500, path)
    assert.deepEqual(await res.json(), { error: 'boom' })
  }
  assert.equal((await fetch(`${base}/api/now?x=%`)).status, 500)
})
