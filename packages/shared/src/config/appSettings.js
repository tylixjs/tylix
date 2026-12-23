// The app, server and channels sections of the config: everything the
// server used to read straight from process.env, in one place, parsed and
// checked once. Each value comes from (lowest to highest) the default, the
// tylix.config file, then the environment (.env files or the shell).
//
// A value that can't be used (PORT=abc, CSP_MODE=strict) stops the app
// with a message naming the variable, instead of silently falling back.

import { envSource } from './loadEnv.js'

export const CSP_MODES = ['off', 'report-only', 'enforce']
// CSP_STRICT: how the policy without 'unsafe-inline' scripts is sent.
export const CSP_STRICT_MODES = ['enforce', 'report', 'off']
// CROSS_ORIGIN_RESOURCE_POLICY: which sites may load the app's files.
export const RESOURCE_POLICIES = ['same-origin', 'same-site', 'cross-origin', 'off']
export const LOG_LEVELS = ['debug', 'info', 'notice', 'warn', 'warning', 'error', 'critical', 'alert', 'emergency', 'silent']

function raw(name) {
  const value = process.env[name]
  return value === undefined || value === '' ? undefined : value
}

function invalid(label, expected, value) {
  return new Error(`Config: ${label} must be ${expected}, got ${JSON.stringify(value)}.`)
}

const parsers = {
  string: (value) => String(value),
  boolean(value, label) {
    if (typeof value === 'boolean') return value
    const text = String(value).trim().toLowerCase()
    if (['true', '1', 'yes', 'on'].includes(text)) return true
    if (['false', '0', 'no', 'off'].includes(text)) return false
    throw invalid(label, 'true or false', value)
  },
  port(value, label) {
    const number = Number(value)
    if (!Number.isInteger(number) || number < 1 || number > 65535) throw invalid(label, 'a port number (1-65535)', value)
    return number
  },
  positiveInteger(value, label) {
    const number = Number(value)
    if (!Number.isInteger(number) || number < 1) throw invalid(label, 'a whole number above 0', value)
    return number
  },
  list(value, label) {
    if (Array.isArray(value)) return value.map(String)
    if (typeof value !== 'string') throw invalid(label, 'a list', value)
    return value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
  },
  url(value, label) {
    try {
      return new URL(String(value)).toString().replace(/\/$/, '')
    } catch {
      throw invalid(label, 'a full URL such as https://example.com', value)
    }
  },
  nonNegativeInteger(value, label) {
    const number = Number(value)
    if (!Number.isInteger(number) || number < 0) throw invalid(label, 'a whole number, 0 or more', value)
    return number
  },
  logLevel(value, label) {
    const level = String(value).trim().toLowerCase()
    if (!LOG_LEVELS.includes(level)) throw invalid(label, LOG_LEVELS.join(', '), value)
    return level
  },
  logFormat(value, label) {
    const format = String(value).trim().toLowerCase()
    if (format !== 'json' && format !== 'pretty') throw invalid(label, 'json or pretty', value)
    return format
  },
  // true, false, or "api" (only /api/ requests).
  accessLog(value, label) {
    if (String(value).trim().toLowerCase() === 'api') return 'api'
    return parsers.boolean(value, label)
  },
  backend(value, label) {
    const backend = String(value).trim().toLowerCase()
    if (!['node', 'rust', 'go'].includes(backend)) throw invalid(label, 'node, rust or go', value)
    return backend
  },
  storeDriver(value, label) {
    const driver = String(value).trim().toLowerCase()
    if (!['memory', 'database', 'redis'].includes(driver)) throw invalid(label, 'memory, database or redis', value)
    return driver
  },
  // A number of processes, or "auto" for one per CPU core.
  workers(value, label) {
    if (String(value).trim().toLowerCase() === 'auto') return 'auto'
    return parsers.positiveInteger(value, label)
  },
  cspMode(value, label) {
    const mode = String(value).trim().toLowerCase()
    if (!CSP_MODES.includes(mode)) throw invalid(label, CSP_MODES.join(', '), value)
    return mode
  },
  cspStrict(value, label) {
    const mode = String(value).trim().toLowerCase()
    if (!CSP_STRICT_MODES.includes(mode)) throw invalid(label, CSP_STRICT_MODES.join(', '), value)
    return mode
  },
  resourcePolicy(value, label) {
    const policy = String(value).trim().toLowerCase()
    if (!RESOURCE_POLICIES.includes(policy)) throw invalid(label, RESOURCE_POLICIES.join(', '), value)
    return policy
  },
}

