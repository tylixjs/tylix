// @tylix/router/client: the router for hosted frontends. Adapters
// (@tylix/router/react, /vue, /svelte, /angular) wrap it.

import type { NavigationResult, NavigationStatus, NavigationInfo } from './native.js'
export type { NavigationResult, NavigationStatus, NavigationInfo } from './native.js'
export { NAVIGATION_STATUSES } from './native.js'
export { buildPath, parseQuery, stringifyQuery } from './match.js'
export { normalizeSearchRules, parseSearch, serializeSearch } from './search.js'
export type { SearchRule, SearchRules, InferSearch, NormalizedSearchRule } from './search.js'
import type { SearchRules, NormalizedSearchRule } from './search.js'

/**
 * The app's pages, for typed route IDs, params and search. `tylix
 * routes:types` writes app/views/router.generated.ts, which fills it in:
 *   declare module '@tylix/router/client' { interface Register { pages: Pages } }
 * Without it, route IDs are plain strings.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface Register {}
export interface PageTypes {
  path: string
  params: Record<string, string>
  search: Record<string, unknown>
}
type Registered = Register extends { pages: unknown } ? true : false
export type RegisteredPages = Register extends { pages: infer P extends Record<string, PageTypes> } ? P : Record<string, PageTypes>
/** A route ID: 'posts.$id'. */
export type PageId = keyof RegisteredPages & string
/** A page's params, as the URL gives them (strings). */
export type PageParams<Id extends PageId = PageId> = RegisteredPages[Id]['params']
/** A page's typed search values (its `search` rules). */
export type PageSearch<Id extends PageId = PageId> = RegisteredPages[Id]['search']
/** Params to build a URL with: strings or numbers. */
export type ParamsInput<Id extends PageId = PageId> = { [K in keyof PageParams<Id>]: string | number }
type NeedsNoParams<Id extends PageId> = {} extends PageParams<Id> ? true : false
type ParamsField<Id extends PageId> = NeedsNoParams<Id> extends true ? { params?: ParamsInput<Id> } : { params: ParamsInput<Id> }
type TargetOptions = { hash?: string; replace?: boolean; transition?: boolean }
/** A path: '/posts/7', '?page=2', '#top' or a full URL. */
export type PathTarget = `/${string}` | `?${string}` | `#${string}` | `${string}://${string}`
/** A page by route ID, with its params and search. */
export type RouteTarget = { [Id in PageId]: { to: Id; search?: Partial<PageSearch<Id>> | string } & ParamsField<Id> & TargetOptions }[PageId]
/**
 * A link's to/params/search props: a route ID with what it needs, a path,
 * or a target object. T is the string given as `to`: a literal must be a
 * route ID or a path; a string only known at run time passes.
 */
export type LinkTo<T extends string = string> =
  | { [Id in PageId]: { to: Id; search?: Partial<PageSearch<Id>> | string; hash?: string } & ParamsField<Id> }[PageId]
  | { to: T & StringTarget<T, PathTarget>; params?: undefined; search?: Record<string, unknown> | string; hash?: string }
  | { to: TargetObject; params?: undefined; search?: undefined; hash?: undefined }
/** Route IDs that need no params can be given alone. */
export type PageIdWithoutParams = { [Id in PageId]: NeedsNoParams<Id> extends true ? Id : never }[PageId]

/** A page in the table: route ID, path pattern and file (relative to pages/). */
export interface PageEntry {
  id: string
  path: string
  file: string
  /** Home's second entry, at "/". */
  alias?: boolean
}

/** What pages() returns and createRouter() takes. */
export interface PageSource {
  pages: PageEntry[]
  layouts: string[]
  notFound: string[]
  errors: Record<string, string>
  load(file: string): Promise<PageModule>
}

