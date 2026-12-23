import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  JobRecord,
  QUEUE_KEEP_DONE_DAYS,
  RECLAIMED_ERROR,
  SPAN_KIND,
  afterFailure,
  flushTraces,
  jobOptions,
  logger,
  onJobDispatched,
  pruneDoneJobs,
  reclaimStaleJobs,
  runWithTimeout,
  startHeartbeat,
  startSpan,
  withSpan,
} from '@tylix/core'
import { detectLanguage, loadConfig } from '@tylix/shared'
import { bootstrapDatabase, closeDatabase } from '../bootstrap.js'
import { configureObservability } from '../server/observability.js'
import { createWorkLoop } from '../queue/workLoop.js'
import { openStore } from '../server/store.js'
import { preparePlugins } from '../server/plugins.js'

async function loadJobHandler(baseDir, jobName) {
  const language = await detectLanguage(baseDir)
  const ext = language === 'typescript' ? 'ts' : 'js'

  const jobPath = path.join(baseDir, 'app', 'jobs', `${jobName}.${ext}`)
  const exists = await fs
    .access(jobPath)
    .then(() => true)
    .catch(() => false)
  if (!exists) {
    throw new Error(`No job handler found at app/jobs/${jobName}.${ext}`)
  }
  const mod = await import(pathToFileURL(jobPath).href)
  const handler = mod[jobName]
  if (!handler || typeof handler.handle !== 'function') {
    throw new Error(
      `app/jobs/${jobName}.${ext} must export "${jobName}" with a handle(payload) method`,
    )
  }
  return handler
}

// The queue section of tylix.config, with QUEUE_TRIES / QUEUE_BACKOFF /
// QUEUE_TIMEOUT / QUEUE_KEEP_DONE_DAYS / QUEUE_CONCURRENCY from the environment on top. Each
// job may override tries, backoff and timeout.
export function queueDefaults(config = {}, env = process.env) {
  const queue = { ...(config.queue ?? {}) }
  if (env.QUEUE_TRIES) queue.tries = Number(env.QUEUE_TRIES)
  if (env.QUEUE_KEEP_DONE_DAYS) queue.keepDoneDays = Number(env.QUEUE_KEEP_DONE_DAYS)
  if (env.QUEUE_TIMEOUT) queue.timeout = Number(env.QUEUE_TIMEOUT)
  if (env.QUEUE_CONCURRENCY) queue.concurrency = Number(env.QUEUE_CONCURRENCY)
  if (env.QUEUE_BACKOFF) {
    const raw = env.QUEUE_BACKOFF.trim()
    queue.backoff = raw === 'exponential' ? raw : raw.includes(',') ? raw.split(',').map(Number) : Number(raw)
  }
  return queue
}

// Jobs tables made before 2.0 have no available_at column. The worker
// still retries there, just without waiting between attempts.
async function supportsDelays() {
  try {
    await JobRecord.query().whereNull('available_at').limit(1).get()
    return true
  } catch {
    return false
  }
}

// Pending jobs that may run now, oldest first (only the named jobs when
// another worker runs the rest).
async function dueJobs(batch, delays, only = null) {
  const pending = () => (only ? JobRecord.query().where('status', 'pending').whereIn('job', only) : JobRecord.query().where('status', 'pending'))
  if (!delays) return pending().orderBy('id', 'ASC').limit(batch).get()
  const [immediate, due] = await Promise.all([
    pending().whereNull('available_at').orderBy('id', 'ASC').limit(batch).get(),
    pending().where('available_at', '<=', new Date().toISOString()).orderBy('id', 'ASC').limit(batch).get(),
  ])
  return [...immediate, ...due].sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, batch)
}

// How often a worker looks for jobs that lost their worker, and prunes
// finished ones.
const RECLAIM_EVERY_MS = 60_000
const PRUNE_EVERY_MS = 60 * 60_000

// The job names app/jobs has handlers for.
export async function localJobNames(baseDir) {
  const ext = (await detectLanguage(baseDir)) === 'typescript' ? 'ts' : 'js'
  const files = await fs.readdir(path.join(baseDir, 'app', 'jobs')).catch(() => [])
  return files.filter((f) => f.endsWith(`.${ext}`) && !f.startsWith('_') && !f.includes('.test.')).map((f) => f.slice(0, -ext.length - 1))
}