// One setting: the env variable wins, then the config file, then the
// default. Records where the value came from in `sources`.
function setting(sources, key, { env, fileValue, fallback, type }) {
  const parse = parsers[type]
  const fromEnv = env ? raw(env) : undefined
  if (fromEnv !== undefined) {
    sources[key] = { from: envSource(env) ?? 'environment', env }
    return parse(fromEnv, env)
  }
  if (fileValue !== undefined && fileValue !== null) {
    sources[key] = { from: 'tylix.config', env }
    return parse(fileValue, `tylix.config ${key}`)
  }
  sources[key] = { from: 'default', env }
  return typeof fallback === 'function' ? fallback() : fallback
}

export function resolveAppSettings(userConfig = {}, sources = {}) {
  const app = userConfig.app ?? {}
  const server = userConfig.server ?? {}
  const csp = server.csp ?? {}
  const hsts = server.hsts ?? {}
  const channels = userConfig.channels ?? {}

  // NODE_ENV=production is what "tylix start" sets; APP_ENV can name any
  // environment (local, staging, production).
  const env = setting(sources, 'app.env', {
    env: raw('APP_ENV') !== undefined ? 'APP_ENV' : 'NODE_ENV',
    fileValue: app.env,
    fallback: 'development',
    type: 'string',
  })
  const production = env === 'production' || process.env.NODE_ENV === 'production'

  const resolvedApp = {
    name: setting(sources, 'app.name', { env: 'APP_NAME', fileValue: app.name, fallback: 'Tylix', type: 'string' }),
    env,
    production,
    debug: setting(sources, 'app.debug', { env: 'APP_DEBUG', fileValue: app.debug, fallback: false, type: 'boolean' }),
    url: setting(sources, 'app.url', { env: 'APP_URL', fileValue: app.url, fallback: undefined, type: 'url' }),
  }

  const resolvedServer = {
    port: setting(sources, 'server.port', { env: 'PORT', fileValue: server.port, fallback: 3000, type: 'port' }),
    // Try the next port when this one is taken. Off in production, where a
    // proxy or process manager expects a fixed port.
    autoPort: setting(sources, 'server.autoPort', {
      env: 'AUTO_PORT',
      fileValue: server.autoPort,
      fallback: !production,
      type: 'boolean',
    }),
    portAttempts: setting(sources, 'server.portAttempts', {
      env: 'PORT_ATTEMPTS',
      fileValue: server.portAttempts,
      fallback: 10,
      type: 'positiveInteger',
    }),
    // Believe X-Forwarded-* headers. Only behind a proxy you control.
    trustProxy: setting(sources, 'server.trustProxy', {
      env: 'TRUST_PROXY',
      fileValue: server.trustProxy,
      fallback: false,
      type: 'boolean',
    }),
    // Other origins allowed to make browser write requests. APP_URL is
    // always allowed.
    trustedOrigins: setting(sources, 'server.trustedOrigins', {
      env: 'TRUSTED_ORIGINS',
      fileValue: server.trustedOrigins,
      fallback: () => [],
      type: 'list',
    }),
    // Processes "tylix start" runs, sharing the port: a number, or "auto"
    // for one per CPU core.
    workers: setting(sources, 'server.workers', { env: 'WORKERS', fileValue: server.workers, fallback: 1, type: 'workers' }),
    maxBodyBytes: setting(sources, 'server.maxBodyBytes', {
      env: 'MAX_BODY_BYTES',
      fileValue: server.maxBodyBytes,
      fallback: 1024 * 1024,
      type: 'positiveInteger',
    }),
    // How long an idle keep-alive connection stays open. Longer than the
    // idle timeout of the load balancer in front (AWS ALB: 60 s), or it
    // reuses a connection the app just closed and the client gets a 502.
    keepAliveTimeoutMs: setting(sources, 'server.keepAliveTimeoutMs', {
      env: 'KEEP_ALIVE_TIMEOUT_MS',
      fileValue: server.keepAliveTimeoutMs,
      fallback: 65_000,
      type: 'positiveInteger',
    }),
    // How long a request's body may take to arrive; slower gets a 408.
    bodyTimeoutMs: setting(sources, 'server.bodyTimeoutMs', {
      env: 'BODY_TIMEOUT_MS',
      fileValue: server.bodyTimeoutMs,
      fallback: 60_000,
      type: 'positiveInteger',
    }),
    // Request line and headers together; bigger gets a 431.
    maxHeaderBytes: setting(sources, 'server.maxHeaderBytes', {
      env: 'MAX_HEADER_BYTES',
      fileValue: server.maxHeaderBytes,
      fallback: 16 * 1024,
      type: 'positiveInteger',
    }),
    // Load shedding: requests answered at the same time per process (0: no
    // limit), and how late the event loop may run (0: not watched). Above
    // either, requests get a 503 with Retry-After.
    maxInFlight: setting(sources, 'server.maxInFlight', {
      env: 'MAX_IN_FLIGHT',
      fileValue: server.maxInFlight,
      fallback: 0,
      type: 'nonNegativeInteger',
    }),
    shedLoopDelayMs: setting(sources, 'server.shedLoopDelayMs', {
      env: 'SHED_LOOP_DELAY_MS',
      fileValue: server.shedLoopDelayMs,
      // Compiling pages in development blocks the loop: not an overload.
      fallback: production ? 1000 : 0,
      type: 'nonNegativeInteger',
    }),
    // On SIGTERM: how long to keep accepting connections while /ready says
    // 503 (time for the load balancer to notice), then how long open
    // requests may take to finish.
    shutdownDelayMs: setting(sources, 'server.shutdownDelayMs', {
      env: 'SHUTDOWN_DELAY_MS',
      fileValue: server.shutdownDelayMs,
      fallback: 0,
      type: 'nonNegativeInteger',
    }),
    shutdownTimeoutMs: setting(sources, 'server.shutdownTimeoutMs', {
      env: 'SHUTDOWN_TIMEOUT_MS',
      fileValue: server.shutdownTimeoutMs,
      fallback: 10_000,
      type: 'positiveInteger',
    }),
    csp: {
      mode: setting(sources, 'server.csp.mode', {
        env: 'CSP_MODE',
        fileValue: csp.mode,
        fallback: production ? 'report-only' : 'off',
        type: 'cspMode',
      }),
      policy: setting(sources, 'server.csp.policy', {
        env: 'CSP_POLICY',
        fileValue: csp.policy,
        // Unset: the server's built-in policy.
        fallback: undefined,
        type: 'string',
      }),
      // enforce: the strict policy (no 'unsafe-inline' scripts) is
      // enforced; report: sent as Content-Security-Policy-Report-Only next
      // to the default policy; off: the default policy alone.
      strict: setting(sources, 'server.csp.strict', {
        env: 'CSP_STRICT',
        fileValue: csp.strict,
        fallback: 'enforce',
        type: 'cspStrict',
      }),
      // Trusted Types in the strict policy: the browser refuses plain
      // strings as markup (innerHTML) and script URLs.
      trustedTypes: setting(sources, 'server.csp.trustedTypes', {
        env: 'CSP_TRUSTED_TYPES',
        fileValue: csp.trustedTypes,
        fallback: false,
        type: 'boolean',
      }),
    },
    // Strict-Transport-Security, sent over HTTPS only.
    hsts: {
      includeSubDomains: setting(sources, 'server.hsts.includeSubDomains', {
        env: 'HSTS_INCLUDE_SUBDOMAINS',
        fileValue: hsts.includeSubDomains,
        fallback: false,
        type: 'boolean',
      }),
      preload: setting(sources, 'server.hsts.preload', {
        env: 'HSTS_PRELOAD',
        fileValue: hsts.preload,
        fallback: false,
        type: 'boolean',
      }),
    },
    // Cross-Origin-Resource-Policy: which sites may load the app's files.
    resourcePolicy: setting(sources, 'server.resourcePolicy', {
      env: 'CROSS_ORIGIN_RESOURCE_POLICY',
      fileValue: server.resourcePolicy,
      fallback: 'same-origin',
      type: 'resourcePolicy',
    }),
  }

  const observability = userConfig.observability ?? {}
  const resolvedObservability = {
    logLevel: setting(sources, 'observability.logLevel', { env: 'LOG_LEVEL', fileValue: observability.logLevel, fallback: 'info', type: 'logLevel' }),
    // JSON lines for log collectors in production, readable lines otherwise.
    logFormat: setting(sources, 'observability.logFormat', {
      env: 'LOG_FORMAT',
      fileValue: observability.logFormat,
      fallback: production ? 'json' : 'pretty',
      type: 'logFormat',
    }),
    accessLog: setting(sources, 'observability.accessLog', {
      env: 'ACCESS_LOG',
      fileValue: observability.accessLog,
      fallback: production ? true : 'api',
      type: 'accessLog',
    }),
    slowRequestMs: setting(sources, 'observability.slowRequestMs', {
      env: 'SLOW_REQUEST_MS',
      fileValue: observability.slowRequestMs,
      fallback: 1000,
      type: 'nonNegativeInteger',
    }),
    slowQueryMs: setting(sources, 'observability.slowQueryMs', {
      env: 'SLOW_QUERY_MS',
      fileValue: observability.slowQueryMs,
      fallback: 200,
      type: 'nonNegativeInteger',
    }),
    // Prometheus metrics at /metrics.
    metrics: setting(sources, 'observability.metrics', { env: 'METRICS', fileValue: observability.metrics, fallback: false, type: 'boolean' }),
    // When set, /metrics needs "Authorization: Bearer <token>"; when not,
    // it answers only requests from this machine.
    metricsToken: setting(sources, 'observability.metricsToken', {
      env: 'METRICS_TOKEN',
      fileValue: observability.metricsToken,
      fallback: undefined,
      type: 'string',
    }),
  }

  const store = userConfig.store ?? {}
  const resolvedStore = {
    // Where rate limits, the cache and channel messages live. "database"
    // (default) shares them between processes through the app's database;
    // "redis" is faster for heavy traffic; "memory" is one process only.
    driver: setting(sources, 'store.driver', { env: 'STORE_DRIVER', fileValue: store.driver, fallback: 'database', type: 'storeDriver' }),
    redisUrl: setting(sources, 'store.redisUrl', { env: 'REDIS_URL', fileValue: store.redisUrl, fallback: 'redis://127.0.0.1:6379', type: 'string' }),
    prefix: setting(sources, 'store.prefix', {
      env: 'STORE_PREFIX',
      fileValue: store.prefix,
      fallback: `${String(resolvedApp.name).toLowerCase().replace(/[^a-z0-9]+/g, '-')}:`,
      type: 'string',
    }),
  }

  // Log channels, as in Laravel (see @tylix/core logging.js). LOG_CHANNEL
  // picks the default channel, LOG_STACK the channels the "stack" channel
  // writes to, LOG_DAILY_DAYS how long daily files are kept.
  const logging = userConfig.logging ?? {}
  const userChannels = logging.channels ?? {}
  const resolvedLogging = {
    default: setting(sources, 'logging.default', { env: 'LOG_CHANNEL', fileValue: logging.default, fallback: 'stack', type: 'string' }),
    channels: { ...userChannels },
  }
  const stack = setting(sources, 'logging.stack', {
    env: 'LOG_STACK',
    fileValue: userChannels.stack?.channels,
    fallback: () => ['console', 'daily'],
    type: 'list',
  })
  resolvedLogging.channels.stack = { driver: 'stack', ...userChannels.stack, channels: stack }
  const days = setting(sources, 'logging.days', {
    env: 'LOG_DAILY_DAYS',
    fileValue: userChannels.daily?.days,
    fallback: 14,
    type: 'nonNegativeInteger',
  })
  resolvedLogging.channels.daily = { driver: 'daily', path: 'storage/logs/tylix.log', ...userChannels.daily, days }

  const resolvedChannels = {
    port: setting(sources, 'channels.port', { env: 'CHANNELS_PORT', fileValue: channels.port, fallback: 6001, type: 'port' }),
  }

  // Which server runs the API: "node" (the default) or "rust", the app's
  // server/ crate (rfcs/0001-rust-backend.md). Pages are the same either way.
  const backend = setting(sources, 'backend', { env: 'TYLIX_BACKEND', fileValue: userConfig.backend, fallback: 'node', type: 'backend' })

  return {
    backend,
    app: resolvedApp,
    server: resolvedServer,
    channels: resolvedChannels,
    observability: resolvedObservability,
    logging: resolvedLogging,
    store: resolvedStore,
  }
}
