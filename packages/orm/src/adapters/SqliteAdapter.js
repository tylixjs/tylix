import { AsyncLocalStorage } from 'node:async_hooks'
import { DatabaseAdapter } from './DatabaseAdapter.js'
import { normalizeDatabaseError } from './DatabaseError.js'
import { emitQuery, hasQueryListeners } from '../instrumentation.js'

// Prepared statements kept per connection, so a repeated query skips
// SQLite's parse and plan step. Bounded: the oldest is dropped first.
// A prepared "SELECT *" keeps the columns it was prepared with, so the
// cache is cleared when the schema changes: at once for DDL run here, and
// within a second for a migration run by another process.
const STATEMENT_CACHE_SIZE = 500
const SCHEMA_CHECK_MS = 1000
const DDL = /^\s*(CREATE|ALTER|DROP)\b/i

const COLUMN_TYPES = {
  increments: 'INTEGER PRIMARY KEY AUTOINCREMENT',
  string: 'TEXT',
  text: 'TEXT',
  boolean: 'INTEGER',
  integer: 'INTEGER',
  float: 'REAL',
  date: 'TEXT',
  datetime: 'TEXT',
  json: 'TEXT',
  timestamp: 'TEXT',
}

// node:sqlite takes an object as the first argument for named parameters
// ({ name: value }) and binds the values after it from the first "?" on. A
// value that is an object (a field of a JSON body nobody checked) would so
// move every other value one column over. With the names always given, and
// none in them, it is refused like any value SQLite has no type for.
const NO_NAMES = Object.freeze({})

const isMemory = (filename) => filename === ':memory:' || filename === '' || String(filename).startsWith('file::memory:')

// SQLite has no booleans or dates, and node:sqlite refuses to guess. They are
// stored as the other backends and the schema's defaults store them.
export function toSqliteValue(value) {
  if (typeof value === 'boolean') return value ? 1 : 0
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString()
  return value
}

export class SqliteAdapter extends DatabaseAdapter {
  // RETURNING * (SQLite 3.35+ (Node's is newer)).
  get supportsReturning() {
    return true
  }

  // journalMode: 'wal' (default) lets readers keep reading while another
  // process (a queue worker, the Rust server) writes, instead of waiting
  // for it. It is stored in the file, so every connection to it follows.
  // null keeps whatever mode the file already uses.
  // readOnly: the file is opened read-only (and must exist).
  constructor({ filename = 'database.sqlite', busyTimeoutMs = 5000, journalMode = 'wal', readOnly = false } = {}) {
    super()
    this.readOnly = Boolean(readOnly)
    this.filename = filename
    this.busyTimeoutMs = busyTimeoutMs
    this.journalMode = journalMode
    this.db = null
    this.statements = new Map()
    this.schemaVersion = null
    this.schemaCheckedAt = 0
  }

  async connect() {
    try {
      const { DatabaseSync } = await import('node:sqlite')
      this.db = new DatabaseSync(this.filename, { readOnly: this.readOnly && !isMemory(this.filename) })
      // Wait for another process's write (a queue worker, a Rust server on
      // the same file) instead of failing at once with "database is
      // locked". 5 s, as sqlx and better-sqlite3 default to.
      this.db.exec(`PRAGMA busy_timeout = ${Number(this.busyTimeoutMs) | 0}`)
      // An in-memory database can't be opened read-only (it would be empty
      // for good): this connection refuses writes instead.
      if (this.readOnly) this.db.exec('PRAGMA query_only = ON')
      if (this.journalMode && !this.readOnly && !isMemory(this.filename)) {
        const mode = String(this.journalMode).toUpperCase()
        if (!/^(WAL|DELETE|TRUNCATE|PERSIST|MEMORY|OFF)$/.test(mode)) throw new Error(`Unknown SQLite journal mode "${this.journalMode}".`)
        try {
          this.db.exec(`PRAGMA journal_mode = ${mode}`)
          // Safe with WAL (a power cut may lose the last commits, never
          // corrupt the file) and much faster than FULL. Per connection.
          if (mode === 'WAL') this.db.exec('PRAGMA synchronous = NORMAL')
        } catch {
          // Another process holds the file (it keeps its current mode); the
          // next connection tries again.
        }
      }
    } catch (err) {
      const error = normalizeDatabaseError('sqlite', err)
      error.detail = `Database file: ${this.filename}`
      throw error
    }
    return this
  }

  async close() {
    if (this.db) {
      this.statements.clear()
      this.db.close()
      this.db = null
    }
  }

  get dialect() {
    return 'sqlite'
  }

  get driverName() {
    return 'sqlite'
  }

