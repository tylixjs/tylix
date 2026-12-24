// pg is imported on connect(), so apps on other drivers never load it.
import { AsyncLocalStorage } from 'node:async_hooks'
import { DatabaseAdapter } from './DatabaseAdapter.js'
import { normalizeDatabaseError, refuseSessionChange } from './DatabaseError.js'
import { emitQuery, hasQueryListeners } from '../instrumentation.js'

const COLUMN_TYPES = {
  increments: 'SERIAL PRIMARY KEY',
  string: 'TEXT',
  text: 'TEXT',
  boolean: 'BOOLEAN',
  integer: 'INTEGER',
  float: 'DOUBLE PRECISION',
  date: 'DATE',
  datetime: 'TIMESTAMP',
  json: 'JSONB',
  timestamp: 'TIMESTAMP',
}

export function toPositionalPlaceholders(sql) {
  let index = 0
  return sql.replace(/\?/g, () => `$${++index}`)
}

export function ensureReturningId(sql) {
  const isInsert = /^\s*INSERT\s+INTO/i.test(sql)
  const hasReturning = /RETURNING/i.test(sql)
  if (isInsert && !hasReturning) {
    return `${sql.trim().replace(/;$/, '')} RETURNING id`
  }
  return sql
}

const TIMESTAMP = 1114
const TIMESTAMPTZ = 1184
const DATE = 1082

// TIMESTAMP and DATE hold no time zone. Tylix writes UTC, so they are read as
// UTC: pg would take them for this machine's local time. A parser the app set
// with pg.types.setTypeParser() that gives something other than a Date stays.
export function utcTypes(types) {
  const withOffset = types.getTypeParser(TIMESTAMPTZ, 'text')
  const parsers = new Map()
  const readAsUtc = (oid, sample, offset) => {
    const own = types.getTypeParser(oid, 'text')
    if (!(own(sample) instanceof Date)) return
    // "44-03-15 BC": the offset goes before BC. "infinity" has none.
    parsers.set(oid, (value) => (/infinity$/.test(value) ? own(value) : withOffset(value.replace(/( BC)?$/, `${offset}$1`))))
  }
  readAsUtc(TIMESTAMP, '2026-01-01 00:00:00', '+00')
  readAsUtc(DATE, '2026-01-01', ' 00:00:00+00')
  return {
    getTypeParser: (oid, format) => (format !== 'binary' && parsers.get(oid)) || types.getTypeParser(oid, format),
  }
}

// A Date goes out as its UTC time. pg writes it in local time with an offset,
// which a TIMESTAMP column drops.
function utcParam(value) {
  if (Array.isArray(value)) return value.map(utcParam)
  return value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : value
}

export class PostgresAdapter extends DatabaseAdapter {
  // RETURNING * (CockroachDB too).
  get supportsReturning() {
    return true
  }

  constructor({ connectionString, host, port, user, password, database, ssl, poolMax, readOnly = false, queryTimeoutMs = 0, connectTimeoutMs } = {}) {
    super()
    this.readOnly = Boolean(readOnly)
    this.config = connectionString
      ? { connectionString }
      : { host, port, user, password, database }
    if (ssl !== undefined) this.config.ssl = ssl
    // DATABASE_POOL_MAX; 10 (pg's own default) as on the Rust and Go servers.
    this.config.max = poolMax ?? 10
    if (connectTimeoutMs) this.config.connectionTimeoutMillis = connectTimeoutMs
    // DATABASE_QUERY_TIMEOUT_MS: the server stops a statement that runs longer.
    this.queryTimeoutMs = queryTimeoutMs
    this.pool = null
    // The connection of the transaction the current code runs in, if any.
    // Per async context, so concurrent requests never share a transaction.
    this.tx = new AsyncLocalStorage()
  }

  get dialect() {
    return 'postgres'
  }

  // The name errors, metrics and banners use.
  get driverName() {
    return 'postgres'
  }

  // Session setup for each new pooled connection (CockroachAdapter).
  // pg runs a client's queries in order, so these finish before any
  // query the app sends on that client.
  onConnect() {}

  async connect() {
    const { default: pg } = await import('pg')
    this.pool = new pg.Pool({
      ...this.config,
      types: utcTypes(pg.types),
      // Runs before a new connection is handed out; a connection that
      // can't be made read-only is thrown away, never used.
      ...(this.readOnly
        ? {
            verify: (client, done) => {
              client.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY').then(() => done(), done)
            },
          }
        : {}),
    })
    this.pool.on('connect', (client) => {
      Promise.resolve(this.onConnect(client)).catch(() => {})
      // The same for what the server fills in, such as CURRENT_TIMESTAMP.
      client.query("SET TIME ZONE 'UTC'").catch(() => {})
      if (this.queryTimeoutMs > 0) client.query(`SET statement_timeout = ${Number(this.queryTimeoutMs)}`).catch(() => {})
    })
    // An idle connection that breaks (the server restarts) is dropped from
    // the pool; without a listener it would end the process.
    this.pool.on('error', () => {})
    try {
      // pg connects lazily, so test it now. A wrong password or a
      // stopped server should fail at startup, not on the first request.
      const client = await this.pool.connect()
      client.release()
    } catch (err) {
      const error = normalizeDatabaseError(this.driverName, err)
      const { host, port, user, database } = this.config
      error.detail = this.config.connectionString
        ? 'Using DATABASE_URL connection string'
        : `Tried ${host}:${port} as "${user}", database "${database}"`
      await this.pool.end().catch(() => {})
      this.pool = null
      throw error
    }
    return this
  }

