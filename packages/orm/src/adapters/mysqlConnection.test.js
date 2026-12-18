import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isLoopbackHost, mysqlConnectionOptions } from './mysqlConnection.js'
import { normalizeDatabaseError } from './DatabaseError.js'

test('loopback hosts', () => {
  for (const host of [undefined, '', 'localhost', 'LOCALHOST', '127.0.0.1', '127.1.2.3', '::1']) assert.ok(isLoopbackHost(host), String(host))
  for (const host of ['db', '10.0.0.5', '127.example.com', '127.0.0.1.example.com', 'localhost.example.com', '0.0.0.0']) assert.ok(!isLoopbackHost(host), host)
})

test('the public key is fetched on loopback only, unless the app decides', async () => {
  const allowed = async (config) => (await mysqlConnectionOptions(config)).allowPublicKeyRetrieval === true
  assert.equal(await allowed({ host: '127.0.0.1' }), true)
  assert.equal(await allowed({ host: 'db.example.com' }), false)
  assert.equal(await allowed({ host: 'db', allowPublicKeyRetrieval: true }), true)
  assert.equal(await allowed({ host: '127.0.0.1', allowPublicKeyRetrieval: false }), false)
})

test('ssl: true checks the certificate and the host name', async () => {
  const config = { host: 'db.example.com', ssl: true }
  const first = await mysqlConnectionOptions(config)
  assert.deepEqual(first.ssl, { verifyIdentity: true })
  assert.notEqual(first.ssl, (await mysqlConnectionOptions(config)).ssl, 'mysql2 writes to it')
  assert.equal((await mysqlConnectionOptions({ ssl: false })).ssl, undefined)
  assert.equal((await mysqlConnectionOptions({})).ssl, undefined)
  assert.equal((await mysqlConnectionOptions({ ssl: 'Amazon RDS' })).ssl, 'Amazon RDS')
  assert.deepEqual((await mysqlConnectionOptions({ ssl: { ca: 'PEM' } })).ssl, { verifyIdentity: true, ca: 'PEM' })
})

test('sslCa is read from its file and turns TLS on', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-ca-'))
  const sslCa = path.join(dir, 'ca.pem')
  await fs.writeFile(sslCa, 'PEM')
  assert.deepEqual((await mysqlConnectionOptions({ sslCa })).ssl, { verifyIdentity: true, ca: 'PEM' })
  assert.equal((await mysqlConnectionOptions({ sslCa, ssl: false })).ssl, undefined)
  await assert.rejects(mysqlConnectionOptions({ sslCa: path.join(dir, 'no.pem') }), /DATABASE_SSL_CA=.*no\.pem.*ENOENT/)
  await fs.rm(dir, { recursive: true, force: true })
})

test('a refused login says which Tylix setting to use', () => {
  const cause = Object.assign(new Error('set `allowPublicKeyRetrieval`'), { code: 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED' })
  const err = normalizeDatabaseError('mysql', cause)
  assert.equal(err.kind, 'insecure_login')
  assert.match(err.message, /DATABASE_SSL=true/)
  assert.equal(err.cause, cause)
})