  // BEGIN/COMMIT around fn; ROLLBACK when it throws. SQLite DDL is
  // transactional, so a failed migration leaves no half-made table.
  //
  // A process has one SQLite connection, so a transaction can't have a
  // connection of its own. Instead, while one is open, statements from
  // anywhere else (another request) wait until it ends rather than
  // joining it, and a second transaction waits its turn. A transaction()
  // inside another joins it.
  async transaction(fn) {
    this.ensureConnected()
    const tx = this.transactions
    if (tx.getStore()) return fn()
    // The check and the claim happen with no await between them, so two
    // waiting transactions can't both start.
    while (this.blockedByTransaction()) await this.openTransaction.done
    let finish
    const token = { done: new Promise((resolve) => (finish = resolve)) }
    this.openTransaction = token
    try {
      this.execute('run', 'BEGIN')
      const result = await tx.run(token, fn)
      this.execute('run', 'COMMIT')
      return result
    } catch (err) {
      try {
        this.execute('run', 'ROLLBACK')
      } catch {
        // already rolled back
      }
      throw err
    } finally {
      this.openTransaction = null
      finish()
    }
  }

  get transactions() {
    this._transactions ??= new AsyncLocalStorage()
    return this._transactions
  }

  // A transaction started elsewhere is open. Callers wait with
  //   while (this.blockedByTransaction()) await this.openTransaction.done
  // directly before their statement, with no other await in between, so
  // a transaction can't begin after the check and catch the statement.
  blockedByTransaction() {
    return Boolean(this.openTransaction) && this.transactions.getStore() !== this.openTransaction
  }

  quoteIdentifier(name) {
    return `"${name.replace(/"/g, '""')}"`
  }

  ensureConnected() {
    if (!this.db) {
      throw new Error('SqliteAdapter is not connected. Call connect() first.')
    }
  }

  // The one place every statement runs through. SQLite reports most
  // mistakes (missing table or column, bad syntax) when the statement
  // is prepared, so prepare() is inside the try as well.
  execute(method, sql, params = []) {
    this.ensureConnected()
    const timed = hasQueryListeners()
    const start = timed ? performance.now() : 0
    try {
      const result = this.statement(sql)[method](NO_NAMES, ...params.map(toSqliteValue))
      if (timed) emitQuery({ driver: 'sqlite', sql, durationMs: performance.now() - start })
      return result
    } catch (err) {
      if (timed) emitQuery({ driver: 'sqlite', sql, durationMs: performance.now() - start, error: err })
      throw normalizeDatabaseError('sqlite', err, { sql, params })
    }
  }

  statement(sql) {
    if (DDL.test(sql)) {
      this.statements.clear()
      this.schemaCheckedAt = 0
      return this.db.prepare(sql)
    }
    const now = Date.now()
    if (now - this.schemaCheckedAt > SCHEMA_CHECK_MS) {
      this.schemaCheckedAt = now
      const { schema_version: version } = this.db.prepare('PRAGMA schema_version').get()
      if (version !== this.schemaVersion) {
        // Reading the schema table makes SQLite reload this connection's
        // copy of the schema; reading the version alone does not, and new
        // statements would still be prepared against the old columns.
        if (this.schemaVersion !== null) this.db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()
        this.statements.clear()
        this.schemaVersion = version
      }
    }
    let statement = this.statements.get(sql)
    if (statement) {
      // Most recently used goes last, so the first entry is the oldest.
      this.statements.delete(sql)
    } else {
      statement = this.db.prepare(sql)
      if (this.statements.size >= STATEMENT_CACHE_SIZE) {
        this.statements.delete(this.statements.keys().next().value)
      }
    }
    this.statements.set(sql, statement)
    return statement
  }

  async run(sql, params = []) {
    while (this.blockedByTransaction()) await this.openTransaction.done
    return this.execute('run', sql, params)
  }

  async get(sql, params = []) {
    while (this.blockedByTransaction()) await this.openTransaction.done
    return this.execute('get', sql, params) ?? null
  }

  async all(sql, params = []) {
    while (this.blockedByTransaction()) await this.openTransaction.done
    return this.execute('all', sql, params)
  }

  async count(table) {
    while (this.blockedByTransaction()) await this.openTransaction.done
    const row = this.execute('get', `SELECT COUNT(*) as count FROM ${table}`)
    return row.count
  }

  async paginate(table, limit, offset) {
    while (this.blockedByTransaction()) await this.openTransaction.done
    return this.execute(
      'all',
      `SELECT * FROM ${table} ORDER BY id ASC LIMIT ? OFFSET ?`,
      [limit, offset],
    )
  }

  async listTables() {
    while (this.blockedByTransaction()) await this.openTransaction.done
    const rows = this.execute(
      'all',
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    )
    return rows.map((r) => r.name)
  }

  columnType(logicalType) {
    const sql = COLUMN_TYPES[logicalType]
    if (!sql) {
      throw new Error(
        `SqliteAdapter has no mapping for column type "${logicalType}"`,
      )
    }
    return sql
  }
}