import { getStore } from '../store/index.js'

// The app cache, kept in the app's store (STORE_DRIVER), so every worker
// and server shares it.
//
//   const stats = await cache.remember('stats:home', 60, () => computeStats())
//   await cache.forget('stats:home')
//   await cache.clear('user:')            // every key starting with user:
//
// Values are stored as JSON. null means "not cached", so caching null
// has no effect.

const key = (name) => `cache:${name}`
const ttl = (seconds) => (seconds ? { ttlMs: seconds * 1000 } : {})
// remember(): the lock a process holds while it computes a value, so
// other workers and servers wait for it instead of computing it too; and,
// with { stale }, the mark that the value is still fresh. The same keys
// on Node, Rust and Go.
const lockKey = (name) => `cache-lock:${name}`
const freshKey = (name) => `cache-fresh:${name}`
// A lock is let go after this long, in case its process died.
export const LOCK_MS = 10_000
const POLL_MS = 50

// remember() calls already computing a key in this process; the others
// wait for that result instead of computing it again.
const computing = new Map()

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const shared = (store) => Boolean(store.driver) && store.driver !== 'memory'

export const cache = {
  // ttlSeconds omitted or null = never expires
  async set(name, value, ttlSeconds = null) {
    await getStore().set(key(name), value, ttl(ttlSeconds))
    return value
  },

  async get(name) {
    return getStore().get(key(name))
  },

  async has(name) {
    return (await getStore().get(key(name))) !== null
  },

  async forget(name) {
    await getStore().delete(key(name))
    await getStore().delete(freshKey(name))
    return true
  },

  // Clears everything, or -- if a prefix is given -- only keys starting
  // with it (cache.clear('user:') drops every per-user entry).
  async clear(prefix = '') {
    const count = await getStore().deletePrefix(key(prefix ?? ''))
    await getStore().deletePrefix(freshKey(prefix ?? ''))
    return count
  },

  // The cached value, or compute() it, cache it and return it. One
  // process computes a missing value at a time; the others (workers and
  // servers sharing the store) wait for its result.
  //
  // { stale: seconds }: after ttlSeconds the value is still answered for
  // that much longer while one process computes the next one in the
  // background (stale-while-revalidate), so no request waits for it.
  async remember(name, ttlSeconds, compute, { stale = 0 } = {}) {
    const store = getStore()
    const hit = await store.get(key(name))
    if (hit !== null) {
      if (stale > 0 && ttlSeconds && (await store.get(freshKey(name))) === null) {
        refresh(store, name, ttlSeconds, stale, compute, hit).catch(() => {})
      }
      return hit
    }
    return refresh(store, name, ttlSeconds, stale, compute)
  },
}

// Computes the value once in this process, and, with a shared store, once
// across processes: the one that takes the lock computes, the others wait
// for the value (or compute it themselves if the lock runs out). A
// background refresh (staleHit set) leaves it to the lock's holder.
function refresh(store, name, ttlSeconds, stale, compute, staleHit = null) {
  if (computing.has(name)) return computing.get(name)
  const pending = (async () => {
    try {
      let locked = false
      if (shared(store)) {
        locked = (await store.increment(lockKey(name), { ttlMs: LOCK_MS })) === 1
        if (!locked && staleHit !== null) return staleHit
        if (!locked) {
          const waited = await waitFor(store, name, ttlSeconds, stale)
          if (waited !== null) return waited
        }
      }
      try {
        const value = await compute()
        if (value !== null && value !== undefined) {
          const keep = stale > 0 && ttlSeconds ? ttlSeconds + stale : ttlSeconds
          await store.set(key(name), value, ttl(keep))
          if (stale > 0 && ttlSeconds) await store.set(freshKey(name), 1, ttl(ttlSeconds))
        }
        return value
      } finally {
        if (locked) await store.delete(lockKey(name)).catch(() => {})
      }
    } finally {
      computing.delete(name)
    }
  })()
  computing.set(name, pending)
  return pending
}

// Another process holds the lock: its value, once written. A stale value
// counts while the lock is held (it is refreshed in the background).
async function waitFor(store, name, ttlSeconds, stale) {
  const until = Date.now() + LOCK_MS
  while (Date.now() < until) {
    const value = await store.get(key(name))
    if (value !== null) {
      if (!(stale > 0 && ttlSeconds)) return value
      if ((await store.get(freshKey(name))) !== null) return value
    }
    if ((await store.get(lockKey(name))) === null) return value
    await sleep(POLL_MS)
  }
  return null
}