// A compiled backend (Rust, Go, Java): the binary's worker runs the jobs
// written in its language, and this process the ones in app/jobs
// (make:auth's SendWelcomeEmail, older jobs). Each only claims its own, so
// they share one queue.
async function queueWorkCompiled(baseDir, backend, options) {
  const { runBinary } = await import('../server/backends/compiled.js')
  const { driver, bin, description } = backend
  const binaryJobs = description.jobs ?? []
  const jsJobs = (await localJobNames(baseDir)).filter((name) => !binaryJobs.includes(name))
  if (binaryJobs.length === 0 && jsJobs.length === 0) {
    console.log(`No jobs: ${driver.hints.jobs}.`)
    return
  }
  const runs = []
  if (binaryJobs.length) {
    const poll = String(options.pollMs ?? 2000)
    const concurrency = options.concurrency ? ['--concurrency', String(options.concurrency)] : []
    runs.push(runBinary(baseDir, bin, ['queue:work', '--poll', poll, ...concurrency]).then((code) => process.exit(code)))
  }
  if (jsJobs.length) {
    console.log(`Node worker for app/jobs: ${jsJobs.join(', ')}`)
    runs.push(queueWork({ ...options, only: jsJobs, compiled: false }))
  }
  await Promise.all(runs)
}

export async function queueWork({ pollMs = 2000, batch = 5, concurrency = null, only = null, compiled = true } = {}) {
  const baseDir = process.cwd()
  if (compiled && !only) {
    const { backendApp } = await import('../server/backends/compiled.js')
    const backend = await backendApp(baseDir)
    if (backend) return queueWorkCompiled(baseDir, backend, { pollMs, batch, concurrency })
  }
  console.log('Queue worker starting...')

  await bootstrapDatabase()
  const config = await loadConfig(baseDir, await detectLanguage(baseDir))
  await preparePlugins(baseDir, config)
  configureObservability(config)
  // Jobs may use the cache or broadcast() to channels.
  await openStore(config, { role: 'queue' })

  const defaults = queueDefaults(config)
  const delays = await supportsDelays()
  if (!delays) {
    logger.warn('The jobs table has no available_at column, so retries run without backoff. Run "tylix make:queue-retries" then "tylix migrate".')
  }

  const atOnce = Math.min(1000, Math.max(1, Math.floor(Number(concurrency ?? defaults.concurrency) || 1)))
  console.log(`Queue worker running — polling every ${pollMs / 1000}s for pending jobs...${atOnce > 1 ? `\nUp to ${atOnce} jobs at the same time.` : ''}\n`)

  // The job as a span: part of the trace of the request that queued it, when
  // the jobs table keeps that (the traceparent column).
  async function runJob(job) {
    const span = startSpan(`job ${job.job}`, {
      kind: SPAN_KIND.consumer,
      parent: job.traceparent,
      attributes: {
        'messaging.system': 'tylix',
        'messaging.operation.name': 'process',
        'messaging.destination.name': job.job,
        'messaging.message.id': String(job.id),
        'tylix.job.attempt': Number(job.attempts ?? 0) + 1,
      },
    })
    try {
      await withSpan(span, runAttempt, job, span)
    } finally {
      span?.end()
    }
  }

  async function runAttempt(job, span) {
    const startedAt = Date.now()
    const attempt = (job.attempts ?? 0) + 1
    const log = logger.child({ job: job.job, jobId: job.id, attempt })
    let handler = null
    let options = jobOptions({}, defaults)
    let payload
    try {
      handler = await loadJobHandler(baseDir, job.job)
      options = jobOptions(handler, defaults)
      payload = JSON.parse(job.payload)
      // Reclaimed from a worker that stopped, with no attempts left: the
      // lost run was its last.
      if (Number(job.attempts ?? 0) >= options.tries) {
        const err = new Error(job.error || RECLAIMED_ERROR)
        await JobRecord.update(job.id, { status: 'failed', attempts: Number(job.attempts), error: err.message })
        log.error(`Job #${job.id} (${job.job}) failed after ${job.attempts} attempt(s)`, { error: err })
        if (typeof handler.failed === 'function') {
          try {
            await handler.failed(payload, err, { id: job.id, attempt: Number(job.attempts), tries: options.tries })
          } catch (hookErr) {
            log.error(`Job #${job.id} (${job.job}) failed() hook threw`, { error: hookErr })
          }
        }
        return
      }
      const context = { id: job.id, attempt, tries: options.tries }
      log.info(`Job #${job.id} (${job.job}) started${options.tries > 1 ? ` (attempt ${attempt} of ${options.tries})` : ''}`)
      // Other workers can tell this job is still running from updated_at.
      const stopHeartbeat = startHeartbeat(job.id, {
        onError: (err) => log.warn(`Job #${job.id} (${job.job}) heartbeat failed`, { error: err }),
      })
      try {
        await runWithTimeout(() => Promise.resolve(handler.handle(payload, context)), options.timeout)
      } finally {
        stopHeartbeat()
      }
      await JobRecord.update(job.id, { status: 'done', attempts: attempt, error: null })
      log.info(`Job #${job.id} (${job.job}) done in ${Math.round((Date.now() - startedAt) / 1000)}s`)
    } catch (err) {
      if (span) span.error = String(err?.message ?? err)
      const next = afterFailure(options, attempt, err)
      if (next.retry) {
        await JobRecord.update(job.id, {
          status: 'pending',
          attempts: attempt,
          error: err.message,
          ...(delays ? { available_at: next.availableAt.toISOString() } : {}),
        })
        log.warn(`Job #${job.id} (${job.job}) failed, retrying${delays && next.delaySeconds ? ` in ${Math.round(next.delaySeconds)}s` : ''}`, { error: err })
        return
      }
      await JobRecord.update(job.id, { status: 'failed', attempts: attempt, error: err.message })
      log.error(`Job #${job.id} (${job.job}) failed${attempt > 1 ? ` after ${attempt} attempts` : ''}`, { error: err })
      if (typeof handler?.failed === 'function') {
        try {
          await handler.failed(payload, err, { id: job.id, attempt, tries: options.tries })
        } catch (hookErr) {
          log.error(`Job #${job.id} (${job.job}) failed() hook threw`, { error: hookErr })
        }
      }
    }
  }

  // Housekeeping before a batch: jobs whose worker stopped go back on the
  // queue (on the first poll, then every minute), and finished jobs older
  // than queue.keepDoneDays are deleted (every hour).
  let lastReclaim = 0
  let lastPrune = 0
  const keepDoneDays = defaults.keepDoneDays ?? QUEUE_KEEP_DONE_DAYS
  async function maintain() {
    const now = Date.now()
    if (now - lastReclaim >= RECLAIM_EVERY_MS) {
      lastReclaim = now
      const reclaimed = await reclaimStaleJobs({ only })
      if (reclaimed.length) logger.warn(`Put ${reclaimed.length} job(s) whose worker stopped back on the queue: #${reclaimed.join(', #')}`)
    }
    if (now - lastPrune >= PRUNE_EVERY_MS) {
      lastPrune = now
      const pruned = await pruneDoneJobs({ days: keepDoneDays, only })
      if (pruned) logger.info(`Deleted ${pruned} finished job(s) older than ${keepDoneDays} day(s)`)
    }
  }

  const loop = createWorkLoop({
    pollMs,
    batch,
    concurrency: atOnce,
    maintain: () => maintain().catch((err) => logger.error('Queue maintenance error', { error: err })),
    due: (limit) => dueJobs(limit, delays, only),
    // Only one worker's update changes a pending job, so several workers
    // never run the same job.
    claim: async (job) => (await JobRecord.updateWhere({ id: job.id, status: 'pending' }, { status: 'processing' })) === 1,
    run: runJob,
    onError: (err) => logger.error('Queue polling error', { error: err }),
  })
  // On PostgreSQL a dispatched job is picked up at once.
  onJobDispatched((name) => {
    if (!only || only.includes(name)) loop.wake()
  })
  const working = loop.start()

  // On SIGTERM (a deploy, Ctrl+C): take no new jobs, let the running ones
  // finish, then exit. A second signal exits at once.
  let stopping = false
  const stop = async (signal) => {
    if (stopping) process.exit(1)
    stopping = true
    console.log(`\n${signal}: finishing the current job, then stopping...`)
    loop.stop()
    await working
    await flushTraces()
    process.exit(0)
  }
  process.on('SIGTERM', () => stop('SIGTERM'))
  process.on('SIGINT', () => stop('SIGINT'))
}

