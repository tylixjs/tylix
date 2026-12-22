// Load shedding: when the server has more work than it can do, some
// requests are answered 503 with Retry-After at once, before routing, so
// the others still finish in time. Without it every request gets slower
// until clients give up on all of them.
//
// Two limits, either is enough:
//
//   maxInFlight  (MAX_IN_FLIGHT)       requests being answered at the same
//                time in this process, streamed responses included. The
//                Rust and Go servers have the same limit. 0: none.
//   loopDelayMs  (SHED_LOOP_DELAY_MS)  how late the event loop runs. Only
//                Node has one. 0: not watched.
//
// The delay has to stay above the limit for STRIKES checks in a row: one
// slow synchronous call (a big JSON.parse) isn't an overload.

export const RETRY_AFTER_SECONDS = 2
export const OVERLOADED_MESSAGE = 'The server is busy. Try again shortly.'

const CHECK_EVERY_MS = 250
const STRIKES = 3
const WARN_EVERY_MS = 10_000

export function createOverloadGuard({ maxInFlight = 0, loopDelayMs = 0, logger, now = () => performance.now() } = {}) {
  let inFlight = 0
  let strikes = 0
  let expected = 0
  let timer = null
  let shed = 0
  let warnedAt = -Infinity

  function check() {
    const at = now()
    const late = at - expected
    strikes = late > loopDelayMs ? strikes + 1 : 0
    expected = at + CHECK_EVERY_MS
  }

  return {
    // Off: the server skips it for every request.
    active: maxInFlight > 0 || loopDelayMs > 0,
    get inFlight() {
      return inFlight
    },
    get shed() {
      return shed
    },
    get overloaded() {
      return (maxInFlight > 0 && inFlight >= maxInFlight) || strikes >= STRIKES
    },
    // Watches the event loop until stop(). Started when the server listens.
    start() {
      if (timer || !(loopDelayMs > 0)) return
      expected = now() + CHECK_EVERY_MS
      timer = setInterval(check, CHECK_EVERY_MS)
      timer.unref()
    },
    stop() {
      clearInterval(timer)
      timer = null
      strikes = 0
    },
    check,
    // Counts a request until its response is sent or its connection closes.
    track(res) {
      inFlight++
      res.once('close', () => {
        inFlight--
      })
    },
    // Counts a refused request; says so in the log now and then, not once
    // per request, which would add to the load.
    refused() {
      shed++
      const at = now()
      if (at - warnedAt < WARN_EVERY_MS) return
      warnedAt = at
      logger?.warn('Overloaded: answering some requests 503', {
        reason: strikes >= STRIKES ? `the event loop runs more than ${loopDelayMs}ms late` : `${inFlight} requests in progress (MAX_IN_FLIGHT)`,
        shed,
      })
    },
  }
}
