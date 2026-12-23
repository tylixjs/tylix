// Read replicas (DATABASE_REPLICA_HOSTS): what replica() in
// model/ConnectionManager.js reads from.
import { ConnectionManager } from '../model/ConnectionManager.js'

// How long a replica that can't be reached is left alone, and how long one
// may take to accept a connection before the next one is asked.
const REST_MS = 10_000
const CONNECT_TIMEOUT_MS = 2000

const LOST = /^(57P0\d|08\w{3}|53300|ER_CON_COUNT_ERROR|ER_SERVER_SHUTDOWN|PROTOCOL_CONNECTION_LOST|ECONN\w+|ENOTFOUND|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN)$/

// An error of the connection rather than of the statement: another server
// may answer it.
function connectionLost(err) {
  const codes = [err?.code, err?.cause?.code].filter(Boolean).map(String)
  return err?.kind === 'connection_failed' || codes.some((code) => LOST.test(code)) || /timeout exceeded when trying to connect|Connection terminated/.test(err?.message ?? '')
}

// `config` at another host (and port).
function replicaConfig({ replicas, ...config }, { host, port }) {
  const own = { ...config, host, port: port ?? config.port, readOnly: true, connectTimeoutMs: CONNECT_TIMEOUT_MS }
  if (config.connectionString) {
    const url = new URL(config.connectionString)
    url.host = host.includes(':') ? `[${host}]` : host
    if (port) url.port = String(port)
    own.connectionString = url.href
  }
  return own
}

/**
 * The adapter replica() reads through: the primary's, but each statement
 * goes to the next replica. One that can't be reached is skipped for 10 s;
 * with none left, the primary answers. Inside a transaction of the primary,
 * reads stay in the transaction.
 */
export function createReplicaAdapter(primary, config, create, now = () => Date.now()) {
  const replicas = config.replicas.map((entry) => ({ adapter: create(replicaConfig(config, entry)), connected: null, restsUntil: 0 }))
  let next = 0

  const ask = async (replica, sql, params) => {
    replica.connected ??= replica.adapter.connect().catch((err) => {
      replica.connected = null
      throw Object.assign(new Error(err.message, { cause: err }), { kind: 'connection_failed' })
    })
    await replica.connected
    return replica.adapter.execute(sql, params)
  }

  return Object.assign(Object.create(primary), {
    async execute(sql, params = []) {
      if (primary.tx.getStore()) return primary.execute(sql, params)
      const first = next++
      for (let i = 0; i < replicas.length; i++) {
        const replica = replicas[(first + i) % replicas.length]
        const rests = replica.restsUntil
        if (now() < rests) continue
        // After its rest, one statement tries it; the others go on without
        // it until that one has an answer.
        if (rests) replica.restsUntil = now() + REST_MS
        try {
          const result = await ask(replica, sql, params)
          replica.restsUntil = 0
          return result
        } catch (err) {
          if (!connectionLost(err)) {
            replica.restsUntil = 0
            throw err
          }
          replica.restsUntil = now() + REST_MS
        }
      }
      return primary.execute(sql, params)
    },
    async run(sql, params) {
      if (primary.tx.getStore()) return primary.run(sql, params)
      throw new Error('replica() only reads. Write to the database itself.')
    },
    async transaction(fn) {
      if (primary.tx.getStore()) return fn()
      throw new Error('replica() has no transactions. Start one outside it.')
    },
    // The replicas' connections; the primary closes itself.
    async close() {
      await Promise.all(replicas.map((r) => r.adapter.close().catch(() => {})))
    },
  })
}

// Used by the app's start: the primary, with its replicas when it has any.
export function useDatabase(primary, config, create) {
  const replicas = config.replicas?.length && typeof primary.execute === 'function' ? createReplicaAdapter(primary, config, create) : null
  ConnectionManager.setAdapter(primary, replicas)
  if (!replicas) return primary
  const close = primary.close.bind(primary)
  primary.close = async () => {
    await replicas.close()
    await close()
  }
  return primary
}
