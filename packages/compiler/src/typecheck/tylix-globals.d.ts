// `array` as a type: any[], or T[] when given a type argument.
type array<T = any> = T[]

// Packages the server serves to the browser, imported by URL:
//   const { createPdf } = await import('/_tylix/pdf/index.js')
declare module '/_tylix/*'

// Present on failed requests only when the server runs with APP_DEBUG=true.
interface TylixDebugInfo {
  status: number
  name: string
  message: string
  title: string | null
  hint: string | null
  kind: string | null
  driver: 'mysql' | 'mariadb' | 'postgres' | 'cockroach' | 'sqlite' | 'mongodb' | null
  code: string | number | null
  detail: string | null
  table: string | null
  column: string | null
  sql: string | null
  params: unknown[]
  frames: Array<{
    fn: string | null
    file: string
    short: string
    line: number
    column: number
    kind: 'app' | 'vendor' | 'internal'
  }>
  source: {
    file: string
    line: number
    column: number
    start: number
    lines: string[]
  } | null
  request: { method: string; url: string }
}

interface TylixApiResult {
  ok: boolean
  status: number
  data: any
  error?: string | null
  debug?: TylixDebugInfo | null
}

// A `load` entry: what the GET answered, kept up to date.
interface TylixLoad<T = any> {
  // The answer's JSON. On a failure, what the server sent (often null).
  data: T
  ok: boolean
  status: number
  error: string | null
  // True while a load is under way (the first, for a component, or after
  // refresh() or a change of URL); data keeps the last answer meanwhile.
  loading: boolean
  refresh(): Promise<void>
}

interface TylixChannel {
  send(data: unknown): void
  // Returns an unsubscribe function.
  onMessage(fn: (data: any) => void): () => void
  close(): void
}

declare function useApi(
  path: string,
  options?: {
    method?: string
    body?: unknown
    headers?: Record<string, string>
    credentials?: RequestCredentials
    // Abort after this many milliseconds. 0 or omitted means no timeout.
    timeout?: number
    signal?: AbortSignal
    // false: a 401 is the answer, without renewing the session first.
    refresh?: boolean
  },
): Promise<TylixApiResult>
// getApi/postApi/putApi/deleteApi share useApi's response shape --
// convenience wrappers over the same underlying call.
declare function getApi(
  path: string,
  options?: { headers?: Record<string, string> },
): Promise<TylixApiResult>

declare function postApi(
  path: string,
  body?: unknown,
  options?: { headers?: Record<string, string> },
): Promise<TylixApiResult>

declare function putApi(
  path: string,
  body?: unknown,
  options?: { headers?: Record<string, string> },
): Promise<TylixApiResult>

declare function deleteApi(
  path: string,
  options?: { headers?: Record<string, string> },
): Promise<TylixApiResult>

interface ApiOptions {
  headers?: Record<string, string>
  credentials?: RequestCredentials
  timeout?: number
  signal?: AbortSignal
  refresh?: boolean
}

declare function useChannel(name: string): TylixChannel

declare function notFound(): void

// Resolves once pending updates are on the page: inside an event handler
// the DOM catches up when the handler returns or reaches an await.
declare function nextTick(): Promise<void>

// Goes to another page as a link would: without a reload when client
// navigation is on (`navigation: 'client'` in tylix.config). With the
// router engine (`navigation.engine: 'router'`) it resolves to a status;
// the classic engine returns nothing.
declare function navigateTo<T extends string>(href: T & TylixStringTarget<T>, options?: TylixNavigateOptions): void | Promise<TylixNavigationResult>
declare function navigateTo(target: TylixTarget, options?: TylixNavigateOptions): void | Promise<TylixNavigationResult>

interface TylixNavigateOptions {
  replace?: boolean
  transition?: boolean
}

