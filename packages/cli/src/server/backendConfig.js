// tylix.config for the compiled backends (Rust, Go, Java; rfcs/0001 and
// rfcs/0002).
//
// The config file is JavaScript, so a compiled binary can't read it. Before
// the backend builds, `tylix dev` and `tylix build` write .tylix/config.json
// with what the file sets; a release build embeds it (Rust: crates/
// tylix-pages pack.rs) and the binary layers it under the environment exactly as
// loadConfig does: .env and the shell win, then the config file, then the
// default.
//
//   env     settings the file sets, by the variable that overrides each
//   config  values no variable sets (auth.tokenExpiresInSeconds, the
//           roles setup of app/permissions, frontend.protected, ...)
//
// Only the file's own values are written, never the environment's, and
// never secrets (AUTH_SECRET, passwords, API keys, tokens): those are read
// from the environment where the binary runs, so a build never carries the
// build machine's credentials.

import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { normalizeRouteRules, routeRulesFile } from '@tylix/router/rules'
import { loadAppPermissions } from './permissions.js'

export const BACKEND_CONFIG_FILE = path.join('.tylix', 'config.json')

// [config path, env variable]. The config file's value for the path is
// written under the variable's name.
const ENV_SETTINGS = [
  ['app.name', 'APP_NAME'],
  ['app.env', 'APP_ENV'],
  ['app.debug', 'APP_DEBUG'],
  ['app.url', 'APP_URL'],
  ['server.port', 'PORT'],
  ['server.autoPort', 'AUTO_PORT'],
  ['server.portAttempts', 'PORT_ATTEMPTS'],
  ['server.trustProxy', 'TRUST_PROXY'],
  ['server.trustedOrigins', 'TRUSTED_ORIGINS'],
  ['server.maxBodyBytes', 'MAX_BODY_BYTES'],
  ['server.bodyTimeoutMs', 'BODY_TIMEOUT_MS'],
  ['server.keepAliveTimeoutMs', 'KEEP_ALIVE_TIMEOUT_MS'],
  ['server.maxHeaderBytes', 'MAX_HEADER_BYTES'],
  ['server.maxInFlight', 'MAX_IN_FLIGHT'],
  ['server.csp.mode', 'CSP_MODE'],
  ['server.csp.policy', 'CSP_POLICY'],
  ['server.csp.strict', 'CSP_STRICT'],
  ['server.csp.trustedTypes', 'CSP_TRUSTED_TYPES'],
  ['server.hsts.includeSubDomains', 'HSTS_INCLUDE_SUBDOMAINS'],
  ['server.hsts.preload', 'HSTS_PRELOAD'],
  ['server.resourcePolicy', 'CROSS_ORIGIN_RESOURCE_POLICY'],
  ['observability.logLevel', 'LOG_LEVEL'],
  ['observability.logFormat', 'LOG_FORMAT'],
  ['observability.accessLog', 'ACCESS_LOG'],
  ['observability.slowRequestMs', 'SLOW_REQUEST_MS'],
  ['observability.slowQueryMs', 'SLOW_QUERY_MS'],
  ['observability.metrics', 'METRICS'],
  ['store.driver', 'STORE_DRIVER'],
  ['store.prefix', 'STORE_PREFIX'],
  ['channels.port', 'CHANNELS_PORT'],
  ['logging.default', 'LOG_CHANNEL'],
  ['database.driver', 'DATABASE_DRIVER'],
  ['database.filename', 'DATABASE_FILENAME'],
  ['database.host', 'DATABASE_HOST'],
  ['database.port', 'DATABASE_PORT'],
  ['database.user', 'DATABASE_USER'],
  ['database.database', 'DATABASE_NAME'],
  ['database.ssl', 'DATABASE_SSL'],
  ['database.sslCa', 'DATABASE_SSL_CA'],
  ['mail.driver', 'MAIL_DRIVER'],
  ['mail.from', 'MAIL_FROM'],
  ['mail.host', 'MAIL_HOST'],
  ['mail.port', 'MAIL_PORT'],
  ['mail.user', 'MAIL_USER'],
  ['mail.secure', 'MAIL_SECURE'],
  ['mail.region', 'MAIL_REGION'],
  ['mail.domain', 'MAIL_DOMAIN'],
  ['auth.checkBreachedPasswords', 'AUTH_CHECK_BREACHED_PASSWORDS'],
  ['queue.tries', 'QUEUE_TRIES'],
  ['queue.backoff', 'QUEUE_BACKOFF'],
  ['queue.timeout', 'QUEUE_TIMEOUT'],
  ['queue.keepDoneDays', 'QUEUE_KEEP_DONE_DAYS'],
  ['queue.concurrency', 'QUEUE_CONCURRENCY'],
]

