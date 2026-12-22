// tableColumns(), tableIndexes(), tableForeignKeys() on SQLite, and on the
// servers in TYLIX_TEST_DATABASES (see SchemaBuilder.servers.test.js).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createAdapter } from '../adapters/AdapterFactory.js'
import { ensureDatabaseExists } from '../ensureDatabaseExists.js'
import { tableColumns, tableForeignKeys, tableIndexes } from './introspect.js'
import { createSchema } from './SchemaBuilder.js'

const configs = (process.env.TYLIX_TEST_DATABASES ?? '')
  .split(',')
  .filter(Boolean)
  .map((raw) => {
    const url = new URL(raw)
    const driver = url.protocol.replace(':', '').replace('postgresql', 'postgres')
    const database = 'tylix_introspect_test'
    if (driver === 'mongodb') return { driver, url: `mongodb://${url.host}`, database }
    return { driver, host: url.hostname, port: Number(url.port), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), database }
  })

for (const config of [{ driver: 'sqlite', filename: ':memory:' }, ...configs]) {
  test(`${config.driver}: columns, indexes and foreign keys`, async (t) => {
    if (config.driver !== 'sqlite') await ensureDatabaseExists(config)
    const db = await createAdapter(config).connect()
    const schema = createSchema(db)
    const drop = async () => {
      for (const name of ['introspect_posts', 'introspect_users']) if ((await db.listTables()).includes(name)) await schema.dropTable(name)
    }
    t.after(async () => {
      await drop()
      await db.close()
    })
    await drop()
    await schema.createTable('introspect_users', (table) => {
      table.increments()
      table.string('email').notNullable().unique()
    })
    await schema.createTable('introspect_posts', (table) => {
      table.increments()
      table.string('title', 200).notNullable()
      table.string('status').default('draft').index()
      table.foreignId('user_id').constrained('introspect_users').cascadeOnDelete()
      table.timestamps()
      table.index(['status', 'created_at'])
    })
    await assert.rejects(tableColumns(db, 'nope'), /There is no table "nope"\. Tables: .*introspect_posts/)

    if (config.driver === 'mongodb') {
      await db.db.collection('introspect_users').insertMany([{ email: 'a@b.c', age: 3 }, { email: 'b@b.c' }])
      const fields = Object.fromEntries((await tableColumns(db, 'introspect_users')).map((c) => [c.name, c]))
      assert.deepEqual([fields.email.type, fields.email.nullable, fields.email.key], ['string', false, 'unique'])
      assert.deepEqual([fields.age.type, fields.age.nullable], ['number', true])
      assert.deepEqual(await tableForeignKeys(db, 'introspect_posts'), [])
      return
    }

    const columns = Object.fromEntries((await tableColumns(db, 'introspect_posts')).map((c) => [c.name, c]))
    assert.deepEqual(Object.keys(columns), ['id', 'title', 'status', 'user_id', 'created_at', 'updated_at'])
    assert.deepEqual([columns.id.key, columns.id.nullable], ['primary', false])
    assert.deepEqual([columns.title.key, columns.title.nullable, columns.title.default], ['', false, null])
    assert.equal(columns.status.key, 'index')
    assert.equal(columns.status.nullable, true)
    assert.match(columns.status.default, /draft/)
    assert.equal(columns.user_id.key, 'foreign')
    if (config.driver !== 'sqlite') assert.match(columns.title.type, /200/)
    assert.equal((await tableColumns(db, 'introspect_users')).find((c) => c.name === 'email').key, 'unique')

    const indexes = await tableIndexes(db, 'introspect_posts')
    assert.deepEqual(indexes[0].columns, ['id'], JSON.stringify(indexes))
    assert.equal(indexes[0].primary, true)
    assert.deepEqual(indexes.find((i) => i.name === 'introspect_posts_status_created_at_index'), {
      name: 'introspect_posts_status_created_at_index',
      columns: ['status', 'created_at'],
      unique: false,
      primary: false,
    })

    const [key, ...others] = await tableForeignKeys(db, 'introspect_posts')
    assert.equal(others.length, 0)
    assert.deepEqual({ ...key, name: null }, { name: null, columns: ['user_id'], table: 'introspect_users', references: ['id'], onDelete: 'cascade' })
  })
}
