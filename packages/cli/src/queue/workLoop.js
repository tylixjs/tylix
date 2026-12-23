// The queue worker's loop, without the queue: which jobs to start, and when
// to look for more. The Rust and Go workers do the same (queue.rs,
// queue/worker.go).
//
// While there are jobs it takes the next ones at once, `concurrency` of
// them at the same time. With none left it looks again after pollMs, or as
// soon as wake() is called.
//
//   due(limit)   the jobs that may run now, oldest first
//   claim(job)   true when this worker got it
//   run(job)     runs it; never throws
//   maintain()   before each look
export function createWorkLoop({ due, claim, run, maintain = async () => {}, onError = () => {}, pollMs = 2000, batch = 5, concurrency = 1 }) {
  const running = new Set()
  const limit = Math.max(batch, concurrency)
  let stopping = false
  let woken = false
  let endWait = null

  const room = async () => {
    while (running.size >= concurrency && !stopping) await Promise.race([...running, stopped])
  }
  let stopNow
  const stopped = new Promise((resolve) => (stopNow = resolve))

  // Starts the jobs that are due; resolves to whether there may be more.
  async function startBatch() {
    await maintain()
    const jobs = await due(limit)
    let more = jobs.length > 0
    for (const job of jobs) {
      await room()
      if (stopping) return false
      // Claimed only when it can start, so a job never waits while it
      // counts as running.
      let mine = false
      try {
        mine = await claim(job)
      } catch (err) {
        onError(err)
        more = false // the database is in trouble: wait for the next poll
      }
      if (!mine) continue
      const one = Promise.resolve(run(job))
        .catch(onError)
        .finally(() => running.delete(one))
      running.add(one)
    }
    return more
  }

  function wait() {
    if (woken || stopping) return
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, pollMs)
      endWait = () => {
        clearTimeout(timer)
        resolve()
      }
    })
  }

  return {
    // Resolves once stopped, with every job finished.
    async start() {
      while (!stopping) {
        await room() // no use in looking before there is room for one more
        if (stopping) break
        woken = false
        const more = await startBatch().catch((err) => (onError(err), false))
        if (more) continue
        await wait()
        endWait = null
      }
      await Promise.all(running)
    },
    wake() {
      woken = true
      endWait?.()
    },
    stop() {
      stopping = true
      stopNow()
      endWait?.()
    },
  }
}