// The app's pages by route ID, written by Tylix into app/types/router.d.ts
// (tylix dev, tylix build, tylix routes:types):
//   interface TylixPages { 'posts.$id': { path: '/posts/:id'; params: { id: string }; search: {} } }
// Until it is there, any route ID and params are accepted.
interface TylixPages {}
type TylixPagesKnown = keyof TylixPages extends never ? false : true
type TylixPageId = TylixPagesKnown extends true ? Extract<keyof TylixPages, string> : string
type TylixPageParams<Id> = Id extends keyof TylixPages ? (TylixPages[Id] extends { params: infer P } ? P : {}) : Record<string, string>
type TylixPageSearch<Id> = Id extends keyof TylixPages ? (TylixPages[Id] extends { search: infer S } ? S : {}) : Record<string, unknown>
// Params to build a URL with: strings or numbers.
type TylixParamsInput<Id> = { [K in keyof TylixPageParams<Id>]: string | number }
// A path: '/posts/7', '?page=2', '#top' or a full URL.
type TylixPath = `/${string}` | `?${string}` | `#${string}` | `${string}://${string}`
type TylixPageIdWithoutParams = { [Id in TylixPageId]: {} extends TylixPageParams<Id> ? Id : never }[TylixPageId]
// A string target, checked when it is a literal: once the pages are known
// it must be a path or a route ID that needs no params; a string only
// known at run time passes.
type TylixStringTarget<T extends string, Allowed = TylixPath | TylixPageIdWithoutParams> = TylixPagesKnown extends true ? (string extends T ? T : T extends Allowed ? T : never) : T
type TylixTargetOptions = { hash?: string; replace?: boolean; transition?: boolean }
// navigateTo({ to: 'posts.$id', params: { id: 7 }, search: { tab: 'comments' } })
type TylixTarget = TylixPagesKnown extends true
  ?
      | { [Id in TylixPageId]: { to: Id; search?: Partial<TylixPageSearch<Id>> | string } & ({} extends TylixPageParams<Id> ? { params?: TylixParamsInput<Id> } : { params: TylixParamsInput<Id> }) & TylixTargetOptions }[TylixPageId]
      | ({ to: TylixPath; search?: Record<string, unknown> | string } & TylixTargetOptions)
  : { to: string; params?: Record<string, string | number>; search?: Record<string, unknown> | string } & TylixTargetOptions

// A page's URL by route ID: href('posts.$id', { id: 7 }) is '/posts/7';
// href('posts.index', {}, { page: 2 }) is '/posts?page=2'. A path is
// returned as it is, with the search added.
declare function href<Id extends TylixPageId>(
  to: Id,
  ...rest: {} extends TylixPageParams<Id>
    ? [params?: TylixParamsInput<Id> | null, search?: Partial<TylixPageSearch<Id>> | string]
    : [params: TylixParamsInput<Id>, search?: Partial<TylixPageSearch<Id>> | string]
): string
declare function href<T extends string>(to: T & TylixStringTarget<T, TylixPath>, params?: Record<string, string | number> | null, search?: Record<string, unknown> | string): string
declare function href(target: TylixTarget): string

// HTML for {{@html}}. sanitizeHtml(html) keeps ordinary text markup and
// removes everything that can run code: for HTML somebody else wrote.
// `options` adds tags and attributes: { tags: ['video'], attributes: { video: ['src'] } }.
declare function sanitizeHtml(html: unknown, options?: { tags?: string[]; attributes?: Record<string, string[]> }): string
// trusted(html) says the markup is the app's own; it changes nothing in it.
declare function trusted(html: unknown): string

// How a navigation ended (the router engine).
interface TylixNavigationResult {
  status: 'completed' | 'redirected' | 'cancelled' | 'blocked' | 'superseded' | 'failed' | 'reloaded'
  url: string
  reason?: string
  error?: unknown
  /** A blocked navigation: try it again past the guards. */
  retry?: () => Promise<TylixNavigationResult>
}

// The router, with `navigation: { mode: 'client', engine: 'router' }`
// (@tylix/router/native). Undefined with the classic engine.
declare const router: {
  navigate<T extends string>(to: T & TylixStringTarget<T>, options?: TylixNavigateOptions): Promise<TylixNavigationResult>
  navigate(to: TylixTarget, options?: TylixNavigateOptions): Promise<TylixNavigationResult>
  back(): void
  forward(): void
  go(delta: number): void
  prefetch(href: string): void
  /** A leave guard: blocks navigations while `when` returns true. Returns what removes it. */
  block(when?: (info: { url: string | null; from: string; trigger: string }) => unknown): () => void
  readonly state: { status: 'idle' | 'loading'; to: string | null; from: string | null }
}

// Translations from app/lang/<locale>.json (i18n in tylix.config).
// `t('cart.items', { count: 3 })` picks the plural form for 3 and fills
// {count}; a missing key falls back to the default locale, then the key.
declare function t(key: string, values?: Record<string, unknown>): string
// Switches the language without a reload and remembers it in a cookie.
declare function setLocale(locale: string): string
declare function getLocale(): string

// What `tylix:beforenavigate` and `tylix:navigate` carry (client
// navigation). `trigger`: a link click, back/forward, or navigateTo().
interface TylixNavigationDetail {
  url: string
  from: string
  trigger: 'link' | 'back-forward' | 'code'
}

