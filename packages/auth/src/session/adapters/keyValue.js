// Sessions in any key-value store with expiry:
//
//   { get(key), set(key, value, { ttlMs }), delete(key) }
//
// That is the Tylix store (getStore()), and a few lines of glue for Redis,
// Upstash, Vercel KV, Cloudflare KV or Deno KV. Values are plain JSON.
//
// Such a store can't change a value only if it is still the same, so this
// process makes one change per user at a time: two sign-ins at once both
// end up in the user's list, and "sign out everywhere" ends every session.
// Between several server processes nothing guards against two changes
// within the same milliseconds. Use a SQL/Prisma/model adapter if you
// need that.

// Per store, so that two adapters over the same one take turns too.
const turns = new WeakMap() // store -> Map(user key -> last change)
const PATIENCE_MS = 10_000

// Nobody waits forever: a change inside a database transaction can hold up
// the one it is waiting for, when the store is in that database.
async function inTurn(store, key, change) {
  if (!turns.has(store)) turns.set(store, new Map())
  const last = turns.get(store)
  const before = last.get(key)
  let done
  const mine = new Promise((resolve) => (done = resolve))
  last.set(key, mine)
  try {
    if (before) {
      let timer
      await Promise.race([before, new Promise((resolve) => (timer = setTimeout(resolve, PATIENCE_MS)))])
      clearTimeout(timer)
    }
    return await change()
  } finally {
    done()
    if (last.get(key) === mine) last.delete(key)
  }
}

const INDEX_TTL_MS = 400 * 86400 * 1000 // as long as the longest session could live

export function keyValueAdapter(store, { prefix = 'auth:' } = {}) {
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function' || typeof store.delete !== 'function') {
    throw new TypeError('keyValueAdapter needs a store with get(key), set(key, value, { ttlMs }) and delete(key).')
  }
  const sessionKey = (id) => `${prefix}session:${id}`
  const userKey = (userId) => `${prefix}user:${encodeURIComponent(String(userId))}`
  const forUser = (userId, change) => inTurn(store, userKey(userId), change)

  const parse = (value) => (typeof value === 'string' ? JSON.parse(value) : value)
  const ttlOf = (record) => Math.max(1000, record.expiresAt - Date.now())

  async function read(id) {
    const value = await store.get(sessionKey(id))
    return value == null ? null : parse(value)
  }

  async function readIndex(userId) {
    const ids = parse(await store.get(userKey(userId)))
    return Array.isArray(ids) ? ids : []
  }

  async function writeIndex(userId, ids, ttlMs = INDEX_TTL_MS) {
    if (ids.length === 0) await store.delete(userKey(userId))
    else await store.set(userKey(userId), JSON.stringify(ids), { ttlMs })
  }

  return {
    async create(record) {
      await forUser(record.userId, async () => {
        const ttlMs = ttlOf(record)
        await store.set(sessionKey(record.id), JSON.stringify(record), { ttlMs })
        const ids = await readIndex(record.userId)
        if (!ids.includes(record.id)) ids.push(record.id)
        await writeIndex(record.userId, ids, Math.max(ttlMs, INDEX_TTL_MS))
      })
    },
    get: read,
    async update(id, patch, { expectTokenHash } = {}) {
      const owner = await read(id)
      if (!owner) return false
      return forUser(owner.userId, async () => {
        // Read again: it may have been rotated or signed out meanwhile.
        const record = await read(id)
        if (!record) return false
        if (expectTokenHash !== undefined && record.tokenHash !== expectTokenHash) return false
        const next = { ...record, ...patch }
        await store.set(sessionKey(id), JSON.stringify(next), { ttlMs: ttlOf(next) })
        return true
      })
    },
    async delete(id) {
      const record = await read(id)
      if (!record) return
      await forUser(record.userId, async () => {
        await store.delete(sessionKey(id))
        const ids = (await readIndex(record.userId)).filter((x) => x !== id)
        await writeIndex(record.userId, ids)
      })
    },
    async deleteByUser(userId, { exceptId } = {}) {
      return forUser(userId, async () => {
        const ids = await readIndex(userId)
        let count = 0
        for (const id of ids) {
          if (id === exceptId) continue
          await store.delete(sessionKey(id))
          count++
        }
        await writeIndex(userId, exceptId && ids.includes(exceptId) ? [exceptId] : [])
        return count
      })
    },
    async listByUser(userId) {
      return forUser(userId, async () => {
        const ids = await readIndex(userId)
        const records = []
        const live = []
        for (const id of ids) {
          const record = await read(id)
          if (record) {
            records.push(record)
            live.push(id)
          }
        }
        if (live.length !== ids.length) await writeIndex(userId, live)
        return records
      })
    },
  }
}
