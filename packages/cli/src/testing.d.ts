export interface TestResponse<T = any> {
  status: number
  data: T
}

export interface RequestOptions {
  body?: unknown
  /** A user id, or a user object with an id: the request is made as them. */
  as?: number | string | { id: number | string } | null
  headers?: Record<string, string>
}

export interface TestClient {
  app: unknown
  request<T = any>(method: string, url: string, options?: RequestOptions): Promise<TestResponse<T>>
  get<T = any>(url: string, options?: RequestOptions): Promise<TestResponse<T>>
  post<T = any>(url: string, body?: unknown, options?: RequestOptions): Promise<TestResponse<T>>
  put<T = any>(url: string, body?: unknown, options?: RequestOptions): Promise<TestResponse<T>>
  patch<T = any>(url: string, body?: unknown, options?: RequestOptions): Promise<TestResponse<T>>
  delete<T = any>(url: string, options?: RequestOptions): Promise<TestResponse<T>>
  close(): Promise<void>
}

/** Builds the app's API in-process (no frontend) for tests. */
export function createTestClient(options?: { baseDir?: string }): Promise<TestClient>

/** A request the page made, as render()'s `api` answers see it. */
export interface RenderRequest {
  method: string
  /** Path and query, like "/api/posts?page=2". */
  url: string
  path: string
  query: Record<string, string>
  /** The route's :params. */
  params: Record<string, string>
  headers: Record<string, string>
  /** The JSON body, parsed (null without one). */
  body: any
}

/** An answer other than 200 JSON, from respond(). */
export interface RenderAnswer {
  readonly status: number
  readonly body: unknown
  readonly headers: Record<string, string>
}

/** A plain value is a 200 JSON answer; a function is called per request. */
export type ApiAnswer = unknown | RenderAnswer | ((request: RenderRequest) => unknown | RenderAnswer | Promise<unknown | RenderAnswer>)

export interface RenderOptions {
  /** A component's props, or a page's route params. */
  props?: Record<string, unknown>
  /** Markup for a component's default slot. */
  slot?: string
  /** Answers by "METHOD /path" ("GET /api/posts/:id"). Unanswered requests get 404 and are listed in view.unanswered. */
  api?: Record<string, ApiAnswer>
  /** The page's URL (default "/"). */
  url?: string
  /** Render a page inside its layout (default false). */
  layout?: boolean
  /** localStorage entries to start with (objects are saved as JSON). */
  storage?: Record<string, unknown>
  /** The visitor's locale for t() (app/lang/<locale>.json), as if chosen with setLocale(). Default: the browser's, en-US. */
  locale?: string
  /** The app (default process.cwd()). */
  baseDir?: string
  /** Don't fail when the page logs an error (they are in view.errors). */
  allowErrors?: boolean
}

type Target = string | Element

export interface RenderedView<I = any> {
  window: Window & typeof globalThis
  document: Document
  /** The component's wrapper, or the page's <body>. */
  container: Element
  /** The component's (or page's) instance: its state, props, computed values and actions. */
  readonly instance: I
  /** Every API request, in order. */
  requests: RenderRequest[]
  /** "METHOD /url" of the requests no answer matched (they got 404). */
  unanswered: string[]
  /** navigateTo() calls and links the page didn't handle. */
  navigations: { url: string; replace: boolean }[]
  /** Errors the page logged. */
  errors: string[]
  logs: string[]
  /** The first element matching the selector; throws when there is none. */
  get<E extends Element = HTMLElement>(selector: string): E
  find<E extends Element = HTMLElement>(selector: string): E | null
  getAll<E extends Element = HTMLElement>(selector: string): E[]
  /** The innermost element whose trimmed text is `text` (or matches it). */
  getByText<E extends Element = HTMLElement>(text: string | RegExp): E
  /** Text content, whitespace collapsed (the whole view without a selector). */
  text(selector?: string): string
  html(selector?: string): string
  /** Each of these fires the event, then waits until the page settles. */
  click(target: Target): Promise<void>
  /** Replaces the value (input, then change). */
  type(target: Target, value: string | number): Promise<void>
  select(target: Target, value: string): Promise<void>
  check(target: Target, checked?: boolean): Promise<void>
  /** Leaves the field: a form shows its message from then on. */
  blur(target: Target): Promise<void>
  submit(target?: Target): Promise<void>
  fire(target: Target, type: string, init?: Record<string, unknown>): Promise<void>
  /** New props for a component (each must have been passed to render()). */
  setProps(props: Record<string, unknown>): Promise<void>
  /** Changes the answer for the requests that follow. */
  answer(route: string, value: ApiAnswer): void
  /** Waits for pending requests and updates. */
  settled(): Promise<void>
  /** Waits `ms` of the page's time (timers, `every`, debounces). */
  wait(ms: number): Promise<void>
  unmount(): void
}

/** Renders a .tyx component or page in jsdom, compiled as tylix dev compiles it, once it has settled. */
export function render<I = any>(target: string | { source: string; name?: string }, options?: RenderOptions): Promise<RenderedView<I>>

/** An answer with its own status: respond(422, { errors: { email: ["Taken."] } }). */
export function respond(status: number, body?: unknown, headers?: Record<string, string>): RenderAnswer
