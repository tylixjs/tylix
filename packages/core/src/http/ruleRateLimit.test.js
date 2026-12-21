import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeRouteRules } from '@tylix/router/rules'
import { Router } from '../router/Router.js'
import { Server } from './Server.js'
import { setStore } from '../store/index.js'
import { createMemoryStore } from '../store/memory.js'

const { rules } = normalizeRouteRules([{ path: '/api/limited', rateLimit: { max: 2, windowMs: 60_000 } }])

async function serve() {
  const router = new Router()
  router.get('/api/limited', (req, res) => res.json({ ok: true }))
  const httpServer = new Server(router, { routeRules: rules, logger: { info() {}, warn() {}, error() {}, isLevelEnabled: () => false } }).listen(0)
  await new Promise((resolve) => httpServer.once('listening', resolve))
  const port = httpServer.address().port
  return {
    get: () => fetch(`http://127.0.0.1:${port}/api/limited`),
    close: () => httpServer.close(),
  }
}

test('with a shared store, two servers count a route rule together, under the keys Rust and Go use', async (t) => {
  const keys = []
  const inner = createMemoryStore()
  setStore({ ...inner, driver: 'redis', increment: (key, options) => (keys.push([key, options.ttlMs]), inner.increment(key, options)) })
  t.after(() => setStore(null))
  const one = await serve()
  const two = await serve()
  t.after(() => (one.close(), two.close()))

  assert.equal((await one.get()).status, 200)
  assert.equal((await two.get()).status, 200)
  const third = await one.get()
  assert.equal(third.status, 429)
  const retry = Number(third.headers.get('retry-after'))
  assert.ok(retry >= 1 && retry <= 60, String(retry))
  assert.equal(third.headers.get('cache-control'), 'no-store')

  assert.equal(new Set(keys.map(([k]) => k)).size, 1)
  const [key, ttl] = keys[0]
  assert.match(key, /^ratelimit:rule:0:.+:\d+$/)
  assert.equal(Number(key.split(':').at(-1)) % 60_000, 0)
  assert.equal(ttl, 60_000)
})

test('a shared store that fails lets the request through', async (t) => {
  const warnings = []
  setStore({ ...createMemoryStore(), driver: 'database', increment: async () => { throw new Error('down') } })
  t.after(() => setStore(null))
  const router = new Router()
  router.get('/api/limited', (req, res) => res.json({ ok: true }))
  const logger = { info() {}, error() {}, isLevelEnabled: () => false, warn: (m) => warnings.push(m) }
  const httpServer = new Server(router, { routeRules: rules, logger }).listen(0)
  await new Promise((resolve) => httpServer.once('listening', resolve))
  t.after(() => httpServer.close())
  for (let i = 0; i < 4; i++) {
    assert.equal((await fetch(`http://127.0.0.1:${httpServer.address().port}/api/limited`)).status, 200)
  }
  assert.ok(warnings.length >= 1)
})

test('with the memory store, the rule counts in this process', async (t) => {
  setStore(null)
  const one = await serve()
  t.after(() => one.close())
  assert.equal((await one.get()).status, 200)
  assert.equal((await one.get()).status, 200)
  assert.equal((await one.get()).status, 429)
})
