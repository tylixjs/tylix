import http from 'node:http'
import { randomUUID } from 'node:crypto'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { TylixResponse, enhanceResponse } from './enhanceResponse.js'
import { createMaintenanceGate } from './maintenance.js'
import { DEFAULT_CSP, NOT_READY_WARNING, cspHeaders, effectiveStrict } from './csp.js'
import { OVERLOADED_MESSAGE, RETRY_AFTER_SECONDS, createOverloadGuard } from './overload.js'
import { requestContext } from '../observability/context.js'
import { SPAN_KIND, startSpan, tracingEnabled, withSpan } from '../observability/tracing.js'
import { logger as defaultLogger } from '../observability/logger.js'
import { metrics as defaultMetrics } from '../observability/metrics.js'
import { isDraining } from '../observability/health.js'
import { readBody } from './parseBody.js'
import { multipartBoundary } from './multipart.js'
import { UPLOAD_MARK } from './upload.js'
import { parseQuery } from './parseQuery.js'
import { parseCookies } from './parseCookies.js'

// A request whose query and cookies are parsed when a handler first reads
// them, not on every request (assigning them works as before).
export class TylixRequest extends http.IncomingMessage {
  #query
  #cookies
  get query() {
    return (this.#query ??= parseQuery(String(this.url)))
  }
  set query(value) {
    this.#query = value
  }
  get cookies() {
    return (this.#cookies ??= parseCookies(this))
  }
  set cookies(value) {
    this.#cookies = value
  }
}
import { buildDebugPayload } from './debug/buildDebugPayload.js'
import { renderDebugPage } from './debug/renderDebugPage.js'
import { renderStatusPage } from './statusPage.js'
import { describeStatus, isHttpError } from './HttpError.js'
import { matchRouteRules } from '@tylix/router/rules'
import { createRateLimiter } from './rateLimit.js'
import { getStore } from '../store/index.js'

const OAUTH_FORM_CALLBACK = /^\/api\/auth\/oauth\/[^/?]+\/callback(?:\?|$)/
const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024 // 1 MB
const DEFAULT_PORT_ATTEMPTS = 10
// Above the 60 s idle timeout of common load balancers (AWS ALB, GCP):
// Node's own default, 5 s, makes them reuse connections it just closed.
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 65_000
// Request line and headers together; bigger gets a 431. The same limit on
// the Rust and Go servers, and Node's own default.
const DEFAULT_MAX_HEADER_BYTES = 16 * 1024
const DEFAULT_SHED_LOOP_DELAY_MS = 1000

// The headers every response gets, whatever the request.
const SECURITY_HEADERS = [
  ['X-Content-Type-Options', 'nosniff'],
  ['Referrer-Policy', 'strict-origin-when-cross-origin'],
  ['X-Frame-Options', 'DENY'],
  ['Permissions-Policy', 'camera=(), microphone=(), geolocation=()'],
  // allow-popups keeps OAuth and payment popups working.
  ['Cross-Origin-Opener-Policy', 'same-origin-allow-popups'],
]

// Cross-Origin-Resource-Policy (CROSS_ORIGIN_RESOURCE_POLICY): which sites
// may load the app's responses as images, scripts or media. Requests that
// CORS allows are not affected. 'off' sends no header.
export const RESOURCE_POLICIES = ['same-origin', 'same-site', 'cross-origin', 'off']

// Strict-Transport-Security, sent over HTTPS only. The preload list takes
// only sites that include their subdomains, so preload implies that.
export function hstsHeader({ includeSubDomains = false, preload = false } = {}) {
  return `max-age=31536000${includeSubDomains || preload ? '; includeSubDomains' : ''}${preload ? '; preload' : ''}`
}

// A setting from an environment variable: a whole number, 0 allowed.
function numberFrom(value, fallback) {
  const number = Number(value)
  return value === undefined || value === '' || !Number.isInteger(number) || number < 0 ? fallback : number
}

function parseList(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

function originOf(value) {
  try {
    return new URL(value).origin
  } catch {
    return null
  }
}

// Forwarding headers are only believed when the app is told it sits behind
// a proxy it controls, because any client can send X-Forwarded-For. The LAST
// hop is the one our own proxy appended, so a forged leading entry is ignored.
function clientIp(req, trustProxy) {
  if (trustProxy) {
    const hops = String(req.headers['x-forwarded-for'] || '')
      .split(',')
      .map((hop) => hop.trim())
      .filter(Boolean)
    if (hops.length > 0) return hops[hops.length - 1]
  }
  return req.socket.remoteAddress || 'unknown'
}

function requestHost(req, trustProxy) {
  const forwarded = trustProxy ? String(req.headers['x-forwarded-host'] || '') : ''
  const raw = forwarded ? forwarded.split(',').pop() : String(req.headers.host || '')
  return raw.trim().toLowerCase()
}

function isSecure(req, trustProxy) {
  if (req.socket.encrypted) return true
  if (!trustProxy) return false
  const proto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')
    .pop()
    .trim()
    .toLowerCase()
  return proto === 'https'
}

// A browser opening a page gets the HTML debug page. Everything else
// (fetch from useApi, curl, anything under /api/) gets JSON.
// Browsers send Sec-Fetch-Dest: document when you navigate (address bar,
// link click, reload). fetch()/useApi sends "empty", so API calls from
// the app keep getting JSON. Clients without the header (curl) fall
// back to the Accept check.
function pathOf(url) {
  const queryAt = String(url).indexOf('?')
  return queryAt === -1 ? String(url) : String(url).slice(0, queryAt)
}

function acceptsUpload(route) {
  return route.routeMiddleware.some((fn) => fn[UPLOAD_MARK])
}

// HTTP/1.1: a request has a body only when it says so with
// Content-Length or Transfer-Encoding.
function hasBody(req) {
  const length = req.headers['content-length']
  if (length !== undefined) return length !== '0'
  return req.headers['transfer-encoding'] !== undefined
}

// A client-sent X-Request-Id is kept (it ties the request to the
// caller's logs) when it looks like an id; otherwise a new one is made.
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/
const QUIET_PATHS = new Set(['/health', '/ready', '/metrics'])

function requestIdOf(req) {
  const given = req.headers['x-request-id']
  return typeof given === 'string' && REQUEST_ID.test(given) ? given : randomUUID()
}

// The request as a span, part of the caller's trace when it sent a
// `traceparent`. Ends with the response, also one the client left early.
function startRequestSpan(req, res, { requestId, path }) {
  const span = startSpan(req.method, {
    kind: SPAN_KIND.server,
    parent: req.headers.traceparent,
    attributes: { 'http.request.method': req.method, 'url.path': path, 'tylix.request_id': requestId },
  })
  res.on('close', () => {
    const route = req.route?.pattern
    if (route) {
      span.name = `${req.method} ${route}`
      span.attributes['http.route'] = route
    }
    span.attributes['http.response.status_code'] = res.statusCode
    if (res.statusCode >= 500) span.error = `HTTP ${res.statusCode}`
    span.end()
  })
  return span
}

// HTTP and process metrics, defined once per registry.
const httpMetricsByRegistry = new WeakMap()

function httpMetrics(registry) {
  let defined = httpMetricsByRegistry.get(registry)
  if (defined) return defined
  const loopDelay = monitorEventLoopDelay({ resolution: 20 })
  loopDelay.enable()
  defined = {
    requests: registry.counter('http_requests_total', 'HTTP requests by method, route and status'),
    duration: registry.histogram('http_request_duration_seconds', 'HTTP request duration by method and route'),
  }
  registry.gauge('process_resident_memory_bytes', 'Resident memory', () => process.memoryUsage.rss())
  registry.gauge('nodejs_heap_used_bytes', 'V8 heap in use', () => process.memoryUsage().heapUsed)
  registry.gauge('process_uptime_seconds', 'Seconds since the process started', () => Math.round(process.uptime()))
  registry.gauge('nodejs_eventloop_lag_p99_seconds', 'Event loop delay, 99th percentile', () => {
    const p99 = loopDelay.percentile(99) / 1e9
    loopDelay.reset()
    return p99
  })
  httpMetricsByRegistry.set(registry, defined)
  return defined
}

function wantsHtml(req) {
  if (req.method !== 'GET') return false
  // A page load. Also when a service worker (@tylix/pwa) passes it on with
  // fetch(event.request): Chrome then sends Sec-Fetch-Dest: empty, but the
  // mode stays "navigate".
  if (req.headers['sec-fetch-mode'] === 'navigate') return true
  const dest = req.headers['sec-fetch-dest']
  if (dest) return dest === 'document'
  const url = String(req.url).split('?')[0]
  return (
    !url.startsWith('/api/') &&
    String(req.headers.accept || '').includes('text/html')
  )
}

// The request's own path, for a "try again" link. Anything that isn't a
// plain same-site path ("//other.example" is a valid request line) goes
// to the home page instead.
function samePagePath(url) {
  const value = String(url ?? '/')
  return value.startsWith('/') && !value.startsWith('//') && !value.startsWith('/\\') ? value : '/'
}

// A rule's Cache-Control goes on the answer as it is sent, whatever the
// route or the server set before, when the status is 2xx or 304.
function applyRuleCache(res, value) {
  res.ruleCache = value
  const writeHead = res.writeHead
  res.writeHead = function (status, ...rest) {
    const code = typeof status === 'number' ? status : res.statusCode
    if ((code >= 200 && code < 300) || code === 304) {
      // Headers passed to writeHead win over setHeader: replace there too.
      const headers = rest.find((r) => r && typeof r === 'object')
      if (headers && !Array.isArray(headers)) for (const key of Object.keys(headers)) if (key.toLowerCase() === 'cache-control') delete headers[key]
      res.setHeader('Cache-Control', value)
    }
    return writeHead.call(this, status, ...rest)
  }
}

// Handles one request and never throws. A handler that answers at once
// costs no promise: each one is paid for on every request.
function run(server, req, res) {
  enhanceResponse(res)
  try {
    const pending = server.handle(req, res)
    if (typeof pending?.then === 'function') return pending.then(undefined, (err) => server.fail(req, res, err))
  } catch (err) {
    return server.fail(req, res, err)
  }
}

export class Server {
  constructor(
    router,
    {
      notFoundHandler = null,
      trustProxy,
      debug,
      maxBodyBytes,
      bodyTimeoutMs,
      keepAliveTimeoutMs,
      maxHeaderBytes,
      maxInFlight,
      shedLoopDelayMs,
      autoPort,
      maxPortAttempts,
      trustedOrigins,
      appUrl,
      cspMode,
      csp,
      cspStrict,
      cspScriptHashes,
      cspReady = true,
      cspTrustedTypes,
      hsts,
      resourcePolicy,
      logger,
      accessLog,
      slowRequestMs,
      metrics,
      compression,
      errorPage,
      maintenance,
      routeRules,
      resolveTarget,
    } = {},
  ) {
    this.router = router
    // (req) => null | { target, locale } | { redirect: { status, location } }:
    // a GET or HEAD request routed by another path than its own (i18n.prefix:
    // /fr/about is the page /about), or redirected. Handlers still see req.url.
    this.resolveTarget = typeof resolveTarget === 'function' ? resolveTarget : null
    // router.rules (contract/router/README.md, "Route rules"), normalized
    // by @tylix/router/rules: Cache-Control, rate limits and body limits
    // per route. Rate limits count per rule and client: in the shared store
    // when the app has one (database or redis), else in this process.
    this.routeRules = Array.isArray(routeRules) && routeRules.length ? routeRules : null
    this.ruleLimiters = new Map()
    // Maintenance mode ("tylix off"): the app folder whose
    // storage/framework/maintenance.json takes the site offline. null
    // turns the check off (a Server used outside a Tylix app).
    this.maintenance = maintenance ? createMaintenanceGate(maintenance) : null
    // Renders the app's own page for an error status (app/pages/errors/
    // <status>.tyx). Called as errorPage(req, status, info, res) and returns
    // the HTML, or null to use the built-in status page.
    this.errorPage = errorPage ?? null
    // Optional fallback called when no route matches, before the
    // default 404 JSON response -- e.g. tylix dev uses this to serve
    // static files from public/. Return true if it handled the
    // request (already wrote a response); false/undefined falls
    // through to the default 404.
    this.notFoundHandler = notFoundHandler
    // Believe X-Forwarded-For / X-Forwarded-Proto. Enable only behind a
    // proxy you control (nginx). Defaults to the TRUST_PROXY=true env var.
    this.trustProxy = trustProxy ?? process.env.TRUST_PROXY === 'true'
    this.production = process.env.NODE_ENV === 'production'
    // Show real error details (debug page, SQL, stack) instead of a
    // generic 500. Defaults to the APP_DEBUG=true env var.
    this.debug = debug ?? process.env.APP_DEBUG === 'true'
    // Largest request body accepted, in bytes. Bigger bodies get a 413.
    // Defaults to the MAX_BODY_BYTES env var, then 1 MB.
    this.maxBodyBytes =
      maxBodyBytes ??
      (Number(process.env.MAX_BODY_BYTES) || DEFAULT_MAX_BODY_BYTES)

    // How long a request's body may take to arrive (BODY_TIMEOUT_MS).
    this.bodyTimeoutMs = bodyTimeoutMs ?? (numberFrom(process.env.BODY_TIMEOUT_MS, 0) || 60_000)

    // Idle keep-alive connections close after this. Defaults to the
    // KEEP_ALIVE_TIMEOUT_MS env var, then 65 s.
    this.keepAliveTimeoutMs =
      keepAliveTimeoutMs ??
      (Number(process.env.KEEP_ALIVE_TIMEOUT_MS) || DEFAULT_KEEP_ALIVE_TIMEOUT_MS)

    // Request line and headers together, in bytes (MAX_HEADER_BYTES).
    this.maxHeaderBytes = maxHeaderBytes ?? (numberFrom(process.env.MAX_HEADER_BYTES, 0) || DEFAULT_MAX_HEADER_BYTES)

    // When the port is already taken, try the next one instead of
    // crashing. On by default outside production (a proxy or process
    // manager expects a fixed port there). Override with AUTO_PORT=true
    // or AUTO_PORT=false.
    this.autoPort =
      autoPort ??
      (process.env.AUTO_PORT !== undefined
        ? process.env.AUTO_PORT === 'true'
        : !this.production)
    // How many following ports to try (PORT_ATTEMPTS, default 10).
    this.maxPortAttempts =
      maxPortAttempts ??
      (Number(process.env.PORT_ATTEMPTS) || DEFAULT_PORT_ATTEMPTS)

    // Origins allowed to make browser write requests from elsewhere
    // (TRUSTED_ORIGINS=https://a.example,https://b.example). APP_URL counts too.
    this.trustedOrigins = new Set(
      [...(trustedOrigins ?? parseList(process.env.TRUSTED_ORIGINS)), appUrl ?? process.env.APP_URL]
        .filter(Boolean)
        .map(originOf)
        .filter(Boolean),
    )

    // CSP_MODE: off | report-only | enforce. Production defaults to
    // report-only: violations show in the browser console, nothing breaks.
    this.cspMode = String(
      cspMode ?? (process.env.CSP_MODE || (this.production ? 'report-only' : 'off')),
    ).toLowerCase()
    this.csp = csp ?? (process.env.CSP_POLICY || DEFAULT_CSP)
    // CSP_STRICT: enforce (default) | report | off. See csp.js. `cspReady`
    // is false for pages built by 3.1 or earlier: then enforce is reported only.
    const strict = String(cspStrict ?? (process.env.CSP_STRICT || 'enforce')).toLowerCase()
    this.cspSettings = {
      mode: this.cspMode,
      strict: effectiveStrict(strict, cspReady),
      policy: this.csp,
      custom: this.csp !== DEFAULT_CSP,
      trustedTypes: cspTrustedTypes ?? process.env.CSP_TRUSTED_TYPES === 'true',
    }
    // In development only Vite's dev server isn't ready: nothing to rebuild.
    const reportedOnly = strict === 'enforce' && !cspReady && this.cspMode === 'enforce' && !this.cspSettings.custom
    this.cspWarning = this.production && reportedOnly ? NOT_READY_WARNING : null
    // The inline scripts of the app's pages (the page bundle's
    // manifest.csp.scriptHashes): allowed by the strict policy.
    this.cspScriptHashes = Array.isArray(cspScriptHashes) ? cspScriptHashes : []
    this.cspDefaultHeaders = cspHeaders(this.cspSettings, this.cspScriptHashes)
    const crossOrigin = String(resourcePolicy ?? (process.env.CROSS_ORIGIN_RESOURCE_POLICY || 'same-origin')).toLowerCase()
    if (!RESOURCE_POLICIES.includes(crossOrigin)) {
      throw new Error(`CROSS_ORIGIN_RESOURCE_POLICY must be ${RESOURCE_POLICIES.join(', ')} (got "${crossOrigin}")`)
    }
    this.hsts = hstsHeader(
      hsts ?? {
        includeSubDomains: process.env.HSTS_INCLUDE_SUBDOMAINS === 'true',
        preload: process.env.HSTS_PRELOAD === 'true',
      },
    )
    this.defaultHeaders = [
      ...SECURITY_HEADERS,
      ...(crossOrigin === 'off' ? [] : [['Cross-Origin-Resource-Policy', crossOrigin]]),
      ...this.cspDefaultHeaders,
    ]

    this.logger = logger ?? defaultLogger
    if (this.cspWarning) this.logger.warn(this.cspWarning)
    // One line per request: true, false, or "api" (only /api/ requests,
    // the development default, so asset and page requests stay quiet).
    this.accessLog = accessLog ?? (this.production ? true : 'api')
    // Load shedding (overload.js): MAX_IN_FLIGHT (0, no limit, by default)
    // and SHED_LOOP_DELAY_MS (1000 in production by default, 0 turns it off).
    this.overload = createOverloadGuard({
      maxInFlight: maxInFlight ?? numberFrom(process.env.MAX_IN_FLIGHT, 0),
      loopDelayMs: shedLoopDelayMs ?? numberFrom(process.env.SHED_LOOP_DELAY_MS, this.production ? DEFAULT_SHED_LOOP_DELAY_MS : 0),
      logger: this.logger,
    })
    // Requests slower than this are logged as warnings (0 turns it off).
    this.slowRequestMs = slowRequestMs ?? 1000
    // A metrics registry (or true for the shared one) to record HTTP
    // metrics in; off by default.
    this.metrics = metrics === true ? defaultMetrics : metrics || null
    this.httpMetrics = this.metrics ? httpMetrics(this.metrics) : null
    this.metrics?.gauge('http_requests_in_flight', 'Requests being answered', () => this.inFlight)
    this.metrics?.gauge('http_requests_shed', 'Requests answered 503 because the server was overloaded', () => this.overload.shed)
    this.inFlight = 0
    // Compress JSON and HTML responses of at least this many bytes, and
    // streamed pages whatever their size (false: never).
    this.compressMinBytes = compression === false ? 0 : (compression?.minBytes ?? 1024)

    if (this.debug && this.production) {
      console.warn(
        '[tylix] APP_DEBUG is on while NODE_ENV=production. Error responses ' +
          'expose SQL, request data and stack traces. Set APP_DEBUG=false.',
      )
    }
  }

  createHandler() {
    const server = this
    // One listener for every response, not a closure each.
    function onFinish() {
      server.finishRequest(this.req, this, this.startedAt)
    }
    function onClose() {
      server.inFlight--
    }
    return (req, res) => {
      res.startedAt = performance.now()
      const requestId = requestIdOf(req)
      req.id = requestId
      res.setHeader('X-Request-Id', requestId)
      res.on('finish', onFinish)
      if (server.metrics) {
        server.inFlight++
        res.on('close', onClose)
      }
      res.compressMinBytes = this.compressMinBytes
      // Everything the request awaits runs inside its context, so logs
      // anywhere below carry its id.
      const context = { requestId, method: req.method, path: pathOf(req.url) }
      if (tracingEnabled() && !QUIET_PATHS.has(context.path)) {
        return withSpan(startRequestSpan(req, res, context), () => requestContext.run(context, run, this, req, res))
      }
      return requestContext.run(context, run, this, req, res)
    }
  }

  // Access log, slow-request warning and metrics, once the response is sent.
  finishRequest(req, res, startedAt) {
    const durationMs = performance.now() - startedAt
    const path = pathOf(req.url)
    // The route's pattern, not the URL: /posts/:id stays one series.
    const route = req.route?.pattern ?? (res.statusCode === 404 ? 'not_found' : 'other')
    if (this.httpMetrics) {
      this.httpMetrics.requests.inc({ method: req.method, route, status: res.statusCode })
      this.httpMetrics.duration.observe(durationMs / 1000, { method: req.method, route })
    }
    const fields = () => ({ method: req.method, path, status: res.statusCode, ms: Math.round(durationMs), requestId: req.id })
    if (this.slowRequestMs > 0 && durationMs > this.slowRequestMs) {
      this.logger.warn('Slow request', { ...fields(), route })
      return
    }
    // Health checks and metrics scrapes arrive every few seconds; logging
    // them would bury everything else.
    if (QUIET_PATHS.has(path)) return
    if (this.accessLog === true || (this.accessLog === 'api' && path.startsWith('/api/'))) {
      if (this.logger.isLevelEnabled('info')) {
        const logged = fields()
        this.logger.info(`${req.method} ${path} ${res.statusCode} ${logged.ms}ms`, this.production ? logged : undefined)
      }
    }
  }

  applySecurityHeaders(req, res) {
    for (const [name, value] of this.defaultHeaders) res.setHeader(name, value)
    if (req.secure) res.setHeader('Strict-Transport-Security', this.hsts)
    // A page rendered per request (development, or production without a
    // page bundle) allows its own inline scripts, before it is sent.
    if (this.cspDefaultHeaders.length > 0) {
      res.allowInlineScripts = (hashes) => {
        if (res.headersSent || !hashes?.length) return
        for (const [name, value] of cspHeaders(this.cspSettings, [...this.cspScriptHashes, ...hashes])) res.setHeader(name, value)
      }
    }

    // API responses carry private data: never let a browser or proxy cache them.
    // Route handlers can still override this.
    if (String(req.url).startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store')
    }
    // Shutting down: the client's next request opens a connection to a
    // server that stays up.
    if (isDraining()) res.setHeader('Connection', 'close')
  }

  // 503 before routing (see overload.js). Health checks and metrics still
  // answer, or the load balancer would drop the server for being busy.
  sheds(req, res) {
    if (QUIET_PATHS.has(pathOf(req.url))) return false
    if (!this.overload.overloaded) {
      this.overload.track(res)
      return false
    }
    this.overload.refused()
    res.setHeader('Retry-After', String(RETRY_AFTER_SECONDS))
    res.setHeader('Cache-Control', 'no-store')
    if (wantsHtml(req)) {
      // The built-in page: the app's own would be rendered, which is work.
      const { title, message } = describeStatus(503)
      res.statusCode = 503
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(renderStatusPage({ code: '503', title, message }))
    } else {
      res.status(503).json({ error: OVERLOADED_MESSAGE })
    }
    return true
  }

  // Browsers always label cross-origin requests (Sec-Fetch-Site / Origin), so
  // a browser write from another site is refused. Requests with neither header
  // (curl, webhooks, server-to-server) are not browser CSRF and pass through.
  isCrossSiteWrite(req) {
    if (!UNSAFE_METHODS.has(req.method)) return false

    const site = req.headers['sec-fetch-site']
    const origin = req.headers.origin
    if (!site && !origin) return false
    if (site === 'same-origin' || site === 'none') return false
    // "Sign in with Apple" posts its answer. That route only sends the
    // browser on to the GET callback, which checks the state cookie.
    if (req.method === 'POST' && OAUTH_FORM_CALLBACK.test(req.url)) return false

    if (!origin) return true

    const parsed = originOf(origin)
    if (!parsed) return true
    if (this.trustedOrigins.has(parsed)) return false
    return new URL(parsed).host !== requestHost(req, this.trustProxy)
  }

  // Answers a request. Returns a promise only when something has to be
  // waited for: checks that need the file system or the store
  // (handleAfterChecks), a body, or the route's own handler.
  handle(req, res) {
    req.ip = clientIp(req, this.trustProxy)
    req.secure = isSecure(req, this.trustProxy)

    this.applySecurityHeaders(req, res)

    if (this.overload.active && this.sheds(req, res)) return undefined

    if (this.isCrossSiteWrite(req)) {
      res.status(403).json({ error: 'Cross-site request blocked.' })
      return undefined
    }

    if ((this.maintenance && !this.maintenance.online()) || this.routeRules || this.resolveTarget) {
      return this.handleAfterChecks(req, res)
    }
    return this.dispatch(req, res, req.url)
  }

  // Maintenance mode, router.rules and locale prefixes, then the route.
  async handleAfterChecks(req, res) {
    if (this.maintenance && (await this.maintenance.intercept(req, res, { wantsHtml: wantsHtml(req) }))) return

    const rules = this.routeRules ? matchRouteRules(this.routeRules, req.method, String(req.url)) : null
    if (rules) {
      if (rules.rateLimit && !(await this.allowedByRule(req, res, rules.rateLimit))) return
      if (rules.cache !== undefined && (req.method === 'GET' || req.method === 'HEAD')) applyRuleCache(res, rules.cache)
      // How long a rendered page is kept (pageCache.js in @tylix/cli).
      if (rules.serverCache) req.pageCache = rules.serverCache
    }

    let target = req.url
    if (this.resolveTarget && (req.method === 'GET' || req.method === 'HEAD')) {
      const resolved = await this.resolveTarget(req)
      if (resolved?.redirect) {
        res.statusCode = resolved.redirect.status
        res.setHeader('Location', resolved.redirect.location)
        res.end()
        return
      }
      if (resolved?.target) {
        target = resolved.target
        req.locale = resolved.locale ?? null
      }
    }
    await this.dispatch(req, res, target, rules?.bodyLimit)
  }

  // Runs the route `target` matches.
  dispatch(req, res, target, bodyLimit) {
    let match = this.router.match(req.method, target)
    // HEAD is GET without a body; Node drops the body for us.
    if (!match && req.method === 'HEAD') {
      match = this.router.match('GET', target)
    }
    if (!match) return this.notFound(req, res)

    req.params = match.params
    req.route = match.route
    // A TylixRequest parses them when first read.
    if (!(req instanceof TylixRequest)) {
      req.query = parseQuery(req.url)
      req.cookies = parseCookies(req)
    }

    // Nothing to read on a request without a body (most GETs): skip
    // waiting for the stream to end.
    if (!hasBody(req)) {
      req.rawBody = ''
      req.body = {}
      return match.handler(req, res)
    }
    // upload() reads it, once the route's guards let the request through.
    // One that is never read ends with the connection.
    if (acceptsUpload(match.route) && multipartBoundary(req.headers['content-type']) !== null) {
      req.rawBody = ''
      req.body = {}
      req[UPLOAD_MARK] = { maxFieldBytes: this.maxBodyBytes, bodyLimit, timeoutMs: this.bodyTimeoutMs, keepAlive: res.shouldKeepAlive }
      // Not a header: a removed Connection header is never sent again.
      res.shouldKeepAlive = false
      return match.handler(req, res)
    }
    return this.dispatchWithBody(req, res, match, bodyLimit ?? this.maxBodyBytes)
  }

  async dispatchWithBody(req, res, match, maxBytes) {
    try {
      const { raw, body } = await readBody(req, { maxBytes, timeoutMs: this.bodyTimeoutMs })
      // The exact text the client sent. Webhook signatures are computed
      // over these bytes, so they must not be re-serialised from req.body.
      req.rawBody = raw
      req.body = body
    } catch (err) {
      const status = err.status ?? 400
      // After an oversized or slow body, don't reuse the connection: the rest of
      // the body may still be on the wire.
      if (status === 413 || status === 408) res.setHeader('Connection', 'close')
      res.status(status).json({ error: err.message })
      return
    }
    await match.handler(req, res)
  }

  async notFound(req, res) {
    if (this.notFoundHandler) {
      const handled = await this.notFoundHandler(req, res)
      if (handled) return
    }
    if (wantsHtml(req)) {
      await this.sendStatusPage(req, res, 404, {
        tone: 'notfound',
        code: '404',
        title: 'Page not found',
        message: "The page you're looking for doesn't exist or has been moved.",
      })
      return
    }
    res.status(404).json({ error: 'Not found' })
  }

  // A rule's rate limit: false (after answering 429) when this client has
  // used up the rule's requests for now. With a shared store (database or
  // redis) every worker and server counts together, in fixed windows,
  // under the same keys as the Rust and Go servers; with the memory store,
  // in this process (a sliding window). A store that can't be reached lets
  // the request through.
  async allowedByRule(req, res, { max, windowMs, index }) {
    const store = getStore()
    const shared = Boolean(store.driver) && store.driver !== 'memory'
    const id = `${index}:${shared ? 'shared' : 'memory'}`
    let limit = this.ruleLimiters.get(id)
    if (!limit) {
      limit = shared ? createRateLimiter({ max, windowMs, store, name: `rule:${index}` }) : createRateLimiter({ max, windowMs })
      this.ruleLimiters.set(id, limit)
    }
    let result
    try {
      result = await limit(req.ip ?? '')
    } catch (err) {
      this.logger.warn('A route rule\'s rate limit could not be checked; the request goes through', { error: err.message })
      return true
    }
    const { allowed, retryAfterSeconds } = result
    if (allowed) return true
    res.setHeader('Retry-After', String(retryAfterSeconds))
    res.setHeader('Cache-Control', 'no-store')
    res.status(429).json({ error: 'Too many requests' })
    return false
  }

  logFailure(req, err) {
    // Log the path only: query strings can carry tokens.
    const fields = { method: req.method, path: pathOf(req.url), requestId: req.id }

    if (err?.name === 'DatabaseError') {
      this.logger.error(`${err.title || 'Database error'} (${err.driver}/${err.kind})`, {
        ...fields,
        detail: err.message,
        ...(err.sql ? { sql: err.sql } : {}),
        ...(err.hint ? { fix: err.hint } : {}),
      })
    }

    this.logger.error(`${fields.method} ${fields.path} failed`, { ...fields, error: err })
  }

  sendDebug(req, res, err) {
    const payload = buildDebugPayload(err, req, { status: 500 })

    if (wantsHtml(req)) {
      res.statusCode = 500
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.end(renderDebugPage(payload))
      return
    }

    // `error` stays a plain string so useApi and existing frontend code
    // keep working. The full detail travels in `debug`.
    res.setHeader('Cache-Control', 'no-store')
    res.status(500).json({
      error: payload.title || payload.message,
      debug: payload,
    })
  }

  async fail(req, res, err) {
    // A malformed %-escape in the URL is the client's fault, not a crash.
    const badRequest = err instanceof URIError
    // abort(403) and friends: a chosen status, not a crash. Only 5xx ones
    // are logged.
    const httpError = isHttpError(err) ? err : null

    if (!badRequest && (!httpError || httpError.status >= 500)) this.logFailure(req, err)

    // A big body still being compressed (enhanceResponse.js) is sent.
    if (res.headersSent || res.compressing) {
      if (!res.writableEnded && !res.compressing) res.end()
      return
    }

    // Rendered even with APP_DEBUG on, like any deliberate response: the
    // debug page is for crashes, and abort(503) during maintenance must
    // look the same on every machine.
    if (httpError) {
      const { status } = httpError
      for (const [name, value] of Object.entries(httpError.headers ?? {})) res.setHeader(name, value)
      const shown = httpError.expose && httpError.hasCustomMessage ? httpError.message : undefined
      if (wantsHtml(req)) {
        const { title, message } = describeStatus(status, shown)
        await this.sendStatusPage(req, res, status, {
          tone: status === 404 ? 'notfound' : 'error',
          code: String(status),
          title,
          message,
          requestId: status >= 500 ? req.id : null,
          actions: [{ label: 'Go home', href: '/' }],
        })
        return
      }
      res.status(status).json({ error: shown ?? describeStatus(status).title })
      return
    }

    if (badRequest) {
      if (wantsHtml(req)) {
        await this.sendStatusPage(req, res, 400, {
          code: '400',
          title: 'Bad request',
          message: "The address of this page isn't valid. Check the link and try again.",
        })
        return
      }
      res.status(400).json({ error: 'Bad request' })
      return
    }

    if (this.debug) {
      try {
        this.sendDebug(req, res, err)
        return
      } catch (debugErr) {
        // The debug tooling must never be the reason a request hangs.
        console.error('[tylix] debug page failed:', debugErr)
      }
    }

    // A browser navigation gets a page, not JSON. The details stay in the
    // log; the page shows the request id to match it up.
    if (wantsHtml(req)) {
      await this.sendStatusPage(req, res, 500, {
        code: '500',
        title: 'Something went wrong',
        message: 'The server hit an unexpected error. Please try again in a moment.',
        requestId: req.id,
        actions: [
          { label: 'Try again', href: samePagePath(req.url) },
          { label: 'Go home', href: '/' },
        ],
      })
      return
    }

    res.status(500).json({
      error: this.production ? 'Internal server error' : err.message,
    })
  }

  // The app's errors/<status>.tyx page when it has one, else the built-in
  // page. A broken error page must never hide the original error, so any
  // failure here falls back to the built-in one.
  async sendStatusPage(req, res, status, page) {
    let html = null
    if (this.errorPage) {
      try {
        html = await this.errorPage(req, status, {
          status,
          code: page.code ?? String(status),
          title: page.title,
          message: page.message,
          requestId: page.requestId ?? null,
          path: pathOf(req.url),
        }, res)
      } catch (err) {
        this.logger.error('Error page failed to render', { status, requestId: req.id, error: err })
      }
    }
    if (res.headersSent || res.compressing) return
    res.statusCode = status
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    res.end(html ?? renderStatusPage(page))
  }

  // Starts listening on `port`. If that port is taken and autoPort is on,
  // tries port + 1, port + 2, ... up to maxPortAttempts times.
  //
  // `callback` receives the port actually bound, which may differ from
  // the one requested, so print THAT in your "running at" message.
  // Port 0 (let the OS pick) never retries.
  listen(port, callback) {
    const server = http.createServer(
      { IncomingMessage: TylixRequest, ServerResponse: TylixResponse, maxHeaderSize: this.maxHeaderBytes },
      this.createHandler(),
    )
    this.overload.start()
    server.once('close', () => this.overload.stop())
    server.keepAliveTimeout = this.keepAliveTimeoutMs
    // Headers of a request on a reused connection must be allowed to
    // arrive after the keep-alive wait, or Node resets the connection.
    server.headersTimeout = this.keepAliveTimeoutMs + 1000
    if (server.requestTimeout && server.requestTimeout <= server.headersTimeout) server.requestTimeout = server.headersTimeout + 1000
    const requested = Number(port)
    let attempt = 0

    const tryPort = (candidate) => {
      const onError = (err) => {
        const canRetry =
          err.code === 'EADDRINUSE' &&
          this.autoPort &&
          requested !== 0 &&
          attempt < this.maxPortAttempts

        if (canRetry) {
          attempt++
          console.warn(
            `[tylix] Port ${candidate} is already in use, trying ${candidate + 1}...`,
          )
          tryPort(candidate + 1)
          return
        }

        if (err.code === 'EADDRINUSE') {
          console.error(
            `[tylix] Port ${candidate} is already in use.` +
              (this.autoPort
                ? ` Tried ${attempt + 1} port(s) starting at ${requested}.`
                : ' Set AUTO_PORT=true to use the next free port, or change PORT.'),
          )
        }
        // Same behaviour as before: with no 'error' listener this throws.
        server.emit('error', err)
      }

      server.once('error', onError)
      server.listen(candidate, () => {
        server.removeListener('error', onError)
        const bound = server.address()
        const actual = typeof bound === 'object' && bound ? bound.port : candidate
        if (actual !== requested && requested !== 0) {
          console.warn(
            `[tylix] Listening on port ${actual} instead of ${requested}.`,
          )
        }
        if (callback) callback(actual)
      })
    }

    tryPort(requested)
    return server
  }
}