// tylix queue:failed: lists failed jobs.
export async function queueFailed({ limit = 50 } = {}) {
  try {
    return await queueFailedInner(...arguments)
  } finally {
    await closeDatabase()
  }
}

async function queueFailedInner({ limit = 50 } = {}) {
  await bootstrapDatabase()
  const failed = await JobRecord.query().where('status', 'failed').orderBy('id', 'DESC').limit(limit).get()
  if (failed.length === 0) {
    console.log('No failed jobs.')
    return
  }
  for (const job of failed) {
    const when = job.updated_at ? String(job.updated_at).replace('T', ' ').slice(0, 19) : ''
    console.log(`#${String(job.id).padEnd(6)} ${String(job.job).padEnd(24)} ${String(job.attempts ?? 0).padStart(2)} attempt(s)  ${when}`)
    if (job.error) console.log(`        ${String(job.error).split('\n')[0]}`)
  }
  console.log(`\nRetry with "tylix queue:retry <id>" or "tylix queue:retry all".`)
}

// tylix queue:retry <id ...|all>: puts failed jobs back on the queue, with
// their attempts reset.
export async function queueRetry(ids = []) {
  try {
    return await queueRetryInner(...arguments)
  } finally {
    await closeDatabase()
  }
}

// Puts failed jobs back on the queue and returns the ids it did that for;
// ids that aren't failed jobs are left out. `ids` null: every failed job.
// The database is open already (also used by `tylix tinker`).
export async function retryFailedJobs(ids = null) {
  const reset = { status: 'pending', attempts: 0, error: null, ...((await supportsDelays()) ? { available_at: null } : {}) }
  const wanted = ids ?? (await JobRecord.query().where('status', 'failed').get()).map((job) => job.id)
  const retried = []
  for (const raw of wanted) {
    const id = /^\d+$/.test(String(raw)) ? Number(raw) : raw
    if (await JobRecord.updateWhere({ id, status: 'failed' }, reset)) retried.push(raw)
  }
  return retried
}