/** A page module: the component, plus optional meta, needs and search rules. */
export interface PageModule<C = unknown> {
  default?: C
  meta?: PageMeta
  search?: SearchRules
  needs?: (context: { params: Record<string, string>; search: Record<string, any> }) => NeedsValue
}

/** Plain data next to a page. The CLI reads `auth` and `permissions` to protect the path on the server. */
export interface PageMeta {
  title?: string
  auth?: boolean
  guest?: boolean
  permissions?: string[]
  viewTransition?: boolean
  /** In a _layout: render inside the layout above instead of replacing it. */
  nested?: boolean
  [key: string]: unknown
}

export type NeedsValue = string | string[] | Record<string, string> | null | undefined

/** The useApi result shape. */
export interface ApiResult<T = any> {
  ok: boolean
  status: number
  data: T | null
  error: string | null
  errors: Record<string, string[]> | null
}

export interface RouteLocation {
  pathname: string
  /** With its "?", or "". */
  search: string
  /** With its "#", or "". */
  hash: string
  /** pathname + search + hash */
  href: string
}

export interface RouteMatch {
  /** A layout around the page, the page, or the not-found page. */
  kind: 'layout' | 'page' | 'not-found'
  id: string | null
  path: string | null
  file: string
  params: Record<string, string>
  meta: PageMeta
}

export interface NavigationState {
  status: 'idle' | 'loading'
  to: string | null
  from: string | null
}

export interface RouterState<C = unknown> {
  location: RouteLocation
  route: { id: string | null; path: string; file: string; search: Record<string, NormalizedSearchRule> | null } | null
  params: Record<string, string>
  /** Typed by the page's `search` rules; keys without a rule stay strings. */
  search: SearchValues
  /** Search values that broke their rule (the default was used): key -> message. */
  searchErrors: Record<string, string>
  meta: PageMeta
  /** The layouts (outermost first), then the page. */
  matches: RouteMatch[]
  page: C | null
  /** The layouts around the page, outermost first: the nearest _layout, and those above it while each has `meta.nested`. */
  layouts: C[]
  /** The outermost layout (layouts[0]). */
  layout: C | null
  /** The page's `needs` results, in the shape needs() returned. */
  data: any
  notFound: boolean
  navigation: NavigationState
  /** A navigation a blocker holds: proceed() or reset(). */
  blocked: (NavigationInfo & { retry(): Promise<NavigationResult> }) | null
}

/** A path, a route ID, or both with params, search and hash. */
export type NavigateTarget = Registered extends true
  ? PathTarget | PageIdWithoutParams | RouteTarget | ({ to: PathTarget; search?: Record<string, unknown> | string } & TargetOptions)
  : string | { to: string; params?: Record<string, string | number>; search?: Record<string, unknown> | string; hash?: string; replace?: boolean; transition?: boolean }

/**
 * A string target, checked when it is a literal: once pages are
 * registered, a literal must be one of `Allowed` (a typo'd route ID or a
 * page without its params is an error), while a string only known at run
 * time (a `next` from the query, a template string) passes.
 */
export type StringTarget<T extends string, Allowed = PathTarget | PageIdWithoutParams> = Registered extends true ? (string extends T ? T : T extends Allowed ? T : never) : T
/** A target given as an object: { to, params, search, hash }. */
export type TargetObject = Exclude<NavigateTarget, string>

/**
 * A page's search values when no page is named: keys without a rule are
 * strings (string[] when repeated), keys with one are typed. Name the page
 * for exact types: useSearch<'posts.index'>().
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type SearchValues = Record<string, any>

/** useParams<'posts.$id'>() or useParams<{ id: string }>(). */
export type ParamsOf<T> = T extends PageId ? PageParams<T> : T
/** useSearch<'posts.index'>() or useSearch<{ page: number }>(). */
export type SearchOf<T> = T extends PageId ? PageSearch<T> : T
/** setSearch for typed values: merges, null removes a key. */
export type SetSearch<S> = (next: { [K in keyof S]?: S[K] | null } | ((search: S) => { [K in keyof S]?: S[K] | null }), options?: { replace?: boolean }) => Promise<NavigationResult>

