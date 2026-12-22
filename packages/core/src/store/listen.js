// Being told about new messages instead of asking every 250ms: PostgreSQL's
// LISTEN/NOTIFY. publish() sends the message's id with its row
// (tylix_events stays where messages are read from), and each process keeps
// one connection of its own that listens.
//
// `wake(id)` is called for each new message and `up(true | false)` when
// notifications start or stop arriving. They count as arriving only once
// one sent through the app's normal connections came back: behind a
// connection pooler in transaction mode (PgBouncer) LISTEN succeeds but
// nothing ever arrives, and the store then keeps polling.
//
// The Rust and Go servers send and listen on the same channel.

import { randomUUID } from 'node:crypto'

export const NOTIFY_CHANNEL = 'tylix_events'
const HELLO = 'hello:'
const HELLO_TIMEOUT_MS = 3000
const RETRY_MS = [1000, 2000, 5000, 10_000, 30_000]

export function createListener({ adapter, wake, up, helloTimeoutMs = HELLO_TIMEOUT_MS, retryMs = RETRY_MS }) {
  let connection = null
  let retry = null
  let failures = 0
  let closed = false

  function lost() {
    if (!connection) return
    connection = null
    up(false)
    again()
  }

  function again() {
    if (closed || retry) return
    retry = setTimeout(() => {
      retry = null
      void start()
    }, retryMs[Math.min(failures++, retryMs.length - 1)])
    retry.unref()
  }

  async function start() {
    const hello = HELLO + randomUUID()
    let heard
    const answered = new Promise((resolve) => (heard = resolve))
    let mine = null
    try {
      mine = await adapter().listen(
        NOTIFY_CHANNEL,
        (payload) => {
          if (payload === hello) heard(true)
          else if (!payload.startsWith(HELLO)) wake(Number(payload))
        },
        () => {
          if (connection === mine) lost()
        },
      )
      if (closed) return await mine.close()
      connection = mine
      await adapter().get('SELECT pg_notify(?, ?) AS sent', [NOTIFY_CHANNEL, hello])
      const timer = setTimeout(() => heard(false), helloTimeoutMs)
      const works = await answered
      clearTimeout(timer)
      if (closed || connection !== mine) return
      if (!works) {
        // A pooler that drops notifications will go on doing so.
        connection = null
        await mine.close()
        return
      }
      failures = 0
      up(true)
    } catch {
      if (connection === mine) connection = null
      await mine?.close().catch(() => {})
      again()
    }
  }

  return {
    start,
    async close() {
      closed = true
      clearTimeout(retry)
      const mine = connection
      connection = null
      await mine?.close().catch(() => {})
    },
  }
}
