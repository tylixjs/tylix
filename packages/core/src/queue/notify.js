import { ConnectionManager, PostgresAdapter } from '@tylix/orm'

// Announces a new job on PostgreSQL, so waiting workers look at once
// instead of at their next poll. The payload is the job's name; the Rust
// and Go backends send and listen on the same channel. Other databases have
// no LISTEN/NOTIFY: their workers poll.
const CHANNEL = 'tylix_jobs'
const RETRY_MS = [1000, 2000, 5000, 10_000, 30_000]

function postgres() {
  try {
    const adapter = ConnectionManager.getAdapter()
    return adapter instanceof PostgresAdapter && adapter.dialect === 'postgres' ? adapter : null
  } catch {
    return null
  }
}

// In a transaction it is sent when that commits. The job is stored either
// way: a worker that hears nothing finds it at its next poll.
export async function announceJob(name) {
  await postgres()
    ?.get('SELECT pg_notify(?, ?) AS sent', [CHANNEL, name])
    .catch(() => {})
}

// Calls back with the name of each job dispatched from now on, by any
// process. Returns a function that stops.
export function onJobDispatched(callback) {
  let connection = null
  let timer = null
  let failures = 0
  let closed = false
  async function start() {
    try {
      const mine = await postgres().listen(CHANNEL, callback, again)
      if (closed) return await mine.close()
      connection = mine
      failures = 0
    } catch {
      again()
    }
  }
  function again() {
    connection = null
    if (closed) return
    clearTimeout(timer)
    timer = setTimeout(start, RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)])
    timer.unref()
  }
  if (postgres()) void start()
  return async () => {
    closed = true
    clearTimeout(timer)
    await connection?.close().catch(() => {})
  }
}
