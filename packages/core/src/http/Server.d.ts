import type { Router } from '../router/Router.js'
import type { Server as HttpServer } from 'node:http'

export type NotFoundHandler = (
  req: any,
  res: any,
) => boolean | void | Promise<boolean | void>

export interface ErrorPageInfo {
  status: number
  code: string
  title: string
  message: string
  requestId: string | null
  path: string
}

export interface ServerOptions {
  /**
   * Called when no route matches, before the default 404 JSON response.
   * `tylix dev` uses it to serve static files from public/. Return true
   * if it handled the request; false/undefined falls through to the 404.
   */
  notFoundHandler?: NotFoundHandler | null

  /**
   * Believe X-Forwarded-For, X-Forwarded-Host and X-Forwarded-Proto.
   * Enable only behind a proxy you control (nginx).
   * Defaults to the TRUST_PROXY=true env var.
   */
  trustProxy?: boolean

  /** Where request, error and slow-request logs go. Default: the app's logger. */
  logger?: import('../observability/index.js').Logger
  /** One log line per request: true, false or "api" (only /api/). Default: true in production, "api" otherwise. */
  accessLog?: boolean | 'api'
  /** Requests slower than this are logged as warnings; 0 turns it off. Default 1000. */
  slowRequestMs?: number
  /** Record HTTP and process metrics: true for the app's registry, or a registry. Default off. */
  metrics?: boolean | import('../observability/index.js').MetricsRegistry
  /** Compress JSON and HTML responses of at least minBytes (default 1024), and streamed pages, with Brotli or gzip; false turns it off. */
  compression?: false | { minBytes?: number }
  /**
   * Renders the app's own page for an error status (tylix dev/start pass
   * one that uses app/pages/errors/<status>.tyx). Return the HTML, or
   * null for the built-in status page.
   */
  errorPage?: (req: unknown, status: number, info: ErrorPageInfo) => Promise<string | null> | string | null
  /**
   * The app folder whose storage/framework/maintenance.json takes the site
   * offline ("tylix off" / "tylix on"). tylix dev and tylix start pass the
   * app's folder; leave it out to never check.
   */
  maintenance?: string | null

  /** Other origins allowed to send browser writes. Defaults to TRUSTED_ORIGINS. */
  trustedOrigins?: string[]
  /** The app's public URL, always a trusted origin. Defaults to APP_URL. */
  appUrl?: string
  /** off | report-only | enforce. Defaults to CSP_MODE. */
  cspMode?: 'off' | 'report-only' | 'enforce'
  /** The Content-Security-Policy. Defaults to CSP_POLICY, then a built-in policy. */
  csp?: string
  /** How the policy without inline scripts is sent. Defaults to CSP_STRICT, then enforce. */
  cspStrict?: 'enforce' | 'report' | 'off'
  /** Trusted Types in the strict policy. Defaults to CSP_TRUSTED_TYPES. */
  cspTrustedTypes?: boolean
  /** Strict-Transport-Security. Defaults to HSTS_INCLUDE_SUBDOMAINS and HSTS_PRELOAD. */
  hsts?: { includeSubDomains?: boolean; preload?: boolean }
  /** Cross-Origin-Resource-Policy. Defaults to CROSS_ORIGIN_RESOURCE_POLICY, then same-origin. */
  resourcePolicy?: 'same-origin' | 'same-site' | 'cross-origin' | 'off'

  /**
   * Show real error details (debug page, SQL, stack) instead of a generic
   * 500. Defaults to the APP_DEBUG=true env var.
   */
  debug?: boolean

  /**
   * Largest request body accepted, in bytes. Bigger bodies get a 413.
   * Defaults to the MAX_BODY_BYTES env var, then 1 MB.
   */
  maxBodyBytes?: number

  /**
   * `router.rules`, as `normalizeRouteRules` from `@tylix/router/rules`
   * gives them: Cache-Control, rate limits and body limits per route.
   */
  routeRules?: import('@tylix/router/rules').RouteRule[]

  /**
   * A GET or HEAD request routed by another path than its own (i18n.prefix:
   * `/fr/about` is the page `/about`, `req.locale` "fr"), or redirected.
   */
  resolveTarget?: (req: any) =>
    | null
    | undefined
    | { target: string; locale?: string | null }
    | { redirect: { status: number; location: string } }
    | Promise<null | undefined | { target: string; locale?: string | null } | { redirect: { status: number; location: string } }>

  /**
   * How long an idle keep-alive connection stays open, in ms (headers
   * must arrive within this plus a second). Keep it above the idle
   * timeout of any load balancer in front. Default KEEP_ALIVE_TIMEOUT_MS,
   * then 65000.
   */
  keepAliveTimeoutMs?: number

  /** How long a request's body may take to arrive, in ms; slower ones get a 408. Default BODY_TIMEOUT_MS, then 60000. */
  bodyTimeoutMs?: number

  /** Request line and headers together, in bytes; bigger gets a 431. Default MAX_HEADER_BYTES, then 16384. */
  maxHeaderBytes?: number

  /**
   * Load shedding: with this many requests being answered in this process,
   * the next ones get a 503 with Retry-After (/health, /ready and /metrics
   * don't count). Default MAX_IN_FLIGHT, then 0: no limit.
   */
  maxInFlight?: number

  /**
   * Requests get the same 503 while the event loop stays more than this
   * many ms late. Default SHED_LOOP_DELAY_MS, then 1000 in production and
   * 0 (not watched) otherwise.
   */
  shedLoopDelayMs?: number

  /**
   * When the port is already in use, try the next one instead of failing.
   * Defaults to the AUTO_PORT env var, otherwise on outside production
   * and off in production.
   */
  autoPort?: boolean

  /**
   * How many following ports to try. Defaults to the PORT_ATTEMPTS env
   * var, then 10.
   */
  maxPortAttempts?: number
}

export declare class Server {
  router: Router
  notFoundHandler: NotFoundHandler | null
  trustProxy: boolean
  production: boolean
  debug: boolean
  maxBodyBytes: number
  keepAliveTimeoutMs: number
  maxHeaderBytes: number
  /** When the port is in use, try the next one instead of failing. */
  autoPort: boolean
  /** How many following ports to try. */
  maxPortAttempts: number
  /** Origins allowed to make cross-site browser writes (TRUSTED_ORIGINS + APP_URL). */
  trustedOrigins: Set<string>
  /** CSP_MODE: 'off' | 'report-only' | 'enforce' (lowercased, not validated). */
  cspMode: string
  csp: string

  constructor(router: Router, options?: ServerOptions)

  createHandler(): (req: any, res: any) => Promise<void>

  /** `callback` receives the port actually bound. */
  listen(port: number, callback?: (port: number) => void): HttpServer

  applySecurityHeaders(req: any, res: any): void
  isCrossSiteWrite(req: any): boolean
  handle(req: any, res: any): Promise<void>
  logFailure(req: any, err: any): void
  sendDebug(req: any, res: any, err: any): void
  fail(req: any, res: any, err: any): void
}