interface WindowEventMap {
  // Before another page is fetched. preventDefault() stays on this page
  // (not possible for back/forward, where the address already changed).
  'tylix:beforenavigate': CustomEvent<TylixNavigationDetail>
  // The new page is up and its onMount has run.
  'tylix:navigate': CustomEvent<TylixNavigationDetail>
}

// Capability names used in page scripts compile to this call.
declare function resolveCapability(name: string): any
// The PWA runtime (pwa in tylix.config). Undefined on apps without it.
interface TylixPwaState {
  supported: boolean
  registered: boolean
  offlineReady: boolean
  updateAvailable: boolean
  installable: boolean
  installed: boolean
  online: boolean
  error: string | null
}
interface TylixPwa {
  readonly state: TylixPwaState
  subscribe(fn: (state: TylixPwaState) => void): () => void
  install(): Promise<'accepted' | 'dismissed' | 'unavailable'>
  update(): boolean
  dismissUpdate(): void
  dismissOfflineReady(): void
}
interface Window {
  __TYLIX_PWA__?: TylixPwa
}

// A `form` section's object (formOf in runtime/reactive.js): its fields,
// typed from the section, and what the form adds.
// The checked page's own helpers (buildVirtualTs.js): an {{#each}} list's
// items, and a condition TypeScript can't know.
declare function __tylixEach<T>(list: Iterable<T> | ArrayLike<T> | null | undefined): T[]
declare function __tylixEach(list: any): any[]
declare const __tylixMaybe: boolean
// There is no `props` object: a prop `title` is `title` in the template and
// `this.title` in script. The name is what the error message shows.
interface PropsAreReadByTheirOwnName {}

// The element a tag makes, for bind:this and use: (`input` →
// HTMLInputElement, `circle` → SVGCircleElement, else HTMLElement).
type TylixElement<K extends string> = K extends keyof HTMLElementTagNameMap
  ? HTMLElementTagNameMap[K]
  : K extends keyof SVGElementTagNameMap
    ? SVGElementTagNameMap[K]
    : HTMLElement

// transition:pop: your own transition. Keyframes from hidden to shown
// (played backwards when it leaves), or them with their timing, or a
// promise of either, or nothing for no animation.
type TylixKeyframes = Keyframe[]
type TylixTransitionResult =
  | TylixKeyframes
  | { keyframes: TylixKeyframes; duration?: number; delay?: number; easing?: string }
  | null
  | undefined
  | void
type TylixTransition<O = any> = (
  element: HTMLElement & SVGElement,
  options: O & { direction: 'in' | 'out'; duration?: number; delay?: number; easing?: string },
) => TylixTransitionResult | Promise<TylixTransitionResult>
declare function __tylixCheckTransition<O>(fn: TylixTransition<O>, element: Element, options: O): void

// out:send="{{ { key: todo.id } }}" and in:receive="{{ { key: todo.id } }}":
// two elements with the same key in one update move between their places.
declare function crossfade(options?: {
  duration?: number | ((distance: number) => number)
  easing?: string
  fallback?: TylixTransition
}): [TylixTransition<{ key?: unknown }>, TylixTransition<{ key?: unknown }>]

type TylixForm<T extends Record<string, unknown>> = T & {
  // Each field's message, once the visitor left the field or tried to
  // submit; a 422's message until the field changes.
  readonly errors: { readonly [K in keyof T]: string | undefined }
  // Every field passes its rules now.
  readonly valid: boolean
  readonly values: T
  readonly dirty: boolean
  readonly touched: { readonly [K in keyof T]?: boolean }
  readonly submitting: boolean
  readonly submitted: boolean
  // A failure that isn't about one field (network, 500, ...).
  readonly error: string | null
  submit(
    url: string,
    options?: { method?: string; body?: unknown; headers?: Record<string, string>; timeout?: number; signal?: AbortSignal },
  ): Promise<TylixApiResult>
  reset(): void
  validate(): boolean
  setErrors(errors: Record<string, string | string[]>): void
}

type TylixSubmitOptions = { method?: string; body?: unknown; headers?: Record<string, string>; timeout?: number; signal?: AbortSignal }

// `form signup from POST /api/signup`: submit() sends to that route; a
// route with :id parts takes them as params.
type TylixRouteForm<T extends Record<string, unknown>> = Omit<TylixForm<T>, 'submit'> & {
  submit(options?: TylixSubmitOptions & { params?: Record<string, string | number> }): Promise<TylixApiResult>
  submit(url: string, options?: TylixSubmitOptions): Promise<TylixApiResult>
}
