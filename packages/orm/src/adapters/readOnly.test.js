// { readOnly: true } (TYLIX_DB_READ_ONLY=1, `tylix tinker --read-only`):
// the database itself refuses writes, on every connection of the pool.
// SQLite always runs; the servers in TYLIX_TEST_DATABASES (a comma-separated
// list of URLs, see SchemaBuilder.servers.test.js) run too.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAdapter } from './AdapterFactory.js'
import { MongoAdapter } from './MongoAdapter.js'
import { ensureDatabaseExists } from '../ensureDatabaseExists.js'

const TABLE = 'read_only_probe'

async function refusesWrites(config) {
  const writer = await createAdapter(config).connect()
  await writer.run(`DROP TABLE IF EXISTS ${TABLE}`)
  await writer.run(`CREATE TABLE ${TABLE} (id ${writer.columnType('increments')}, title VARCHAR(50))`)
  await writer.run(`INSERT INTO ${TABLE} (title) VALUES (?)`, ['kept'])
  const reader = await createAdapter({ ...config, readOnly: true }).connect()
  const readOnly = (err) => err.kind === 'read_only' || assert.fail(`${err.kind}: ${err.message}`)
  try {
    assert.equal(reader.readOnly, true)
    assert.equal((await reader.get(`SELECT title FROM ${TABLE}`)).title, 'kept')
    await assert.rejects(reader.run(`INSERT INTO ${TABLE} (title) VALUES (?)`, ['no']), readOnly)
    await assert.rejects(reader.run(`UPDATE ${TABLE} SET title = ?`, ['no']), readOnly)
    await assert.rejects(reader.updateWhere(TABLE, { title: 'no' }, { id: 1 }), readOnly)
    await assert.rejects(reader.deleteQuery(TABLE, { wheres: [{ field: 'id', operator: '>', value: 0 }] }), readOnly)
    await assert.rejects(reader.run(`CREATE TABLE ${TABLE}_2 (id INTEGER)`), readOnly)
    await assert.rejects(reader.run(`DROP TABLE ${TABLE}`), readOnly)
    // Every connection of the pool, and a transaction's.
    const all = await Promise.allSettled(Array.from({ length: 12 }, () => reader.run(`INSERT INTO ${TABLE} (title) VALUES (?)`, ['no'])))
    assert.ok(all.every((r) => r.status === 'rejected' && r.reason.kind === 'read_only'))
    await assert.rejects(reader.transaction(() => reader.run(`DELETE FROM ${TABLE}`)), readOnly)
    if (config.driver !== 'sqlite') {
      // The session can't be switched back.
      await assert.rejects(reader.run('SET SESSION TRANSACTION READ WRITE'), readOnly)
      await assert.rejects(reader.run('START TRANSACTION READ WRITE'), readOnly)
    }
    assert.equal(await writer.count(TABLE), 1)
    assert.equal((await writer.get(`SELECT title FROM ${TABLE}`)).title, 'kept')
  } finally {
    await reader.close()
    await writer.run(`DROP TABLE IF EXISTS ${TABLE}`)
    await writer.close()
  }
}

test('sqlite: a read-only file refuses writes and is never created', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-ro-'))
  try {
    await refusesWrites({ driver: 'sqlite', filename: path.join(dir, 'app.sqlite') })
    const missing = path.join(dir, 'missing.sqlite')
    await assert.rejects(createAdapter({ driver: 'sqlite', filename: missing, readOnly: true }).connect(), (err) => err.kind === 'connection_failed')
    assert.equal(fs.existsSync(missing), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('sqlite: a read-only in-memory database refuses writes', async () => {
  const db = await createAdapter({ driver: 'sqlite', filename: ':memory:', readOnly: true }).connect()
  await assert.rejects(db.run('CREATE TABLE t (id INTEGER)'), (err) => err.kind === 'read_only')
  await db.close()
})

test('mongodb: the adapter refuses writes', async () => {
  const db = new MongoAdapter({ database: 'x', readOnly: true })
  db.db = {} // never reached
  const readOnly = (err) => err.kind === 'read_only'
  await assert.rejects(db.run('INSERT INTO posts (title) VALUES (?)', ['no']), readOnly)
  await assert.rejects(db.updateWhere('posts', { title: 'no' }, { id: 1 }), readOnly)
  await assert.rejects(db.deleteQuery('posts', { wheres: [{ field: 'id', operator: '=', value: 1 }] }), readOnly)
})

test('a read-only connection never creates the database', async () => {
  // Nothing listens on port 1: this would throw if it connected.
  await ensureDatabaseExists({ driver: 'mysql', host: '127.0.0.1', port: 1, database: 'x', readOnly: true })
})

for (const url of (process.env.TYLIX_TEST_DATABASES ?? '').split(',').filter(Boolean)) {
  const u = new URL(url)
  const driver = u.protocol.slice(0, -1)
  test(`${driver}: every pooled connection refuses writes`, () =>
    refusesWrites({ driver, host: u.hostname, port: Number(u.port), user: u.username, password: u.password, database: u.pathname.slice(1) }))
}
