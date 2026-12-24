// mysql2 is imported on connect(), so apps on other drivers never load it.
import { AsyncLocalStorage } from 'node:async_hooks'
import { DatabaseAdapter } from './DatabaseAdapter.js'
import { normalizeDatabaseError, refuseSessionChange } from './DatabaseError.js'
import { mysqlConnectionOptions } from './mysqlConnection.js'
import { emitQuery, hasQueryListeners } from '../instrumentation.js'

const COLUMN_TYPES = {
  increments: 'INT AUTO_INCREMENT PRIMARY KEY',
  string: 'VARCHAR(255)',
  text: 'TEXT',
  mediumText: 'MEDIUMTEXT',
  longText: 'LONGTEXT',
  boolean: 'TINYINT(1)',
  integer: 'INT',
  float: 'DOUBLE',
  date: 'DATE',
  datetime: 'DATETIME',
  json: 'JSON',
  timestamp: 'DATETIME',
}

const ISO_DATETIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/

export function toMysqlDateTime(value) {
  if (typeof value === 'string' && ISO_DATETIME_PATTERN.test(value)) {
    return value.slice(0, 19).replace('T', ' ')
  }
  return value
}

export class MysqlAdapter extends DatabaseAdapter {
  constructor({ host, port, user, password, database, ssl, sslCa, allowPublicKeyRetrieval, serverPublicKey, poolMax, readOnly = false, queryTimeoutMs = 0, connectTimeoutMs } = {}) {
    super()
    this.readOnly = Boolean(readOnly)
    this.config = { host, port, user, password, database, ssl, sslCa, allowPublicKeyRetrieval, serverPublicKey }
    // DATABASE_POOL_MAX; 10 as on the Rust and Go servers.
    this.poolMax = poolMax ?? 10
    this.connectTimeoutMs = connectTimeoutMs
    // DATABASE_QUERY_TIMEOUT_MS: the server stops a statement that runs longer.
    this.queryTimeoutMs = queryTimeoutMs
    this.connection = null
  }

  get dialect() {
    return 'mysql'
  }

  get driverName() {
    return 'mysql'
  }

  async connect() {
    const { default: mysql } = await import('mysql2/promise')
    this.connection = mysql.createPool({
      ...(await mysqlConnectionOptions(this.config)),
      // DATETIME holds no time zone. Tylix writes UTC, so it is read as UTC:
      // mysql2 would take it for this machine's local time.
      timezone: 'Z',
      waitForConnections: true,
      connectionLimit: this.poolMax,
      ...(this.connectTimeoutMs ? { connectTimeout: this.connectTimeoutMs } : {}),
      queueLimit: 0,
      enableKeepAlive: true,
      keepAliveInitialDelay: 10000,
    })
    // The same for what the server fills in: CURRENT_TIMESTAMP, NOW(), and
    // TIMESTAMP columns, which it converts to the session's time zone.
    this.connection.on('connection', (conn) => {
      conn.query("SET time_zone = '+00:00'", () => {})
    })
    if (this.queryTimeoutMs > 0) {
      const limit = this.queryTimeoutLimit(Number(this.queryTimeoutMs))
      this.connection.on('connection', (conn) => {
        conn.query(`SET SESSION ${limit}`, () => {})
      })
    }
    if (this.readOnly) {
      // A connection runs its commands in order, so this comes before
      // anything the app sends on it. One that can't be made read-only is
      // closed, never used.
      this.connection.on('connection', (conn) => {
        conn.query('SET SESSION TRANSACTION READ ONLY', (err) => {
          if (err) conn.destroy()
        })
      })
    }
    try {
      const conn = await this.connection.getConnection() // fail fast on bad credentials
      conn.release()
    } catch (err) {
      const error = normalizeDatabaseError(this.driverName, err)
      const { host, port, user, database } = this.config
      error.detail = `Tried ${host}:${port} as "${user}", database "${database}"`
      await this.connection.end().catch(() => {})
      this.connection = null
      throw error
    }
    return this
  }