async function queueRetryInner(ids = []) {
  if (ids.length === 0) throw new Error('Usage: tylix queue:retry <id ...|all>')
  await bootstrapDatabase()
  const all = ids.includes('all')
  const retried = await retryFailedJobs(all ? null : ids)
  if (!all) for (const id of ids) if (!retried.includes(id)) console.log(`⚠ Job #${id} is not a failed job.`)
  console.log(retried.length ? `✔ ${retried.length} job(s) back on the queue.` : 'No jobs retried.')
}

// tylix queue:flush: deletes failed jobs.
export async function queueFlush() {
  try {
    return await queueFlushInner(...arguments)
  } finally {
    await closeDatabase()
  }
}

async function queueFlushInner() {
  await bootstrapDatabase()
  const count = await JobRecord.where('status', 'failed').delete()
  console.log(`✔ Deleted ${count} failed job(s).`)
}

// tylix queue:prune [--days N]: deletes finished ("done") jobs older than
// N days (queue.keepDoneDays, default 7). The worker also does this every
// hour; this is for apps that want it on a schedule or right now.
export async function queuePrune({ days } = {}) {
  try {
    await bootstrapDatabase()
    const config = await loadConfig(process.cwd(), await detectLanguage(process.cwd()))
    const keep = days ?? queueDefaults(config).keepDoneDays ?? QUEUE_KEEP_DONE_DAYS
    if (!(keep > 0)) throw new Error('queue:prune needs --days greater than 0.')
    const count = await pruneDoneJobs({ days: keep })
    console.log(`✔ Deleted ${count} finished job(s) older than ${keep} day(s).`)
  } finally {
    await closeDatabase()
  }
}
