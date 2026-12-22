import { ConnectionManager, MongoAdapter, MysqlAdapter, PostgresAdapter } from '@tylix/orm'
import { NOTIFY_CHANNEL, createListener } from './listen.js'
import { createMemoryStore } from './memory.js'

// Keeps values in the app's own database (table tylix_store), so every
// process and server using that database shares them, with nothing new to
// run. Messages go through table tylix_events. On PostgreSQL its subscribers
// are told about new rows (listen.js); on other databases they poll the
// table, every 250ms by default. For heavy traffic use Redis.
//
// Tables are created on first use. On MongoDB values work, messages don't
// (use Redis).
//
// On a read-only connection (TYLIX_DB_READ_ONLY=1) nothing is written to the
// tables: writes, counters and messages stay in this process's memory, and
// get() looks there first, then in the table.

const STORE = 'tylix_store'
const EVENTS = 'tylix_events'
const EVENT_TTL_MS = 60_000
// How often the table is read while notifications arrive: for messages of a
// server that sends none (an older version, during a deploy).
const BACKUP_POLL_MS = 5000
const POLL_ROWS = 500
// Expired values are deleted at most this often per process, after a
// write, in the background. Without it, keys nobody reads again (a rate
// limit's window for one IP, an expired session) would stay forever.
const SWEEP_EVERY_MS = 60_000
const INDEXES = [
  { table: STORE, name: 'tylix_store_expires_at', column: 'expires_at' },
  { table: EVENTS, name: 'tylix_events_created_at', column: 'created_at' },
]

// Several processes start at once and race to create the same table or
// index. The loser gets "already exists" (or, on PostgreSQL, a duplicate
// key in the catalog, 23505): the object is there, which is all we need.
function alreadyExists(err) {
  const codes = [err?.code, err?.cause?.code].map(String)
  if (codes.some((code) => code === '23505' || code === '42P07' || code === 'ER_DUP_KEYNAME' || code === 'ER_TABLE_EXISTS_ERROR')) return true
  return /already exists|duplicate key name/i.test(`${err?.message} ${err?.cause?.message ?? ''}`)
}

async function createIfMissing(db, sql, params) {
  try {
    await db.run(sql, params)
  } catch (err) {
    if (!alreadyExists(err)) throw err
  }
}

async function ensureIndex(db, dialect, q, { table, name, column }) {
  if (dialect === 'mysql') {
    // MySQL has no CREATE INDEX IF NOT EXISTS (MariaDB does).
    const row = await db.get(
      'SELECT COUNT(*) AS n FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?',
      [table, name],
    )
    if (Number(row?.n ?? row?.N ?? 0) > 0) return
    await createIfMissing(db, `CREATE INDEX ${q(name)} ON ${q(table)} (${q(column)})`)
    return
  }
  await createIfMissing(db, `CREATE INDEX IF NOT EXISTS ${q(name)} ON ${q(table)} (${q(column)})`)
}

function dialectOf(adapter) {
  if (adapter instanceof PostgresAdapter) return 'postgres' // CockroachDB too
  if (adapter instanceof MysqlAdapter) return 'mysql'
  if (adapter instanceof MongoAdapter) return 'mongo'
  return 'sqlite'
}

const rowExpired = (row) => row.expires_at !== null && row.expires_at !== undefined && Number(row.expires_at) <= Date.now()

// CockroachDB speaks PostgreSQL's protocol but has no LISTEN/NOTIFY.
const canNotify = (adapter) => adapter instanceof PostgresAdapter && adapter.dialect === 'postgres'

