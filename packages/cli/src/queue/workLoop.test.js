import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createWorkLoop } from './workLoop.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function queue(count, options = {}) {
  const pending = Array.from({ length: count }, (_, id) => id)
  const seen = { ran: [], now: 0, most: 0, looks: 0 }
  const loop = createWorkLoop({
    pollMs: 60_000,
    due: async (limit) => (seen.looks++, pending.slice(0, limit)),
    claim: async (job) => {
      const at = pending.indexOf(job)
      if (at !== -1) pending.splice(at, 1)
      return at !== -1
    },
    run: async (job) => {
      seen.most = Math.max(seen.most, ++seen.now)
      await sleep(2)
      seen.now--
      seen.ran.push(job)
    },
    ...options,
  })
  return { pending, seen, loop }
}

async function until(check) {
  for (let i = 0; i < 500 && !check(); i++) await sleep(5)
  assert.ok(check(), 'timed out')
}

test('a backlog is worked off without waiting for a poll, one job at a time by default', async () => {
  const { seen, loop } = queue(23)
  const done = loop.start()
  await until(() => seen.ran.length === 23)
  loop.stop()
  await done
  assert.equal(seen.most, 1)
  assert.deepEqual(seen.ran, Array.from({ length: 23 }, (_, i) => i))
})

test('concurrency jobs run at the same time, never more', async () => {
  const { seen, loop } = queue(40, { concurrency: 8 })
  const done = loop.start()
  await until(() => seen.ran.length === 40)
  loop.stop()
  await done
  assert.equal(seen.most, 8)
  assert.equal(new Set(seen.ran).size, 40)
})

test('wake() looks at once, also when it comes during a look', async () => {
  const { pending, seen, loop } = queue(0)
  const done = loop.start()
  await until(() => seen.looks === 1)
  pending.push('late')
  loop.wake()
  await until(() => seen.ran.length === 1)
  loop.stop()
  await done
})

test('stop() starts nothing more and waits for running jobs', async () => {
  let finish
  const { seen, loop } = queue(5, { run: () => new Promise((resolve) => (finish = resolve)) })
  const done = loop.start()
  await until(() => finish)
  loop.stop()
  assert.equal(await Promise.race([done.then(() => 'done'), sleep(20).then(() => 'waiting')]), 'waiting')
  finish()
  await done
  assert.equal(seen.looks, 1)
})

test('errors wait for the next poll instead of spinning', async () => {
  const errors = []
  let looks = 0
  const { loop } = queue(3, {
    due: async () => (looks++, ['a']),
    claim: async () => {
      throw new Error('the database is gone')
    },
    onError: (err) => errors.push(err.message),
    pollMs: 30,
  })
  const done = loop.start()
  await until(() => looks >= 2)
  loop.stop()
  await done
  assert.ok(looks <= 5)
  assert.equal(errors[0], 'the database is gone')
})
