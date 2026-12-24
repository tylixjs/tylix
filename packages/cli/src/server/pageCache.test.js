import { test } from 'node:test'
import assert from 'node:assert/strict'
import { KeptPages, cachedPage, pageCacheFor, pageCacheName, watchedLoads } from './pageCache.js'

const rule = { ttlMs: 60_000, staleMs: 0 }

test('the name of a page: the same on Node, Rust and Go', () => {
  // The same values are in page_cache.rs and page_cache_test.go.
  assert.equal(
    pageCacheName({ url: '/posts/1?page=2', origin: 'http://a.test', locale: 'fr', source: '<html></html>' }),
    'page:/posts/1?page=2:f81960f70b8d1edabd4613ab1b9bd915',
  )
  assert.ok(pageCacheName({ url: `/${'a'.repeat(400)}`, origin: '', source: '' }).length < 200)
})

test('a request with a login, a write or a long URL never uses the cache', () => {
  const req = (headers = {}, more = {}) => ({ method: 'GET', url: '/', pageCache: rule, headers, ...more })
  assert.equal(pageCacheFor(req()), rule)
  assert.equal(pageCacheFor(req({ cookie: 'theme=dark; tylix_access_token=' })), rule)
  assert.equal(pageCacheFor(req({}, { method: 'HEAD' })), rule)
  assert.equal(pageCacheFor(req({ cookie: 'theme=dark; tylix_access_token=x' })), null)
  assert.equal(pageCacheFor(req({ cookie: 'tylix_refresh_token=x' })), null)
  assert.equal(pageCacheFor(req({ authorization: 'Bearer x' })), null)
  assert.equal(pageCacheFor(req({}, { method: 'POST' })), null)
  assert.equal(pageCacheFor(req({}, { url: '/'.repeat(513) })), null)
  assert.equal(pageCacheFor(req({}, { pageCache: undefined })), null)
})

test('a page is rendered once; nothing to keep is not kept', async () => {
  let renders = 0
  const render = async () => `<p>${++renders}</p>`
  assert.deepEqual(await cachedPage(rule, 'page:/once:1', render), { html: '<p>1</p>', hit: false })
  assert.deepEqual(await cachedPage(rule, 'page:/once:1', render), { html: '<p>1</p>', hit: true })
  assert.equal(await cachedPage(rule, 'page:/none:1', async () => null), null)
  assert.deepEqual(await cachedPage(rule, 'page:/none:1', render), { html: '<p>2</p>', hit: false })
})

test('made-up addresses do not fill the store', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const kept = new KeptPages(10 * (1000 + 1024))
  const page = { ttlMs: 60_000, staleMs: 30_000 }
  let renders = 0
  const render = async () => {
    renders++
    return 'x'.repeat(1000)
  }
  const answers = []
  for (let i = 0; i < 50; i++) answers.push(await cachedPage(page, `page:/?x=${i}:1`, render, kept))
  assert.equal(answers.filter(Boolean).length, 10)
  // The others are left to be rendered once, as without a rule.
  assert.equal(renders, 10)
  assert.equal(console.warn.mock.callCount(), 1)
  assert.equal((await cachedPage(page, 'page:/?x=3:1', render, kept)).hit, true)
  // One that is there can be renewed, and expired ones make room.
  const now = Date.now()
  assert.equal(kept.hasRoom('page:/?x=3:1', now), true)
  assert.equal(kept.hasRoom('page:/new:1', now + 2000), false)
  assert.equal(kept.hasRoom('page:/new:1', now + 91_000), true)
  assert.equal(kept.size, 0)
})

test('a render that throws is no error: the page is rendered as without a rule', async (t) => {
  t.mock.method(console, 'warn', () => {})
  assert.equal(await cachedPage(rule, 'page:/broken:1', async () => Promise.reject(new Error('store down'))), null)
  assert.equal(console.warn.mock.callCount(), 1)
})

test('a load that answered 429 or 5xx is noticed', async () => {
  for (const [status, complete] of [[200, true], [401, true], [404, true], [429, false], [500, false]]) {
    const loads = watchedLoads(async () => ({ status }))
    await loads.load('/api/x')
    assert.equal(loads.complete(), complete, String(status))
  }
})
