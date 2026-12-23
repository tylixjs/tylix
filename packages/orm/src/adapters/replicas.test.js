// Read replicas and query timeouts, on the servers in TYLIX_TEST_*; the
// choice of a replica on stand-ins.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createAdapter } from './AdapterFactory.js'
import { createReplicaAdapter, useDatabase } from './replicas.js'
import { ConnectionManager, replica, transaction } from '../model/ConnectionManager.js'

function standIn(name, log) {
  return {
    name,
    tx: new AsyncLocalStorage(),
    down: false,
    async connect() {
      if (this.down) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
    },
    async execute(sql) {
      if (this.down) throw Object.assign(new Error('gone'), { code: '57P01' })
      if (sql === 'bad') throw Object.assign(new Error('syntax'), { code: '42601' })
      log.push(name)
      return []
    },
    async close() {},
  }
}

test('replicas take turns; one that is down rests, and one statement tries it again', async () => {
  const log = []
  const primary = standIn('primary', log)
  const made = []
  let time = 1000
  const reads = createReplicaAdapter(
    primary,
    { host: 'db1', port: 5432, connectionString: 'postgres://u:p@db1:5432/app', replicas: [{ host: 'a' }, { host: 'b', port: 6000 }] },
    (config) => {
      const adapter = standIn(config.host, log)
      made.push({ config, adapter })
      return adapter
    },
    () => time,
  )
  assert.deepEqual(made.map(({ config }) => [config.host, config.port, config.connectionString, config.readOnly]), [
    ['a', 5432, 'postgres://u:p@a:5432/app', true],
    ['b', 6000, 'postgres://u:p@b:6000/app', true],
  ])
  const [a, b] = made.map((m) => m.adapter)
  for (let i = 0; i < 4; i++) await reads.execute('select')
  assert.deepEqual(log.splice(0), ['a', 'b', 'a', 'b'])

  // A statement's own error isn't a reason to ask elsewhere.
  await assert.rejects(reads.execute('bad'), /syntax/)
  a.down = true
  for (let i = 0; i < 4; i++) await reads.execute('select')
  assert.deepEqual(log.splice(0), ['b', 'b', 'b', 'b'])
  b.down = true
  await reads.execute('select')
  assert.deepEqual(log.splice(0), ['primary'])

  // Rested and up again: both are used.
  a.down = b.down = false
  time += 11_000
  for (let i = 0; i < 4; i++) await reads.execute('select')
  assert.deepEqual([...new Set(log.splice(0))].sort(), ['a', 'b'])

  await assert.rejects(reads.run('insert'), /only reads/)
  await assert.rejects(reads.transaction(async () => {}), /no transactions/)
})

const SERVERS = ['MYSQL', 'MARIADB', 'POSTGRES', 'COCKROACH'].filter((name) => process.env[`TYLIX_TEST_${name}`])
function serverConfig(name, more = {}) {
  const url = new URL(process.env[`TYLIX_TEST_${name}`])
  return {
    driver: name.toLowerCase(), host: url.hostname, port: Number(url.port), user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password), database: url.pathname.slice(1), ...more,
  }
}

for (const name of SERVERS) {
  test(`${name}: replica() reads from a replica that answers`, async () => {
    const base = serverConfig(name)
    const config = { ...base, replicas: [{ host: '127.0.0.1', port: 1 }, { host: base.host, port: base.port }] }
    const adapter = createAdapter(config)
    await adapter.connect()
    useDatabase(adapter, config, createAdapter)
    try {
      const db = () => ConnectionManager.getAdapter()
      const count = async () => Number((await db().get('SELECT COUNT(*) AS n FROM replica_probe_node')).n)
      await db().run('DROP TABLE IF EXISTS replica_probe_node')
      await adapter.execute('CREATE TABLE replica_probe_node (id INT PRIMARY KEY)')
      await adapter.execute('INSERT INTO replica_probe_node (id) VALUES (1)')
      assert.notEqual(await replica(async () => db()), adapter)
      assert.equal(db(), adapter)
      for (let i = 0; i < 3; i++) assert.equal(await replica(count), 1)
      // The connection itself refuses writes: this one isn't the primary's.
      await assert.rejects(replica(() => db().execute('INSERT INTO replica_probe_node (id) VALUES (2)')), /read.?only/i)
      await transaction(async () => {
        await adapter.execute('INSERT INTO replica_probe_node (id) VALUES (2)')
        assert.equal(await replica(count), 2)
      })
      await adapter.execute('DROP TABLE replica_probe_node')
    } finally {
      ConnectionManager.reset()
      await adapter.close()
    }
  })

  test(`${name}: DATABASE_QUERY_TIMEOUT_MS stops a slow statement`, async () => {
    const adapter = createAdapter(serverConfig(name, { queryTimeoutMs: 150 }))
    await adapter.connect()
    try {
      const mysql = /MYSQL|MARIADB/.test(name)
      const started = Date.now()
      const slow = adapter.all(mysql ? 'SELECT SLEEP(5) AS s' : 'SELECT pg_sleep(5)')
      // MySQL and MariaDB may end SLEEP() early instead of failing.
      if (mysql) await slow.catch(() => {})
      else await assert.rejects(slow)
      assert.ok(Date.now() - started < 2000)
      await adapter.all('SELECT 1 AS one')
    } finally {
      await adapter.close()
    }
  })
}

test('PostgreSQL: a connection that breaks while idle is replaced', { skip: !SERVERS.includes('POSTGRES') }, async () => {
  const adapter = createAdapter(serverConfig('POSTGRES', { poolMax: 2 }))
  const other = createAdapter(serverConfig('POSTGRES'))
  await adapter.connect()
  await other.connect()
  try {
    const { pid } = await adapter.get('SELECT pg_backend_pid() AS pid')
    await other.all('SELECT pg_terminate_backend(?) AS ended', [pid])
    await new Promise((r) => setTimeout(r, 200))
    assert.notEqual((await adapter.get('SELECT pg_backend_pid() AS pid')).pid, pid)
  } finally {
    await adapter.close()
    await other.close()
  }
})
