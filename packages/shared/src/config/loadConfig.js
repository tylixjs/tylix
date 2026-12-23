import path from 'node:path'
import { pathToFileURL } from 'node:url'
import fs from 'node:fs/promises'
import { loadEnv } from './loadEnv.js'
import { resolveFrontendConfig } from './frontendConfig.js'
import { resolveAppSettings } from './appSettings.js'

const DEFAULT_CONFIG = {
  database: {
    driver: 'sqlite',
    filename: 'database.sqlite',
  },
  auth: {
    secret: 'tylix-dev-secret-change-me',
    // Lifetime of an access token. Short on purpose: the rotating refresh
    // session (30 days) keeps people signed in. Capped at 1 hour.
    tokenExpiresInSeconds: 15 * 60,
    // Also refuse passwords found in public breaches (Have I Been Pwned,
    // k-anonymity: only 5 characters of a hash leave the server).
    checkBreachedPasswords: false,
  },
  mail: {
    driver: 'log',
    from: 'noreply@example.com',
    host: '',
    port: 587,
    user: '',
    password: '',
    secure: false,
  },
}

// Reads one variable from the environment. An empty value counts as unset,
// so a blank line such as "MAIL_HOST=" never overrides a default.
function env(name) {
  const value = process.env[name]
  return value === undefined || value === '' ? undefined : value
}

function toNumber(value) {
  if (value === undefined) return undefined
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

function toBoolean(value) {
  if (value === undefined) return undefined
  return value === 'true' || value === '1'
}

// Drops keys whose value is undefined, so they never overwrite a default.
// This also protects projects whose config file still contains
// "secret: process.env.AUTH_SECRET" while that variable is unset.
function defined(object = {}) {
  return Object.fromEntries(
    Object.entries(object).filter(([, value]) => value !== undefined),
  )
}

// Connection defaults per driver, used when neither the config file nor
// .env sets a value. The database name defaults to the project folder name,
// which is what the scaffolder uses.
function driverDefaults(driver, cwd) {
  const name = path.basename(cwd)
  switch (driver) {
    case 'sqlite':
      return { filename: 'database.sqlite' }
    case 'postgres':
      return {
        host: '127.0.0.1',
        port: 5432,
        user: 'postgres',
        password: '',
        database: name,
      }
    case 'cockroach':
      return {
        host: '127.0.0.1',
        port: 26257,
        user: 'root',
        password: '',
        database: name,
      }
    case 'mysql':
    case 'mariadb':
      return {
        host: '127.0.0.1',
        port: 3306,
        user: 'root',
        password: '',
        database: name,
      }
    case 'mongodb':
      return { url: 'mongodb://localhost:27017', database: name }
    default:
      return {}
  }
}

// DATABASE_POOL_MAX: the most connections the app opens to the database
// (per process; default 10, as on the Rust and Go servers).
function poolMaxFromEnv() {
  const raw = env('DATABASE_POOL_MAX')
  if (raw === undefined || raw === '') return undefined
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`DATABASE_POOL_MAX must be a whole number above 0, got ${JSON.stringify(raw)}.`)
  }
  return n
}

// DATABASE_QUERY_TIMEOUT_MS: the database stops a statement that runs
// longer (0, the default: no limit).
function queryTimeoutFromEnv() {
  const raw = env('DATABASE_QUERY_TIMEOUT_MS')
  if (raw === undefined || raw === '') return undefined
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`DATABASE_QUERY_TIMEOUT_MS must be a whole number, 0 or more, got ${JSON.stringify(raw)}.`)
  }
  return n
}

// DATABASE_REPLICA_HOSTS ("db2,db3:5433"): the read replicas replica()
// reads from, as [{ host, port }].
function replicasFromEnv() {
  const entries = (env('DATABASE_REPLICA_HOSTS') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  if (entries.length === 0) return undefined
  return entries.map((entry) => {
    // An IPv6 address without a port has colons of its own.
    const [, host, port] = /^(\[[^\]]+\]|[^:]+)(?::(.*))?$/.exec(entry) ?? [null, entry]
    const n = port === undefined ? undefined : Number(port)
    if (n !== undefined && !(Number.isInteger(n) && n > 0 && n <= 65535)) {
      throw new Error(`DATABASE_REPLICA_HOSTS has a bad port: ${JSON.stringify(entry)}.`)
    }
    return defined({ host: host.replace(/^\[|\]$/g, ''), port: n })
  })
}

// TYLIX_DB_READ_ONLY=1: every connection this process opens refuses writes
// (`tylix tinker --read-only`). The Rust and Go servers read it too.
function readOnlyFromEnv() {
  return toBoolean(env('TYLIX_DB_READ_ONLY')) ? { readOnly: true } : {}
}

