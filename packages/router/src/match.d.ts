/** A route: its path ("/posts/:id"), an optional id, and anything else the caller keeps on it. */
export interface RouteDefinition {
  path: string
  id?: string
  [key: string]: unknown
}

export type MatchResult<R extends RouteDefinition = RouteDefinition> =
  | { route: R; params: Record<string, string>; error?: undefined }
  /** A matched route whose param has a bad percent escape: servers answer 400. */
  | { route: R; params: null; error: 'bad-escape' }

export interface Matcher<R extends RouteDefinition = RouteDefinition> {
  readonly routes: R[]
  readonly size: number
  /** The earliest route that fits the path (no query), or null. Never throws. */
  match(pathname: string): MatchResult<R> | null
  /** A route ID or a "/pattern", with its params and an optional search. Throws on an unknown ID or a missing param. */
  href(target: string, params?: Record<string, unknown>, search?: string | Record<string, unknown>): string
}

/** Throws a RouterError when the table is wrong (see validateRoutes); unreachable routes are allowed. */
export function createMatcher<R extends RouteDefinition>(routes: R[]): Matcher<R>

export interface RouteProblem {
  index: number
  code: 'path-type' | 'path-absolute' | 'empty-param' | 'duplicate-param' | 'duplicate-id' | 'unreachable'
  severity: 'error' | 'warning'
  message: string
  /** duplicate-id and unreachable: the index of the earlier route. */
  other?: number
}
export function validateRoutes(routes: RouteDefinition[]): RouteProblem[]

export class RouterError extends Error {
  problems: RouteProblem[]
}

/** The low-level tree core's server router matches through: the lowest `order` that fits wins. */
export class RouteTree<V = unknown> {
  readonly size: number
  add(pattern: string, value: V, order?: number): this
  /** The winner and its params' raw (still encoded) segments, or null. */
  find(pathname: string): { value: V; values: string[] } | null
}

export function paramNames(pattern: string): string[]
/** Decoded params, or null when one has a bad percent escape. */
export function decodeParams(names: string[], values: string[]): Record<string, string> | null
/** "/posts/:id" + { id: 7 } -> "/posts/7". Throws on a missing or empty param. */
/** One path segment (`search` false) or a query string with its `?` (true), escaped for a Location built from the request. */
export function encodeLocation(text: string, search: boolean): string

export function buildPath(pattern: string, params?: Record<string, unknown>, search?: string | Record<string, unknown>): string

export interface ParsedLocation {
  pathname: string
  /** With its "?", or "". */
  search: string
  /** With its "#", or "". */
  hash: string
  query: Record<string, string | string[]>
}
export function parseLocation(target: string): ParsedLocation
export function parseQuery(search: string): Record<string, string | string[]>
export function stringifyQuery(query: Record<string, unknown>): string

/** "posts/[id]/Edit.tyx" -> "/posts/:id/edit" */
export function pageRoute(file: string): string
/** "posts/[id]/Edit.tyx" -> "posts.$id.edit" */
export function pageRouteId(file: string): string
/** Folder pages in discovery order -> match order: fewer params first, then discovery order. */
export function rankPages<R extends { path: string }>(pages: R[]): R[]

/** A redirect: `from` a pattern, `to` a same-origin path pattern using `from`'s params. */
export interface Redirect {
  from: string
  to: string
  /** 301, 302, 303, 307 or 308; 302 when left out. */
  status?: number
}
export const REDIRECT_STATUSES: number[]
export const DEFAULT_REDIRECT_STATUS: 302
export interface RedirectProblem {
  index: number
  code: 'path-type' | 'path-absolute' | 'empty-param' | 'duplicate-param' | 'unreachable' | 'to-path' | 'to-param' | 'status' | 'loop' | 'chain'
  severity: 'error' | 'warning'
  message: string
  other?: number
}
export function validateRedirects(redirects: Redirect[]): RedirectProblem[]
export interface Redirects {
  readonly redirects: Redirect[]
  /** The earliest redirect whose `from` fits, with the Location to send (the request's query string kept), or null. */
  match(pathname: string, search?: string): { redirect: Redirect; status: number; location: string } | null
}
/** Throws a RouterError when validateRedirects finds errors. */
export function createRedirects(redirects: Redirect[]): Redirects
