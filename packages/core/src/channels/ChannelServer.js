import { WebSocketServer } from 'ws'
import { randomUUID } from 'node:crypto'
import { CHANNEL_TOPIC } from './broadcast.js'

// The same limits on the Node, Rust and Go channel servers:
//
// - A message from a browser of more than maxPayload bytes (64 KiB, or
//   CHANNELS_MAX_PAYLOAD) closes its connection with 1009. ws's own
//   default is 100 MiB, which one client could use to exhaust memory.
// - Every 30 s each connection is pinged; one that hasn't answered since
//   the last ping (a laptop that went to sleep, a dropped network) is
//   closed, so it stops counting as a client and holding memory.
// - A client that doesn't read what it's sent (more than 1 MiB waiting)
//   misses messages instead of growing the server's memory.
// - authorize(req) on a channel decides who may join: a refusal closes the
//   connection with 1008 "Not allowed". Each client keeps its upgrade
//   request as ws.request (cookies, headers, query) for the handlers.
const DEFAULT_MAX_PAYLOAD = 64 * 1024
const HEARTBEAT_MS = 30_000
const MAX_BUFFERED = 1024 * 1024

export function maxPayloadFromEnv(env = process.env) {
  const raw = env.CHANNELS_MAX_PAYLOAD
  if (raw === undefined || raw === '') return DEFAULT_MAX_PAYLOAD
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`CHANNELS_MAX_PAYLOAD must be a whole number of bytes above 0, got ${JSON.stringify(raw)}.`)
  return n
}

export class ChannelServer {
  constructor({ maxPayload = maxPayloadFromEnv(), heartbeatMs = HEARTBEAT_MS, maxBuffered = MAX_BUFFERED } = {}) {
    this.channels = new Map()
    this.wss = null
    this.maxPayload = maxPayload
    this.heartbeatMs = heartbeatMs
    this.maxBuffered = maxBuffered
    // Marks this server's own relayed messages, which it has delivered already.
    this.id = randomUUID()
  }

  // handlers: { authorize(req), onConnect(ws, req), onMessage(ws, data), onDisconnect(ws) }
  channel(name, handlers) {
    this.channels.set(name, { handlers, clients: new Set() })
    return this
  }

  // Sends to this server's clients on `name`, and through the store (when
  // connected) to the clients of every other channel server.
  broadcast(name, data) {
    this.deliver(name, data)
    this.store?.publish(CHANNEL_TOPIC, { channel: name, data, from: this.id }).catch((err) => {
      console.error('[tylix] Could not relay a channel message:', err.message)
    })
  }

  deliver(name, data) {
    const channel = this.channels.get(name)
    if (!channel) return
    const message = JSON.stringify(data)
    for (const client of channel.clients) {
      // A client this far behind misses the message (see above).
      if (client.readyState === client.OPEN && !(client.bufferedAmount > this.maxBuffered)) client.send(message)
    }
  }

  // Clients connected to `name` on this server.
  count(name) {
    return this.channels.get(name)?.clients.size ?? 0
  }

  // Receives broadcast() calls from the app and from other channel
  // servers through the store, and relays them to this server's clients.
  async connectStore(store) {
    this.store = store
    this.unsubscribe = await store.subscribe(CHANNEL_TOPIC, (message) => {
      if (message?.from === this.id || typeof message?.channel !== 'string') return
      this.deliver(message.channel, message.data)
    })
    return this
  }

  listen(port) {
    this.wss = new WebSocketServer({ port, maxPayload: this.maxPayload })

    this.wss.on('connection', async (ws, req) => {
      const url = new URL(req.url, `http://${req.headers.host}`)
      const channelName = url.pathname.slice(1)
      const channel = this.channels.get(channelName)

      if (!channel) {
        ws.close(1008, `Unknown channel "${channelName}"`)
        return
      }

      ws.request = req
      ws.isAlive = true
      ws.on('pong', () => (ws.isAlive = true))
      // A message that arrives while authorize() runs counts as alive too.
      const early = []
      const onEarly = (raw) => early.push(raw)
      ws.on('message', onEarly)
      ws.on('error', () => {}) // e.g. 1009: ws closes the connection itself

      if (channel.handlers.authorize) {
        let allowed = false
        try {
          allowed = await channel.handlers.authorize(req)
        } catch (err) {
          console.error(`[tylix] authorize() on channel "${channelName}" failed:`, err.message)
        }
        if (!allowed) {
          ws.close(1008, 'Not allowed')
          return
        }
        if (ws.readyState !== ws.OPEN) return
      }

      channel.clients.add(ws)
      channel.handlers.onConnect?.(ws, req)

      const onMessage = (raw) => {
        ws.isAlive = true
        let data
        try {
          data = JSON.parse(raw.toString())
        } catch {
          return // malformed message, ignore rather than crash the connection
        }
        channel.handlers.onMessage?.(ws, data)
      }
      ws.off('message', onEarly)
      ws.on('message', onMessage)
      for (const raw of early) onMessage(raw)

      ws.on('close', () => {
        channel.clients.delete(ws)
        channel.handlers.onDisconnect?.(ws)
      })
    })

    const heartbeat = setInterval(() => {
      for (const ws of this.wss.clients) {
        if (ws.isAlive === false) {
          ws.terminate()
          continue
        }
        ws.isAlive = false
        ws.ping()
      }
    }, this.heartbeatMs)
    heartbeat.unref()
    this.wss.on('close', () => clearInterval(heartbeat))

    return this.wss
  }
}