export function createDatabaseStore({ adapter: given, pollMs = 250, backupPollMs = BACKUP_POLL_MS, sweepMs = SWEEP_EVERY_MS, listener: listenerOptions } = {}) {
  const adapter = () => given ?? ConnectionManager.getAdapter()
  let ready = null
  const q = (name) => adapter().quoteIdentifier(name)

  function setup() {
    if (ready) return ready
    const attempt = (async () => {
      const db = adapter()
      const dialect = dialectOf(db)
      if (dialect === 'mongo') {
        await db.db.collection(STORE).createIndex({ key: 1 }, { unique: true })
        await db.db.collection(STORE).createIndex({ expires_at: 1 })
        return
      }
      const bigint = dialect === 'sqlite' ? 'INTEGER' : 'BIGINT'
      const keyType = dialect === 'mysql' ? 'VARCHAR(255)' : 'TEXT'
      const text = dialect === 'mysql' ? 'MEDIUMTEXT' : 'TEXT'
      const increments = db.columnType('increments')
      await createIfMissing(db, `CREATE TABLE IF NOT EXISTS ${q(STORE)} (${q('key')} ${keyType} PRIMARY KEY, ${q('value')} ${text}, ${q('expires_at')} ${bigint})`)
      await createIfMissing(db, `CREATE TABLE IF NOT EXISTS ${q(EVENTS)} (${q('id')} ${increments}, ${q('channel')} ${keyType}, ${q('message')} ${text}, ${q('created_at')} ${bigint})`)
      for (const index of INDEXES) await ensureIndex(db, dialect, q, index)
    })()
    // A failure (the database not up yet) is retried by the next call
    // instead of breaking the store for the life of the process.
    attempt.catch(() => {
      if (ready === attempt) ready = null
    })
    ready = attempt
    return attempt
  }

  const expiry = (ttlMs) => (ttlMs ? Date.now() + ttlMs : null)

  async function getRow(key) {
    await setup()
    const db = adapter()
    if (dialectOf(db) === 'mongo') return db.db.collection(STORE).findOne({ key })
    return db.get(`SELECT ${q('value')}, ${q('expires_at')} FROM ${q(STORE)} WHERE ${q('key')} = ?`, [key])
  }

  async function upsert(key, value, expiresAt) {
    await setup()
    const db = adapter()
    const dialect = dialectOf(db)
    if (dialect === 'mongo') {
      await db.db.collection(STORE).updateOne({ key }, { $set: { key, value, expires_at: expiresAt } }, { upsert: true })
      return
    }
    const params = [key, value, expiresAt]
    if (dialect === 'mysql') {
      await db.run(`INSERT INTO ${q(STORE)} (${q('key')}, ${q('value')}, ${q('expires_at')}) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE ${q('value')} = VALUES(${q('value')}), ${q('expires_at')} = VALUES(${q('expires_at')})`, params)
      return
    }
    await db.get(
      `INSERT INTO ${q(STORE)} (${q('key')}, ${q('value')}, ${q('expires_at')}) VALUES (?, ?, ?) ON CONFLICT (${q('key')}) DO UPDATE SET ${q('value')} = excluded.${q('value')}, ${q('expires_at')} = excluded.${q('expires_at')} RETURNING ${q('key')}`,
      params,
    )
  }

  async function remove(key) {
    await setup()
    const db = adapter()
    if (dialectOf(db) === 'mongo') await db.db.collection(STORE).deleteOne({ key })
    else await db.run(`DELETE FROM ${q(STORE)} WHERE ${q('key')} = ?`, [key])
  }

  // Deletes every expired value. Runs after a write at most once per
  // sweepMs (a minute), without the write waiting for it.
  let lastSweep = Date.now()
  let sweeping = null
  async function sweepExpired() {
    const db = adapter()
    const now = Date.now()
    if (dialectOf(db) === 'mongo') {
      return (await db.db.collection(STORE).deleteMany({ expires_at: { $ne: null, $lte: now } })).deletedCount
    }
    const result = await db.run(`DELETE FROM ${q(STORE)} WHERE ${q('expires_at')} IS NOT NULL AND ${q('expires_at')} <= ?`, [now])
    return Number(result?.changes ?? result?.rowCount ?? result?.affectedRows ?? 0)
  }
  function maybeSweep() {
    if (sweeping || Date.now() - lastSweep < sweepMs) return
    lastSweep = Date.now()
    sweeping = sweepExpired()
      .catch(() => {}) // the database is briefly unavailable: next time
      .finally(() => {
        sweeping = null
      })
  }

  let published = 0
  async function prune() {
    await adapter().run(`DELETE FROM ${q(EVENTS)} WHERE ${q('created_at')} < ?`, [Date.now() - EVENT_TTL_MS])
  }

  const subscriptions = new Map() // channel -> Set(listener)
  let poller = null
  let listener = null
  let lastId = null
  // Ids of the newest messages delivered. Two messages can commit in the
  // other order than their ids, so one below lastId may still be new.
  const delivered = new Set()

  function deliver(row) {
    const id = Number(row.id)
    if (delivered.has(id)) return
    delivered.add(id)
    if (delivered.size > 2 * POLL_ROWS) delivered.delete(delivered.values().next().value)
    const listeners = subscriptions.get(row.channel)
    if (!listeners) return
    const message = JSON.parse(row.message)
    for (const listener of listeners) listener(message)
  }

  const eventColumns = () => `SELECT ${q('id')}, ${q('channel')}, ${q('message')} FROM ${q(EVENTS)}`

  async function poll() {
    const db = adapter()
    if (lastId === null) {
      const row = await db.get(`SELECT MAX(${q('id')}) AS ${q('last')} FROM ${q(EVENTS)}`)
      lastId = Number(row?.last ?? 0)
      return
    }
    let rows
    do {
      rows = await db.all(`${eventColumns()} WHERE ${q('id')} > ? ORDER BY ${q('id')} LIMIT ${POLL_ROWS}`, [lastId])
      for (const row of rows) {
        lastId = Number(row.id)
        deliver(row)
      }
    } while (rows.length === POLL_ROWS)
  }

  // One read at a time; a message announced during one gets another.
  const late = new Set()
  let reading = false
  let readAgain = false
  async function read() {
    if (reading) {
      readAgain = true
      return
    }
    reading = true
    try {
      do {
        readAgain = false
        await poll()
        for (const id of late) {
          late.delete(id)
          const row = await adapter().get(`${eventColumns()} WHERE ${q('id')} = ?`, [id])
          if (row) deliver(row)
        }
      } while (readAgain)
    } catch {
      // the database is briefly unavailable: try again next tick
    } finally {
      reading = false
    }
  }

  function pollEvery(ms) {
    clearInterval(poller)
    poller = setInterval(read, ms)
    poller.unref()
  }

  // The first subscribe() of the process: from the newest message on.
  let starting = null
  async function startReading() {
    await poll()
    pollEvery(pollMs)
    if (!canNotify(adapter())) return
    listener = createListener({
      ...listenerOptions,
      adapter,
      wake,
      up(arriving) {
        pollEvery(arriving ? backupPollMs : pollMs)
        void read() // whatever came in between
      },
    })
    void listener.start()
  }

  function wake(id) {
    if (id <= lastId) {
      if (delivered.has(id)) return
      late.add(id)
    }
    void read()
  }

  const store = {
    driver: 'database',
    shared: true,
    async get(key) {
      const row = await getRow(key)
      if (!row) return null
      if (rowExpired(row)) {
        await remove(key)
        return null
      }
      return JSON.parse(row.value)
    },
    async set(key, value, { ttlMs } = {}) {
      await upsert(key, JSON.stringify(value), expiry(ttlMs))
      maybeSweep()
    },
    // Deletes every expired value now; returns how many. Also runs on its
    // own, at most once a minute, after writes.
    async sweep() {
      await setup()
      lastSweep = Date.now()
      return sweepExpired()
    },
    delete: remove,
    async deletePrefix(prefix) {
      await setup()
      const db = adapter()
      if (dialectOf(db) === 'mongo') {
        const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        return (await db.db.collection(STORE).deleteMany({ key: { $regex: `^${escaped}` } })).deletedCount
      }
      // "!" escapes LIKE wildcards: a backslash would itself need escaping on MySQL.
      const pattern = prefix.replace(/[!%_]/g, (c) => `!${c}`) + '%'
      const result = await db.run(`DELETE FROM ${q(STORE)} WHERE ${q('key')} LIKE ? ESCAPE '!'`, [pattern])
      return Number(result?.changes ?? result?.rowCount ?? result?.affectedRows ?? 0)
    },
    // One statement per call, so concurrent increments from any number of
    // processes are counted exactly (MySQL and MongoDB: the returned value
    // can be off by concurrent increments, the stored count is exact).
    async increment(key, { by = 1, ttlMs } = {}) {
      await setup()
      maybeSweep()
      const db = adapter()
      const dialect = dialectOf(db)
      const now = Date.now()
      const freshExpiry = expiry(ttlMs)
      if (dialect === 'mongo') {
        const collection = db.db.collection(STORE)
        await collection.deleteOne({ key, expires_at: { $ne: null, $lte: now } })
        const doc = await collection.findOneAndUpdate(
          { key },
          { $inc: { count: by }, $setOnInsert: { key, expires_at: freshExpiry } },
          { upsert: true, returnDocument: 'after' },
        )
        const count = (doc?.value ?? doc)?.count ?? by
        await collection.updateOne({ key }, { $set: { value: JSON.stringify(count) } })
        return count
      }
      const isExpired = `${q(STORE)}.${q('expires_at')} IS NOT NULL AND ${q(STORE)}.${q('expires_at')} <= ?`
      if (dialect === 'mysql') {
        await db.run(
          `INSERT INTO ${q(STORE)} (${q('key')}, ${q('value')}, ${q('expires_at')}) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE ${q('value')} = IF(${q('expires_at')} IS NOT NULL AND ${q('expires_at')} <= ?, ?, CAST(${q('value')} AS SIGNED) + ?), ${q('expires_at')} = IF(${q('expires_at')} IS NOT NULL AND ${q('expires_at')} <= ?, ?, ${q('expires_at')})`,
          [key, String(by), freshExpiry, now, String(by), by, now, freshExpiry],
        )
        const row = await db.get(`SELECT ${q('value')} FROM ${q(STORE)} WHERE ${q('key')} = ?`, [key])
        return Number(row.value)
      }
      const row = await db.get(
        `INSERT INTO ${q(STORE)} (${q('key')}, ${q('value')}, ${q('expires_at')}) VALUES (?, ?, ?) ON CONFLICT (${q('key')}) DO UPDATE SET ${q('value')} = CASE WHEN ${isExpired} THEN ? ELSE CAST(CAST(${q(STORE)}.${q('value')} AS INTEGER) + CAST(? AS INTEGER) AS TEXT) END, ${q('expires_at')} = CASE WHEN ${isExpired} THEN ? ELSE ${q(STORE)}.${q('expires_at')} END RETURNING ${q('value')}`,
        [key, String(by), freshExpiry, now, String(by), by, now, freshExpiry],
      )
      return Number(row.value)
    },
    async publish(channel, message) {
      await setup()
      const db = adapter()
      if (dialectOf(db) === 'mongo') throw new Error('The database store cannot send messages on MongoDB. Use STORE_DRIVER=redis.')
      const insert = `INSERT INTO ${q(EVENTS)} (${q('channel')}, ${q('message')}, ${q('created_at')}) VALUES (?, ?, ?)`
      const params = [channel, JSON.stringify(message), Date.now()]
      // Sent when the row is committed, with it or not at all.
      if (canNotify(db)) await db.get(`WITH added AS (${insert} RETURNING ${q('id')}) SELECT pg_notify('${NOTIFY_CHANNEL}', CAST(${q('id')} AS TEXT)) AS sent FROM added`, params)
      else await db.run(insert, params)
      if (++published % 100 === 0) await prune()
    },
    async subscribe(channel, onMessage) {
      await setup()
      if (dialectOf(adapter()) === 'mongo') throw new Error('The database store cannot receive messages on MongoDB. Use STORE_DRIVER=redis.')
      if (!subscriptions.has(channel)) subscriptions.set(channel, new Set())
      subscriptions.get(channel).add(onMessage)
      starting ??= startReading()
      try {
        await starting
      } catch (err) {
        starting = null // the next subscribe() tries again
        subscriptions.get(channel).delete(onMessage)
        throw err
      }
      return async () => {
        subscriptions.get(channel)?.delete(onMessage)
      }
    },
    async close() {
      await sweeping
      clearInterval(poller)
      poller = null
      starting = null
      lastId = null
      await listener?.close()
      listener = null
      subscriptions.clear()
    },
  }
  return readOnlyAware(store, adapter, q)
}

