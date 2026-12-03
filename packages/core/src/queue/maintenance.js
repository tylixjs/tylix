import { JobRecord } from './JobRecord.js'

// Keeping the jobs table healthy, the same way in the Node and the Rust
// worker (crates/tylix/src/queue.rs), which share it:
//
// - heartbeat: while a job runs, its worker refreshes updated_at every
//   QUEUE_HEARTBEAT_MS.
// - reclaim: a "processing" job whose updated_at is older than
//   QUEUE_STALE_MS lost its worker (a crash, a kill -9, a lost machine).
//   It goes back to "pending", and that run counts as an attempt, so a job
//   that takes its worker down every time ends up "failed" instead of
//   looping forever.
// - prune: "done" jobs are deleted after keepDoneDays (default 7). Failed
//   jobs stay until "tylix queue:retry" or "tylix queue:flush".

export const QUEUE_HEARTBEAT_MS = 30_000
export const QUEUE_STALE_MS = 5 * 60_000
export const QUEUE_KEEP_DONE_DAYS = 7
export const RECLAIMED_ERROR = 'The worker stopped while running this job (no heartbeat for 5 minutes).'

const PRUNE_BATCH = 1000

// Refreshes updated_at on a running job; resolves to whether it was still
// this worker's (1 row changed).
export async function heartbeatJob(id) {
  return (await JobRecord.updateWhere({ id, status: 'processing' }, {})) === 1
}

// Runs heartbeatJob(id) every QUEUE_HEARTBEAT_MS until the returned
// function is called.
export function startHeartbeat(id, { everyMs = QUEUE_HEARTBEAT_MS, onError } = {}) {
  const timer = setInterval(() => {
    heartbeatJob(id).catch((err) => onError?.(err))
  }, everyMs)
  timer.unref?.()
  return () => clearInterval(timer)
}

// Puts "processing" jobs with no heartbeat for staleMs back on the queue
// (only the named jobs when `only` is given). Resolves to their ids.
export async function reclaimStaleJobs({ only = null, staleMs = QUEUE_STALE_MS, now = Date.now() } = {}) {
  let query = JobRecord.query()
    .where('status', 'processing')
    .where('updated_at', '<', new Date(now - staleMs).toISOString())
  if (only) query = query.whereIn('job', only)
  const stale = await query.select('id', 'attempts').orderBy('id', 'ASC').limit(PRUNE_BATCH).get()
  const reclaimed = []
  for (const job of stale) {
    // Check-and-set: if another worker reclaimed it first, this changes nothing.
    const changed = await JobRecord.updateWhere(
      { id: job.id, status: 'processing' },
      { status: 'pending', attempts: Number(job.attempts ?? 0) + 1, error: RECLAIMED_ERROR },
    )
    if (changed === 1) reclaimed.push(job.id)
  }
  return reclaimed
}

// Deletes "done" jobs finished more than `days` days ago, a batch at a
// time so a large backlog never holds one long lock. Resolves to how many.
export async function pruneDoneJobs({ days = QUEUE_KEEP_DONE_DAYS, only = null, now = Date.now() } = {}) {
  if (!(days > 0)) return 0
  const cutoff = new Date(now - days * 86_400_000).toISOString()
  let total = 0
  for (;;) {
    let query = JobRecord.query().where('status', 'done').where('updated_at', '<', cutoff)
    if (only) query = query.whereIn('job', only)
    const ids = await query.orderBy('id', 'ASC').limit(PRUNE_BATCH).pluck('id')
    if (ids.length === 0) return total
    total += await JobRecord.query().whereIn('id', ids).where('status', 'done').delete()
    if (ids.length < PRUNE_BATCH) return total
  }
}
