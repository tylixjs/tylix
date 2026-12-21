import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cache } from './Cache.js'
import { setStore } from '../store/index.js'
import { createMemoryStore } from '../store/memory.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// One memory store seen as a shared one (database or redis): what every
// worker and server would see.
function sharedStore() {
  return { ...createMemoryStore(), driver: 'redis' }
}

test('with a shared store, another process holding the lock computes; this one waits for its value', async (t) => {
  const store = sharedStore()
  setStore(store)
  t.after(() => setStore(null))
  // Another worker took the lock and writes the value a little later.
  assert.equal(await store.increment('cache-lock:stats', { ttlMs: 10_000 }), 1)
  setTimeout(async () => {
    await store.set('cache:stats', { n: 7 }, { ttlMs: 60_000 })
    await store.delete('cache-lock:stats')
  }, 120)
  let calls = 0
  const value = await cache.remember('stats', 60, () => (calls++, { n: 1 }))
  assert.deepEqual(value, { n: 7 })
  assert.equal(calls, 0, 'not computed here')
})

test('a lock left by a process that died is not waited on forever: its owner gone, this one computes', async (t) => {
  const store = sharedStore()
  setStore(store)
  t.after(() => setStore(null))
  await store.increment('cache-lock:gone', { ttlMs: 150 })
  const value = await cache.remember('gone', 60, () => 'mine')
  assert.equal(value, 'mine')
  assert.equal(await store.get('cache-lock:gone'), null, 'the lock is let go')
})

test('the lock is taken and let go around compute(), once per process', async (t) => {
  const store = sharedStore()
  setStore(store)
  t.after(() => setStore(null))
  let calls = 0
  const compute = async () => {
    calls++
    assert.equal(await store.get('cache-lock:list'), 1, 'locked while computing')
    await sleep(20)
    return [1, 2]
  }
  const [a, b] = await Promise.all([cache.remember('list', 60, compute), cache.remember('list', 60, compute)])
  assert.deepEqual(a, [1, 2])
  assert.deepEqual(b, [1, 2])
  assert.equal(calls, 1)
  assert.equal(await store.get('cache-lock:list'), null)
})

test('{ stale }: an old value is answered at once and computed again in the background', async (t) => {
  const store = sharedStore()
  setStore(store)
  t.after(() => setStore(null))
  let n = 0
  const compute = async () => {
    await sleep(30)
    return ++n
  }
  assert.equal(await cache.remember('count', 60, compute, { stale: 30 }), 1)
  assert.equal(await store.get('cache-fresh:count'), 1)
  // Fresh: the cached value, nothing computed.
  assert.equal(await cache.remember('count', 60, compute, { stale: 30 }), 1)
  assert.equal(n, 1)
  // Past its ttl: the old value at once, the new one computed meanwhile.
  await store.delete('cache-fresh:count')
  assert.equal(await cache.remember('count', 60, compute, { stale: 30 }), 1)
  await sleep(80)
  assert.equal(n, 2)
  assert.equal(await cache.get('count'), 2)
  assert.equal(await store.get('cache-fresh:count'), 1)
  // forget() drops the mark too.
  await cache.forget('count')
  assert.equal(await store.get('cache-fresh:count'), null)
})

test('{ stale }: another process refreshing in the background is left to it', async (t) => {
  const store = sharedStore()
  setStore(store)
  t.after(() => setStore(null))
  await store.set('cache:feed', 'old', { ttlMs: 60_000 })
  await store.increment('cache-lock:feed', { ttlMs: 10_000 })
  let calls = 0
  assert.equal(await cache.remember('feed', 10, () => (calls++, 'new'), { stale: 60 }), 'old')
  await sleep(30)
  assert.equal(calls, 0)
})

test('with the memory store, no lock is used', async (t) => {
  const store = createMemoryStore()
  setStore({ ...store, driver: 'memory', increment: () => assert.fail('no lock with the memory store') })
  t.after(() => setStore(null))
  assert.equal(await cache.remember('m', 60, () => 'v'), 'v')
})
