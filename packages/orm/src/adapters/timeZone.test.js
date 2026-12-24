// Times are written in UTC and read as UTC, whatever time zone the machine is
// in, as the Rust and Go servers do. The last test runs against real servers:
// see ../schema/SchemaBuilder.servers.test.js for TYLIX_TEST_DATABASES.
process.env.TZ = 'Africa/Nairobi' // UTC+3, before anything reads a clock

import { test } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'
import { utcTypes } from './PostgresAdapter.js'
import { createAdapter } from './AdapterFactory.js'
import { ensureDatabaseExists } from '../ensureDatabaseExists.js'
import { createSchema } from '../schema/SchemaBuilder.js'

const [TIMESTAMP, TIMESTAMPTZ, DATE, INT4] = [1114, 1184, 1082, 23]

test('PostgreSQL: TIMESTAMP and DATE are read as UTC', () => {
  assert.equal(new Date('2026-01-01T00:00:00').toISOString(), '2025-12-31T21:00:00.000Z', 'this test runs in UTC+3')
  const read = (oid, text) => utcTypes(pg.types).getTypeParser(oid, 'text')(text)
  assert.equal(read(TIMESTAMP, '2026-12-24 15:33:49.053').toISOString(), '2026-12-24T15:33:49.053Z')
  assert.equal(read(TIMESTAMP, '2026-12-24 15:33:49').toISOString(), '2026-12-24T15:33:49.000Z')
  assert.equal(read(DATE, '2026-12-24').toISOString(), '2026-12-24T00:00:00.000Z')
  assert.equal(read(TIMESTAMPTZ, '2026-12-24 18:33:49+03').toISOString(), '2026-12-24T15:33:49.000Z')
  assert.equal(read(TIMESTAMP, '0044-03-15 10:00:00 BC').getUTCFullYear(), -43)
  assert.equal(read(TIMESTAMP, 'infinity'), Infinity)
  assert.equal(read(TIMESTAMP, '-infinity'), -Infinity)
  assert.equal(read(INT4, '7'), 7)
})

test('PostgreSQL: a parser the app set for its dates stays', () => {
  const types = { getTypeParser: (oid, format) => (oid === DATE ? (text) => text : pg.types.getTypeParser(oid, format)) }
  const read = (oid, text) => utcTypes(types).getTypeParser(oid, 'text')(text)
  assert.equal(read(DATE, '2026-12-24'), '2026-12-24')
  assert.equal(read(TIMESTAMP, '2026-12-24 15:33:49').toISOString(), '2026-12-24T15:33:49.000Z')
})

for (const raw of (process.env.TYLIX_TEST_DATABASES ?? '').split(',').filter((url) => url && !url.startsWith('mongodb'))) {
  const url = new URL(raw)
  const config = {
    driver: url.protocol.replace(':', '').replace('postgresql', 'postgres'),
    host: url.hostname,
    port: Number(url.port),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: 'tylix_time_zone_test',
  }
  test(`${config.driver}: a time comes back as it was written`, async () => {
    await ensureDatabaseExists(config)
    const db = await createAdapter(config).connect()
    try {
      const schema = createSchema(db)
      if (await schema.hasTable('times')) await schema.dropTable('times')
      await schema.createTable('times', (t) => {
        t.increments()
        t.datetime('at')
        t.date('day')
        t.datetime('made_at').useCurrent()
      })
      const at = new Date(Date.UTC(2026, 11, 24, 22, 30, 15))
      // As text, as models write it, and as a Date.
      for (const value of [at.toISOString(), at]) await db.run('INSERT INTO times (at, day) VALUES (?, ?)', [value, '2026-12-24'])
      const rows = await db.all('SELECT * FROM times ORDER BY id')
      for (const row of rows) {
        assert.equal(new Date(row.at).toISOString(), at.toISOString())
        assert.equal(new Date(row.day).toISOString(), '2026-12-24T00:00:00.000Z')
        assert.ok(Math.abs(new Date(row.made_at) - Date.now()) < 60_000, `CURRENT_TIMESTAMP is now, got ${row.made_at}`)
      }
      for (const value of [at.toISOString(), at]) {
        assert.equal((await db.all('SELECT id FROM times WHERE at = ?', [value])).length, 2)
        assert.equal((await db.all('SELECT id FROM times WHERE at < ?', [value])).length, 0)
      }
      await schema.dropTable('times')
    } finally {
      await db.close()
    }
  })
}