function databaseFromEnv(driver) {
  const poolMax = driver === 'sqlite' ? undefined : poolMaxFromEnv()
  const queryTimeoutMs = queryTimeoutFromEnv()
  const replicas = replicasFromEnv()
  switch (driver) {
    case 'sqlite':
      return defined({ filename: env('DATABASE_FILENAME') })
    case 'postgres':
    case 'cockroach':
      // DATABASE_URL (a full postgresql:// URL, as hosted databases and
      // CockroachDB Cloud give out) wins over the separate values.
      // DATABASE_SSL=true turns on TLS.
      return defined({
        connectionString: env('DATABASE_URL'),
        host: env('DATABASE_HOST'),
        port: toNumber(env('DATABASE_PORT')),
        user: env('DATABASE_USER'),
        password: env('DATABASE_PASSWORD'),
        database: env('DATABASE_NAME'),
        ssl: toBoolean(env('DATABASE_SSL')),
        poolMax,
        queryTimeoutMs,
        replicas,
      })
    case 'mysql':
    case 'mariadb':
      return defined({
        host: env('DATABASE_HOST'),
        port: toNumber(env('DATABASE_PORT')),
        user: env('DATABASE_USER'),
        password: env('DATABASE_PASSWORD'),
        database: env('DATABASE_NAME'),
        // TLS with the certificate checked; DATABASE_SSL_CA is the file of
        // a provider's own CA, and turns TLS on by itself.
        ssl: toBoolean(env('DATABASE_SSL')),
        sslCa: env('DATABASE_SSL_CA'),
        allowPublicKeyRetrieval: toBoolean(env('DATABASE_ALLOW_PUBLIC_KEY_RETRIEVAL')),
        poolMax,
        queryTimeoutMs,
        replicas,
      })
    case 'mongodb':
      return defined({
        url: env('DATABASE_URL'),
        database: env('DATABASE_NAME'),
        poolMax,
      })
    default:
      return {}
  }
}

function resolveDatabase(userDatabase, cwd) {
  const envDriver = env('DATABASE_DRIVER')
  // DATABASE_DRIVER=none keeps the default connection, exactly as
  // projects generated with "none" behaved before.
  const useEnv = envDriver !== undefined && envDriver !== 'none'
  const driver =
    (useEnv ? envDriver : userDatabase?.driver) ?? DEFAULT_CONFIG.database.driver

  return {
    ...driverDefaults(driver, cwd),
    ...defined(userDatabase),
    ...(useEnv ? databaseFromEnv(driver) : {}),
    ...readOnlyFromEnv(),
    driver,
  }
}

function mailFromEnv() {
  return defined({
    driver: env('MAIL_DRIVER'),
    from: env('MAIL_FROM'),
    host: env('MAIL_HOST'),
    port: toNumber(env('MAIL_PORT')),
    user: env('MAIL_USER'),
    password: env('MAIL_PASSWORD'),
    secure: toBoolean(env('MAIL_SECURE')),
  })
}

// Order, lowest to highest: built-in defaults, driver defaults, the project's
// tylix.config file, then .env. The config file holds project options; the
// connection details and secrets come from .env.
export async function loadConfig(cwd = process.cwd(), language = 'javascript') {
  await loadEnv(cwd)

  const extension = language === 'typescript' ? 'ts' : 'js'
  const configPath = path.join(cwd, `tylix.config.${extension}`)

  const exists = await fs
    .access(configPath)
    .then(() => true)
    .catch(() => false)

  let userConfig = {}

  if (exists) {
    const module = await import(pathToFileURL(configPath).href)
    userConfig = module.default ?? {}
  } else {
    // The config file is optional (.env and the defaults are enough), but a
    // JS/TS mismatch is almost always a mistake, so say so.
    const otherExtension = extension === 'ts' ? 'js' : 'ts'
    const otherPath = path.join(cwd, `tylix.config.${otherExtension}`)
    const otherExists = await fs
      .access(otherPath)
      .then(() => true)
      .catch(() => false)

    if (otherExists) {
      console.warn(
        `⚠ Expected tylix.config.${extension} (project detected as ${language}), ` +
          `but found tylix.config.${otherExtension} instead. ` +
          `It is being ignored, so only .env and the defaults apply. ` +
          `Rename the file to match.`,
      )
    }
  }

  // Where each app/server/channels value came from, for "tylix doctor".
  const sources = {}
  const settings = resolveAppSettings(userConfig, sources)

  const config = {
    ...DEFAULT_CONFIG,
    ...userConfig,
    ...settings,
    database: resolveDatabase(userConfig.database, cwd),
    auth: {
      ...DEFAULT_CONFIG.auth,
      ...defined(userConfig.auth),
      ...defined({
        secret: env('AUTH_SECRET'),
        checkBreachedPasswords: env('AUTH_CHECK_BREACHED_PASSWORDS') === undefined ? undefined : env('AUTH_CHECK_BREACHED_PASSWORDS') === 'true',
      }),
    },
    mail: {
      ...DEFAULT_CONFIG.mail,
      ...defined(userConfig.mail),
      ...mailFromEnv(),
    },
    frontend: resolveFrontendConfig(userConfig.frontend),
  }
  Object.defineProperty(config, 'sources', { value: sources, enumerable: false })
  return config
}