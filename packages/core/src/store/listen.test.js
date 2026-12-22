// The database store on PostgreSQL: messages arrive through LISTEN/NOTIFY.
// Runs against the postgres:// server in TYLIX_TEST_DATABASES (a comma-
// separated list of throwaway databases), else only the parts without one.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PostgresAdapter } from '@tylix/orm'
import { createDatabaseStore } from './database.js'
import { createListener } from './listen.js'

const url = (process.env.TYLIX_TEST_DATABASES ?? '').split(',').find((one) => one.startsWith('postgres'))
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(what, condition, ms = 3000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await condition()) return
    await wait(10)
  }
  assert.fail(`timed out waiting for ${what}`)
}

test('a listener whose own message never comes back leaves the store polling', async () => {
  const states = []
  let closed = false
  const adapter = { listen: async () => ({ close: async () => (closed = true) }), get: async () => ({}) }
  const listener = createListener({ adapter: () => adapter, wake() {}, up: (arriving) => states.push(arriving), helloTimeoutMs: 20 })
  await listener.start()
  assert.deepEqual(states, [])
  assert.equal(closed, true)
})

test('a lost connection is reported and opened again', async () => {
  const states = []
  let opened = 0
  let end
  let send
  const adapter = {
    listen: async (_channel, onMessage, onEnd) => {
      opened++
      send = onMessage
      end = onEnd
      return { close: async () => {} }
    },
    get: async (_sql, [, payload]) => send(payload),
  }
  const woken = []
  const listener = createListener({ adapter: () => adapter, wake: (id) => woken.push(id), up: (arriving) => states.push(arriving), retryMs: [10] })
  await listener.start()
  send('7')
  assert.deepEqual([states, woken], [[true], [7]])
  end()
  await until('the second connection', () => states.length === 3)
  assert.deepEqual([states, opened], [[true, false, true], 2])
  await listener.close()
})

test('on PostgreSQL', { skip: url ? false : 'TYLIX_TEST_DATABASES has no postgres:// server' }, async (t) => {
  const one = await new PostgresAdapter({ connectionString: url }).connect()
  const two = await new PostgresAdapter({ connectionString: url }).connect()
  await one.run('DROP TABLE IF EXISTS tylix_events').catch(() => {})
  // Polling is far too slow for these to pass by it.
  const publisher = createDatabaseStore({ adapter: one })
  const subscriber = createDatabaseStore({ adapter: two, pollMs: 60_000, backupPollMs: 60_000, listener: { retryMs: [50] } })
  t.after(async () => {
    await publisher.close()
    await subscriber.close()
    await one.close()
    await two.close()
  })
  const listening = async () => Number((await one.get("SELECT COUNT(*) AS n FROM pg_stat_activity WHERE query LIKE 'LISTEN%' AND datname = current_database()")).n)

  const got = []
  const stop = await subscriber.subscribe('chat', (message) => got.push(message.n))
  await until('LISTEN', async () => (await listening()) === 1)
  await wait(50)

  await t.test('a message arrives at once', async () => {
    const at = performance.now()
    await publisher.publish('chat', { n: 1 })
    await until('the message', () => got.length === 1)
    assert.ok(performance.now() - at < 500)
  })

  await t.test('a burst arrives whole, once each, in order', async () => {
    got.length = 0
    for (let n = 0; n < 700; n++) await publisher.publish('chat', { n })
    await until('700 messages', () => got.length >= 700)
    await wait(50)
    assert.deepEqual(got, Array.from({ length: 700 }, (_, n) => n))
  })

  await t.test('a message committed after a newer one still arrives; one rolled back does not', async () => {
    got.length = 0
    await one.transaction(async () => {
      await publisher.publish('chat', { n: 'older' })
      await subscriber.publish('chat', { n: 'newer' }) // its own connection: committed first
      await until('the newer one', () => got.length === 1)
    })
    await until('the older one', () => got.length === 2)
    assert.deepEqual(got, ['newer', 'older'])
    await assert.rejects(
      one.transaction(async () => {
        await publisher.publish('chat', { n: 'never' })
        throw new Error('rolled back')
      }),
    )
    await wait(100)
    assert.deepEqual(got, ['newer', 'older'])
  })

  await t.test('a killed connection is replaced, and what was sent meanwhile arrives', async () => {
    got.length = 0
    await one.get("SELECT COUNT(pg_terminate_backend(pid)) AS n FROM pg_stat_activity WHERE query LIKE 'LISTEN%' AND datname = current_database()")
    await publisher.publish('chat', { n: 'meanwhile' })
    await until('the message sent meanwhile', () => got.length === 1)
    await until('LISTEN again', async () => (await listening()) === 1)
    await wait(50)
    await publisher.publish('chat', { n: 'after' })
    await until('the message after', () => got.length === 2)
    assert.deepEqual(got, ['meanwhile', 'after'])
  })
  await stop()
})
