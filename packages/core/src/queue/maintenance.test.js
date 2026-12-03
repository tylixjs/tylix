import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ConnectionManager, SqliteAdapter } from '@tylix/orm'
import { JobRecord } from './JobRecord.js'
import { RECLAIMED_ERROR, heartbeatJob, pruneDoneJobs, reclaimStaleJobs, startHeartbeat } from './maintenance.js'

let adapter
const DAY = 86_400_000
const ago = (ms) => new Date(Date.now() - ms).toISOString()

async function insert(job, status, updatedAt, attempts = 0) {
  const { lastInsertRowid } = await adapter.run(
    'INSERT INTO jobs (job, payload, status, attempts, error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [job, '{}', status, attempts, null, updatedAt, updatedAt],
  )
  return Number(lastInsertRowid)
}
const row = (id) => adapter.get('SELECT * FROM jobs WHERE id = ?', [id])

beforeEach(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-queue-'))
  adapter = await new SqliteAdapter({ filename: path.join(dir, 'app.sqlite') }).connect()
  await adapter.run('CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT, payload TEXT, status TEXT, attempts INTEGER, error TEXT, available_at TEXT, created_at TEXT, updated_at TEXT)')
  ConnectionManager.setAdapter(adapter)
})

afterEach(async () => {
  await adapter.close()
})

test('reclaimStaleJobs puts jobs with no heartbeat back, counting the lost run', async () => {
  const stale = await insert('Echo', 'processing', ago(10 * 60_000), 1)
  const live = await insert('Echo', 'processing', ago(10_000))
  const pending = await insert('Echo', 'pending', ago(DAY))
  const otherWorkers = await insert('RustOnly', 'processing', ago(DAY))

  assert.deepEqual(await reclaimStaleJobs({ only: ['Echo'] }), [stale])
  const back = await row(stale)
  assert.deepEqual([back.status, back.attempts, back.error], ['pending', 2, RECLAIMED_ERROR])
  assert.equal((await row(live)).status, 'processing')
  assert.equal((await row(pending)).status, 'pending')
  assert.equal((await row(otherWorkers)).status, 'processing', 'only the named jobs')
  assert.deepEqual(await reclaimStaleJobs(), [otherWorkers], 'all jobs without only')
  assert.deepEqual(await reclaimStaleJobs(), [], 'nothing left to reclaim')
})

test('a heartbeat keeps a running job from being reclaimed', async () => {
  const id = await insert('Echo', 'processing', ago(10 * 60_000))
  assert.equal(await heartbeatJob(id), true)
  assert.deepEqual(await reclaimStaleJobs(), [])
  const done = await insert('Echo', 'done', ago(10 * 60_000))
  assert.equal(await heartbeatJob(done), false, 'only a processing job')

  const beating = await insert('Echo', 'processing', ago(10 * 60_000))
  const stop = startHeartbeat(beating, { everyMs: 10 })
  await new Promise((r) => setTimeout(r, 40))
  stop()
  assert.ok(Date.parse((await row(beating)).updated_at) > Date.now() - 1000)
})

test('pruneDoneJobs deletes only old finished jobs', async () => {
  const oldDone = await insert('Echo', 'done', ago(8 * DAY))
  const recentDone = await insert('Echo', 'done', ago(6 * DAY))
  const oldFailed = await insert('Echo', 'failed', ago(30 * DAY))
  const oldPending = await insert('Echo', 'pending', ago(30 * DAY))
  const otherJob = await insert('Other', 'done', ago(30 * DAY))

  assert.equal(await pruneDoneJobs({ only: ['Echo'] }), 1)
  assert.equal(await row(oldDone), null)
  for (const id of [recentDone, oldFailed, oldPending, otherJob]) assert.ok(await row(id), `kept #${id}`)
  assert.equal(await pruneDoneJobs({ days: 5 }), 2, 'a shorter window, every job')
  assert.equal(await pruneDoneJobs({ days: 0 }), 0, '0 keeps them')
})

test('pruneDoneJobs works through a large backlog in batches', async () => {
  const stamp = ago(30 * DAY)
  await adapter.run(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2500)
     INSERT INTO jobs (job, payload, status, attempts, created_at, updated_at) SELECT 'Echo', '{}', 'done', 1, ?, ? FROM n`,
    [stamp, stamp],
  )
  assert.equal(await pruneDoneJobs(), 2500)
  assert.equal(await JobRecord.count(), 0)
})