  async close() {
    if (this.pool) {
      await this.pool.end()
      this.pool = null
    }
  }

  // where(col, 'like', ...) matches regardless of case on every driver
  // (MySQL, SQLite and MongoDB already do); PostgreSQL's LIKE doesn't.
  get likeOperator() {
    return 'ILIKE'
  }

  quoteIdentifier(name) {
    return `"${name.replace(/"/g, '""')}"`
  }

  ensureConnected() {
    if (!this.pool) {
      throw new Error('PostgresAdapter is not connected. Call connect() first.')
    }
  }

  // The one place every statement runs through. `sql` here is the final
  // SQL (with $1, $2 placeholders), exactly what PostgreSQL received.
  async execute(sql, params = []) {
    this.ensureConnected()
    if (this.readOnly) refuseSessionChange(this.driverName, sql, params)
    const values = params.map(utcParam)
    const timed = hasQueryListeners()
    const start = timed ? performance.now() : 0
    try {
      const result = await (this.tx.getStore() ?? this.pool).query(sql, values)
      if (timed) emitQuery({ driver: this.driverName, sql, durationMs: performance.now() - start })
      return result
    } catch (err) {
      if (timed) emitQuery({ driver: this.driverName, sql, durationMs: performance.now() - start, error: err })
      throw normalizeDatabaseError(this.driverName, err, { sql, params })
    }
  }

  // Runs fn on a connection of its own inside BEGIN/COMMIT; ROLLBACK when
  // it throws. Only statements made by fn (and what it awaits) use that
  // connection: other requests running meanwhile are unaffected. A
  // transaction() inside another joins it.
  //   await db.transaction(async () => {
  //     await Account.update(from, { balance: a - 10 })
  //     await Account.update(to, { balance: b + 10 })
  //   })
  async transaction(fn) {
    this.ensureConnected()
    if (this.tx.getStore()) return fn()
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const result = await this.tx.run(client, fn)
      await client.query('COMMIT')
      return result
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      throw err
    } finally {
      client.release()
    }
  }

  poolStats() {
    if (!this.pool) return null
    const { totalCount, idleCount } = this.pool
    return { used: totalCount - idleCount, idle: idleCount, max: this.config.max }
  }

  // LISTEN on a connection of its own, outside the pool: onMessage(payload)
  // for each NOTIFY on the channel, onEnd() when the connection is lost.
  // It doesn't keep the process running. PostgreSQL only.
  async listen(channel, onMessage, onEnd = () => {}) {
    this.ensureConnected()
    const { default: pg } = await import('pg')
    const { max, ...config } = this.config
    const client = new pg.Client({ ...config, keepAlive: true })
    let ended = false
    const end = () => {
      if (ended) return
      ended = true
      onEnd()
    }
    client.on('error', end)
    client.on('end', end)
    client.on('notification', (message) => onMessage(message.payload ?? ''))
    try {
      await client.connect()
      client.unref()
      await client.query(`LISTEN ${this.quoteIdentifier(channel)}`)
    } catch (err) {
      ended = true
      await client.end().catch(() => {})
      throw normalizeDatabaseError(this.driverName, err)
    }
    return {
      close: async () => {
        ended = true
        await client.end().catch(() => {})
      },
    }
  }

  async run(sql, params = []) {
    const result = await this.execute(
      toPositionalPlaceholders(ensureReturningId(sql)),
      params,
    )
    const lastInsertRowid = result.rows[0]?.id
    return { ...result, lastInsertRowid }
  }

  async get(sql, params = []) {
    const result = await this.execute(toPositionalPlaceholders(sql), params)
    return result.rows[0] ?? null
  }

  async all(sql, params = []) {
    const result = await this.execute(toPositionalPlaceholders(sql), params)
    return result.rows
  }

  async count(table) {
    const result = await this.execute(`SELECT COUNT(*) as count FROM ${table}`)
    return Number(result.rows[0].count)
  }

  async paginate(table, limit, offset) {
    const result = await this.execute(
      `SELECT * FROM ${table} ORDER BY id ASC LIMIT $1 OFFSET $2`,
      [limit, offset],
    )
    return result.rows
  }

  async listTables() {
    const result = await this.execute(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
    )
    return result.rows.map((r) => r.tablename)
  }

  columnType(logicalType) {
    const sql = COLUMN_TYPES[logicalType]
    if (!sql) {
      throw new Error(
        `PostgresAdapter has no mapping for column type "${logicalType}"`,
      )
    }
    return sql
  }
}