  // MySQL has a limit for SELECT only.
  queryTimeoutLimit(ms) {
    return `max_execution_time = ${ms}`
  }

  poolStats() {
    // mysql2 counts them, but has no public way to ask.
    const { _allConnections: all, _freeConnections: free } = this.connection?.pool ?? {}
    if (!all || !free) return null
    return { used: all.length - free.length, idle: free.length, max: this.poolMax }
  }

  async close() {
    if (this.connection) {
      await this.connection.end()
      this.connection = null
    }
  }

  quoteIdentifier(name) {
    return `\`${name.replace(/`/g, '``')}\``
  }

  ensureConnected() {
    if (!this.connection) {
      throw new Error('MysqlAdapter is not connected. Call connect() first.')
    }
  }

  // The one place every statement runs through, so every MySQL failure
  // is translated into a DatabaseError that carries the SQL.
  async execute(sql, params = []) {
    this.ensureConnected()
    if (this.readOnly) refuseSessionChange(this.driverName, sql, params)
    const converted = params.map(toMysqlDateTime)
    const timed = hasQueryListeners()
    const start = timed ? performance.now() : 0
    try {
      const [result] = await (this.tx.getStore() ?? this.connection).execute(sql, converted)
      if (timed) emitQuery({ driver: this.driverName, sql, durationMs: performance.now() - start })
      return result
    } catch (err) {
      if (timed) emitQuery({ driver: this.driverName, sql, durationMs: performance.now() - start, error: err })
      throw normalizeDatabaseError(this.driverName, err, { sql, params: converted })
    }
  }

  // The connection of the transaction the current code runs in, if any.
  // Per async context, so concurrent requests never share a transaction.
  get tx() {
    this._tx ??= new AsyncLocalStorage()
    return this._tx
  }

  // Runs fn on a connection of its own inside a transaction; rolled back
  // when it throws. Only statements made by fn (and what it awaits) use
  // that connection. A transaction() inside another joins it. MySQL
  // commits by itself before DDL (CREATE, ALTER, DROP), so schema changes
  // inside one can't be rolled back.
  async transaction(fn) {
    this.ensureConnected()
    if (this.tx.getStore()) return fn()
    const conn = await this.connection.getConnection()
    try {
      await conn.beginTransaction()
      const result = await this.tx.run(conn, fn)
      await conn.commit()
      return result
    } catch (err) {
      await conn.rollback().catch(() => {})
      throw err
    } finally {
      conn.release()
    }
  }

  async run(sql, params = []) {
    const result = await this.execute(sql, params)
    return { ...result, lastInsertRowid: result.insertId }
  }

  async get(sql, params = []) {
    const rows = await this.execute(sql, params)
    return rows[0] ?? null
  }

  async all(sql, params = []) {
    return this.execute(sql, params)
  }

  async count(table) {
    const rows = await this.execute(`SELECT COUNT(*) as count FROM ${table}`)
    return Number(rows[0].count)
  }

  async paginate(table, limit, offset) {
    // mysql2 does not support ? placeholders for LIMIT/OFFSET reliably
    // across versions, so these are inlined after being forced to
    // integers here (never from raw user input) to avoid injection.
    const safeLimit = Number.isInteger(limit) ? limit : parseInt(limit, 10)
    const safeOffset = Number.isInteger(offset) ? offset : parseInt(offset, 10)
    return this.execute(
      `SELECT * FROM ${table} ORDER BY id ASC LIMIT ${safeLimit} OFFSET ${safeOffset}`,
    )
  }

  async listTables() {
    const rows = await this.execute('SHOW TABLES')
    return rows.map((r) => Object.values(r)[0])
  }

  columnType(logicalType) {
    const sql = COLUMN_TYPES[logicalType]
    if (!sql) {
      throw new Error(
        `MysqlAdapter has no mapping for column type "${logicalType}"`,
      )
    }
    return sql
  }
}