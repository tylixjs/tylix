import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { backendConfig, writeBackendConfig } from './backendConfig.js'

test('the config file reaches the binary by variable name, secrets never', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-backend-config-'))
  const out = await backendConfig(dir, {
    app: { name: 'Shop', debug: true },
    server: { port: 8080, trustedOrigins: ['https://a.example', 'https://b.example'], csp: { mode: 'enforce' } },
    database: { driver: 'postgres', host: 'db', password: 'hunter2', connectionString: 'postgres://u:p@h/d' },
    auth: { secret: 'never-in-a-build', tokenExpiresInSeconds: 600, checkBreachedPasswords: true },
    mail: { driver: 'smtp', apiKey: 'key', password: 'pw' },
    store: { redisUrl: 'redis://:pw@cache:6379' },
    frontend: { protected: ['/dashboard/**'], vite: { plugins: [() => {}] } },
    queue: { backoff: [10, 60] },
  })
  assert.equal(out.version, 1)
  assert.deepEqual(out.env, {
    APP_NAME: 'Shop',
    APP_DEBUG: 'true',
    PORT: '8080',
    TRUSTED_ORIGINS: 'https://a.example,https://b.example',
    CSP_MODE: 'enforce',
    DATABASE_DRIVER: 'postgres',
    DATABASE_HOST: 'db',
    MAIL_DRIVER: 'smtp',
    AUTH_CHECK_BREACHED_PASSWORDS: 'true',
    QUEUE_BACKOFF: '10,60',
  })
  assert.deepEqual(out.config, { auth: { tokenExpiresInSeconds: 600 }, frontend: { protected: ['/dashboard/**'] } })
  const text = JSON.stringify(out)
  for (const secret of ['hunter2', 'never-in-a-build', 'key', ':pw@', 'u:p@h']) assert.ok(!text.includes(secret), secret)

  const plainRedis = await backendConfig(dir, { store: { redisUrl: 'redis://cache:6379' } })
  assert.equal(plainRedis.env.REDIS_URL, 'redis://cache:6379')

  // Written once; an unchanged config leaves the file (and cargo) alone.
  const file = await writeBackendConfig(dir, { app: { name: 'Shop' } })
  const before = (await fs.stat(file)).mtimeMs
  await new Promise((r) => setTimeout(r, 20))
  await writeBackendConfig(dir, { app: { name: 'Shop' } })
  assert.equal((await fs.stat(file)).mtimeMs, before)
  await fs.rm(dir, { recursive: true, force: true })
})

test('MySQL TLS settings reach the binary', async () => {
  const out = await backendConfig(os.tmpdir(), { database: { driver: 'mysql', ssl: true, sslCa: 'certs/ca.pem' } })
  assert.deepEqual(out.env, { DATABASE_DRIVER: 'mysql', DATABASE_SSL: 'true', DATABASE_SSL_CA: 'certs/ca.pem' })
})

test('roles setup from app/permissions', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-backend-config-'))
  await fs.mkdir(path.join(dir, 'app'))
  await fs.writeFile(
    path.join(dir, 'app', 'permissions.js'),
    "export const permissions = { access() {}, options: { superAdmin: 'super-admin', defaultRoles: ['member'], ttl: 30 } }\n",
  )
  const out = await backendConfig(dir, {})
  assert.deepEqual(out.config.permissions, { superAdmin: 'super-admin', defaultRoles: ['member'] })
  await fs.rm(dir, { recursive: true, force: true })
})