/** href(id, params, search): params are required when the page has any. */
export type HrefArgs<Id extends PageId> = NeedsNoParams<Id> extends true
  ? [params?: ParamsInput<Id>, search?: Partial<PageSearch<Id>> | string]
  : [params: ParamsInput<Id>, search?: Partial<PageSearch<Id>> | string]

export interface GuardContext {
  id: string | null
  path: string
  params: Record<string, string>
  search: Record<string, any>
  meta: PageMeta
  url: string
}

export interface RouterOptions<C = unknown> {
  pages: PageSource
  /** The location to start at; on the server, the request's. */
  url?: string
  /** Loads one `needs` URL: { status, data } or a useApi result. */
  load?: (url: string, options: { signal?: AbortSignal }) => Promise<{ status: number; data: unknown } | ApiResult>
  /** A path to go to instead of the page (a login page), or nothing. UX only. */
  guard?: (to: GuardContext) => string | void | null | undefined | Promise<string | void | null | undefined>
  /** Runs update() and renders it before resolving. Adapters set it. */
  flush?: (update: () => void) => void | Promise<void>
  /** Animate page changes with a View Transition. Default false. */
  viewTransitions?: boolean
  /** Where focus goes after a navigation. Default <main>, else the app's root. */
  container?: () => Element | null
}

export interface Router<C = unknown> {
  /** Set on the server when the render asked to go elsewhere. */
  redirect: string | null
  readonly server: boolean
  readonly state: RouterState<C>
  getState(): RouterState<C>
  subscribe(listener: (state: RouterState<C>) => void): () => void
  /** Resolves the first page; await it before the first render. */
  ready(): Promise<RouterState<C>>
  href<Id extends PageId>(to: Id, ...args: HrefArgs<Id>): string
  href<T extends string>(to: T & StringTarget<T, PathTarget>, params?: Record<string, string | number>, search?: Record<string, unknown> | string): string
  href(to: TargetObject): string
  navigate<T extends string>(to: T & StringTarget<T>, options?: { replace?: boolean; transition?: boolean }): Promise<NavigationResult>
  navigate(to: TargetObject | number, options?: { replace?: boolean; transition?: boolean }): Promise<NavigationResult>
  replace<T extends string>(to: T & StringTarget<T>, options?: { transition?: boolean }): Promise<NavigationResult>
  replace(to: TargetObject, options?: { transition?: boolean }): Promise<NavigationResult>
  back(): void
  forward(): void
  go(delta: number): void
  reload(): void
  prefetch<Id extends PageId>(to: Id, ...args: HrefArgs<Id>): void
  prefetch<T extends string>(to: T & StringTarget<T, PathTarget>, params?: Record<string, string | number>, search?: Record<string, unknown> | string): void
  prefetch(to: TargetObject): void
  /** Merges into the query string; null or undefined removes a key. */
  setSearch(next: Record<string, unknown> | ((search: SearchValues) => Record<string, unknown>), options?: { replace?: boolean }): Promise<NavigationResult>
  /** A leave guard; returns what removes it. */
  block(when?: (info: NavigationInfo) => unknown): () => void
  proceed(): Promise<NavigationResult | null>
  reset(): void
  isActive(path: string | TargetObject, options?: { end?: boolean }): boolean
  /** Every `needs` result by URL, for the server render to embed. */
  serverData(): Record<string, ApiResult>
  readonly pages: PageEntry[]
}

/** import.meta.glob('./pages/**\/*.jsx') -> what createRouter takes. */
export function pages(modules: Record<string, unknown>, options?: { root?: string }): PageSource
export function createRouter<C = unknown>(options: RouterOptions<C>): Router<C>
export function toResult(answer: unknown): ApiResult
export type { NavigationStatus as Status }
