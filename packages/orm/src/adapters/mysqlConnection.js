import fs from 'node:fs/promises'
import net from 'node:net'

// True when the connection never leaves this machine, so nobody on a
// network can read or change it.
export function isLoopbackHost(host) {
  if (!host) return true // mysql2's default is localhost
  const name = String(host).toLowerCase()
  return name === 'localhost' || name === '::1' || (net.isIPv4(name) && name.startsWith('127.'))
}

async function readCa(file) {
  try {
    return await fs.readFile(file, 'utf8')
  } catch (err) {
    throw new Error(`Cannot read the database's CA certificate (DATABASE_SSL_CA=${file}): ${err.code ?? err.message}`, { cause: err })
  }
}

// The mysql2 options for a database config. Both the pool (MysqlAdapter)
// and ensureDatabaseExists connect with these, so they always agree.
export async function mysqlConnectionOptions({
  host,
  port,
  user,
  password,
  database,
  ssl,
  sslCa,
  allowPublicKeyRetrieval,
  serverPublicKey,
} = {}) {
  const options = { host, port, user, password }
  if (database !== undefined) options.database = database

  if (typeof ssl === 'string') {
    options.ssl = ssl // a mysql2 profile name
  } else if (ssl || (sslCa && ssl !== false)) {
    // mysql2 checks the certificate's issuer by default but not that it
    // belongs to this host: verifyIdentity does that. A new object each
    // time, because mysql2 writes to it.
    options.ssl = {
      verifyIdentity: true,
      ...(sslCa ? { ca: await readCa(sslCa) } : {}),
      ...(typeof ssl === 'object' ? ssl : {}),
    }
  }

  // MySQL 8's login (caching_sha2_password) encrypts the password with the
  // server's public key when there is no TLS. Asking the server for that
  // key is safe only if nobody can replace it on the way, so mysql2 (3.26+)
  // refuses by default. On loopback nobody can.
  if (serverPublicKey) options.serverPublicKey = serverPublicKey
  if (allowPublicKeyRetrieval ?? isLoopbackHost(host)) options.allowPublicKeyRetrieval = true
  return options
}
