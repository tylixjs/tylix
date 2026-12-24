// Route rules: Cache-Control, rate limits and body limits per route
// (contract/router/README.md, "Route rules").

export interface RouteRuleInput {
  /** "/x", "/x/:id", "/x/*" (one segment below) or "/x/**" (and everything below); or a list. */
  path: string | string[]
  /** Methods the rule covers (all when absent). GET covers HEAD. */
  methods?: string | string[]
  /**
   * Cache-Control for GET and HEAD answers with status 2xx or 304, or
   * { server, stale, control } to keep server-rendered pages in the app's
   * store: for `server`, then `stale` longer while the next one renders.
   */
  cache?: string | { server: string | number; stale?: string | number; control?: string }
  /** "20/m", "5/10s", or { max, window }. Per rule and client address. */
  rateLimit?: string | { max: number; window: string | number }
  /** The largest request body: "20mb", "512kb", or bytes (at most 1gb). */
  bodyLimit?: string | number
}

export interface RateLimit {
  max: number
  windowMs: number
}

export interface ServerCache {
  ttlMs: number
  staleMs: number
}

export interface RouteRule {
  path: string
  methods: string[] | null
  cache?: string
  serverCache?: ServerCache
  rateLimit?: RateLimit
  bodyLimit?: number
  /** The rule's place in the config: requests count per index and client. */
  index: number
}

export interface RuleProblem {
  index: number
  code: string
  message: string
}

export interface AppliedRules {
  cache?: string
  serverCache?: ServerCache
  rateLimit?: RateLimit & { index: number }
  bodyLimit?: number
}

export declare const RULE_KEYS: string[]
export declare const MAX_BODY_LIMIT: number
export declare const ROUTE_RULES_VERSION: 1
export declare function parseSize(value: unknown): number | null
export declare function parseWindow(value: unknown): number | null
export declare function parseRate(value: unknown): RateLimit | null
export declare function normalizeRouteRules(input: unknown): { rules: RouteRule[]; problems: RuleProblem[] }
export declare function rulePathMatches(pattern: string, rawPath: string): boolean
export declare function matchRouteRules(rules: RouteRule[] | null | undefined, method: string, target: string): AppliedRules
export declare function isSharedCache(value: unknown): boolean
export declare function checkRuleCoverage(
  rules: RouteRule[],
  routes: { pages?: { path: string; guarded: boolean }[]; api?: { method: string; path: string; auth: boolean }[] },
): RuleProblem[]
export declare function routeRulesFile(rules: RouteRule[]): {
  version: 1
  rules: { path: string; methods?: string[]; cache?: string; serverCache?: ServerCache; rateLimit?: RateLimit; bodyLimit?: number; index: number }[]
}

/** A path without the slashes it ends with ('/' stays). */
export declare function trimSlashes(path: string): string