// The store as it is, until the connection turns out to be read-only.
function readOnlyAware(store, adapter, q) {
  let memory = null
  const local = () => (adapter().readOnly ? (memory ??= createMemoryStore()) : null)
  const wrapped = { ...store }
  for (const method of ['set', 'delete', 'deletePrefix', 'increment', 'publish', 'subscribe']) {
    wrapped[method] = async (...args) => (local() ?? store)[method](...args)
  }
  wrapped.sweep = async () => (local() ? 0 : store.sweep())
  wrapped.get = async (key) => {
    const own = local()
    if (!own) return store.get(key)
    const value = await own.get(key)
    return value ?? readRow(adapter(), q, key)
  }
  wrapped.close = async () => {
    await memory?.close()
    await store.close()
  }
  return wrapped
}

// A stored value, without creating the table or deleting an expired row.
async function readRow(db, q, key) {
  let row
  try {
    row =
      dialectOf(db) === 'mongo'
        ? await db.db.collection(STORE).findOne({ key })
        : await db.get(`SELECT ${q('value')}, ${q('expires_at')} FROM ${q(STORE)} WHERE ${q('key')} = ?`, [key])
  } catch (err) {
    if (err?.kind === 'missing_table') return null
    throw err
  }
  if (!row || rowExpired(row)) return null
  return JSON.parse(row.value)
}
