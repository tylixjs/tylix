// @tylix/router/native: client navigation for pages a server renders.

export type NavigationStatus = 'completed' | 'redirected' | 'cancelled' | 'blocked' | 'superseded' | 'failed' | 'reloaded'

export const NAVIGATION_STATUSES: readonly NavigationStatus[]

export interface NavigationResult {
  status: NavigationStatus
  /** The URL navigated to: after a redirect, the one the server answered for. */
  url: string
  /** Why the URL was loaded normally, or why the page failed. */
  reason?: string
  /** The error a failed navigation threw. */
  error?: unknown
  /** A blocked navigation: try it again past the guards. */
  retry?: () => Promise<NavigationResult>
}

export interface NavigationState {
  status: 'idle' | 'loading'
  to: string | null
  from: string | null
}

/** What a guard and the navigation events get. `url` is null when the tab closes. */
export interface NavigationInfo {
  url: string | null
  from: string
  trigger: 'link' | 'back-forward' | 'code' | 'unload' | (string & {})
}

export interface NavigationHandle {
  /** False once a newer navigation started. */
  current(): boolean
  /** Runs the synchronous DOM swap, in a View Transition when `transition` and the browser allows it. */
  commit(update: () => void, transition?: boolean): Promise<void>
  /** The page is in place: scrolls, and moves focus into `container`. */
  shown(container?: Element | null): void
}

/** `tylix:navigateerror`: cancelable when the request failed (offline, a 503); cancelling keeps the page. */
export interface NavigateErrorDetail {
  url: string
  from: string
  trigger: string
  error: unknown
  /** The HTTP status, 0 when no answer came. Missing when the page failed to mount. */
  status?: number
  offline?: boolean
  retryAfter?: string | null
}

/** `tylix:updateavailable`: the next page comes from another build; a full load follows. */
export interface UpdateAvailableDetail {
  url: string
  from: string
  trigger: string
  reason: string
}

export interface PreparedPage {
  url: string
  title?: string
  /** Mounts the page; resolves true once it is up. */
  show(nav: NavigationHandle): Promise<boolean>
}

export interface NavigatorHost<Fetched = unknown> {
  fetch(href: string, options: { signal?: AbortSignal; prefetch?: boolean }): Promise<Fetched>
  /** A navigation's answer built on its hover prefetch (the promise fetch() returned with `prefetch: true`). Default: the prefetch as is. */
  reuse?(prefetched: Promise<Fetched>, href: string, options: { signal?: AbortSignal }): Promise<Fetched>
  prepare(fetched: Fetched, url: URL): PreparedPage | { reason: string; update?: boolean; status?: number; retryAfter?: string | null }
  report?(event: { type: string; url?: string; [key: string]: unknown }): void
  start?(): void
  end?(): void
  setState?(state: NavigationState): void
  /** A guard held a navigation: `retry()` makes it past the guards. */
  blocked?(info: NavigationInfo & { retry(): Promise<NavigationResult> }): void
}

export interface NavigateOptions {
  replace?: boolean
  /** false skips the View Transition. */
  transition?: boolean
  trigger?: string
}

export interface Navigator {
  readonly state: NavigationState
  readonly installed: boolean
  /** `viewport`: also prefetch pages whose links stay in view, at most 10 per page. */
  install(options?: { viewport?: boolean }): void
  navigate(href: string, options?: NavigateOptions): Promise<NavigationResult>
  back(): void
  forward(): void
  go(delta: number): void
  prefetch(href: string): void
  /** A leave guard; returns what removes it. */
  block(when?: (info: NavigationInfo) => unknown): () => void
}

export function createNavigator<Fetched = unknown>(host: NavigatorHost<Fetched>): Navigator