// Values without a variable, copied as they are (JSON-safe parts only).
const TREE_SETTINGS = [
  'auth.tokenExpiresInSeconds',
  'frontend.driver',
  'frontend.ssr',
  'frontend.protected',
  'frontend.loginPath',
  'loadingScreen',
  'typedRoutes',
]

// Never written, whatever the file says.
const SECRETS = new Set([
  'auth.secret',
  'database.password',
  'database.connectionString',
  'database.url',
  'mail.password',
  'mail.apiKey',
  'mail.serverToken',
  'mail.secretAccessKey',
  'mail.sessionToken',
  'mail.accessKeyId',
  'observability.metricsToken',
  'store.redisUrl',
])

function read(object, dotted) {
  let current = object
  for (const key of dotted.split('.')) {
    if (current === null || typeof current !== 'object') return undefined
    current = current[key]
  }
  return current
}

function write(object, dotted, value) {
  const keys = dotted.split('.')
  let current = object
  for (const key of keys.slice(0, -1)) {
    current[key] ??= {}
    current = current[key]
  }
  current[keys.at(-1)] = value
}

// A config value as the environment variable would carry it.
function asEnv(value) {
  if (value === undefined || value === null) return undefined
  if (Array.isArray(value)) return value.map(String).join(',')
  if (typeof value === 'object' || typeof value === 'function') return undefined
  return String(value)
}

// Plain JSON data, or undefined (functions, classes, cycles...).
function plain(value) {
  try {
    const text = JSON.stringify(value)
    return text === undefined ? undefined : JSON.parse(text)
  } catch {
    return undefined
  }
}

// The project's tylix.config module's default export, or {}.
export async function readUserConfig(baseDir, language = 'javascript') {
  const file = path.join(baseDir, `tylix.config.${language === 'typescript' ? 'ts' : 'js'}`)
  try {
    await fs.access(file)
  } catch {
    return {}
  }
  const mod = await import(`${pathToFileURL(file).href}?t=${Date.now()}`)
  return mod.default ?? {}
}

// What .tylix/config.json holds, from the config file's values.
export async function backendConfig(baseDir, userConfig = {}) {
  const env = {}
  for (const [key, variable] of ENV_SETTINGS) {
    if (SECRETS.has(key)) continue
    const value = asEnv(read(userConfig, key))
    if (value !== undefined && value !== '') env[variable] = value
  }
  // A Redis URL without credentials is not a secret.
  const redisUrl = read(userConfig, 'store.redisUrl')
  if (typeof redisUrl === 'string' && !/\/\/[^/]*@/.test(redisUrl)) env.REDIS_URL = redisUrl

  const config = {}
  for (const key of TREE_SETTINGS) {
    const value = plain(read(userConfig, key))
    if (value !== undefined) write(config, key, value)
  }

  // router.rules, normalized (contract/router/README.md, "Route rules"):
  // the binary matches and applies them, it doesn't parse "20mb".
  const { rules } = normalizeRouteRules(read(userConfig, 'router.rules'))
  if (rules.length) write(config, 'router.rules', routeRulesFile(rules).rules)

  // Roles and permissions (tylix make:permissions): the options the
  // binary needs to answer /api/me with the user's access.
  try {
    const permissions = await loadAppPermissions(baseDir)
    if (permissions) {
      const { superAdmin = null, defaultRoles = [] } = permissions.options ?? {}
      config.permissions = { superAdmin, defaultRoles }
    }
  } catch (err) {
    throw new Error(`app/permissions could not be loaded for the backend's .tylix/config.json: ${err.message}`, { cause: err })
  }

  return { version: 1, env, config }
}

// Writes .tylix/config.json (only when it changed, so cargo's
// rerun-if-changed doesn't rebuild for nothing). Resolves the file's path.
export async function writeBackendConfig(baseDir, userConfig) {
  const file = path.join(baseDir, BACKEND_CONFIG_FILE)
  const text = `${JSON.stringify(await backendConfig(baseDir, userConfig), null, 2)}\n`
  const current = await fs.readFile(file, 'utf8').catch(() => null)
  if (current !== text) {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, text)
  }
  return file
}
