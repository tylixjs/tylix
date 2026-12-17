// @tylix/router/angular: Angular bindings for the Tylix router, in place
// of @angular/router.

import type { EnvironmentProviders, InjectionToken, Injector, Signal, Type } from '@angular/core'
import type { Router as CoreRouter, RouterOptions, RouterState, RouteLocation, RouteMatch, NavigationState, PageId, ParamsOf, SearchOf, SetSearch, SearchValues } from './client.js'
import type { NavigationResult } from './native.js'
export { pages } from './client.js'
export type { RouterOptions, RouterState, PageMeta, NavigateTarget } from './client.js'

export interface Router extends CoreRouter<Type<unknown>> {
  /** The router's state as a signal. */
  readonly current: Signal<RouterState<Type<unknown>> | null>
}

export const TYLIX_ROUTER: InjectionToken<Router>

export function createRouter(options: RouterOptions<Type<unknown>>): Router
/** Provides the router; bootstrap waits for its first page. */
export function provideTylixRouter(router: Router): EnvironmentProviders

export function injectRouter(): Router
/** The page component to render now (for *ngComponentOutlet). */
export function injectPage(): Signal<Type<unknown> | null>
export function injectView(): Signal<{ layout: Type<unknown> | null; layouts: Type<unknown>[]; page: Type<unknown> | null; notFound: boolean }>
/** The view at this depth (layouts outermost first, then the page), and the injector to render it with. */
export function injectOutlet(): { component: Signal<Type<unknown> | null>; injector: Injector }
export function injectNavigate(): Router['navigate']
export function injectParams<T extends PageId | Record<string, string> = Record<string, string>>(): Signal<ParamsOf<T>>
export function injectLocation(): Signal<RouteLocation>
export function injectSearch<T extends PageId | Record<string, unknown> = SearchValues>(): [Signal<SearchOf<T>>, SetSearch<SearchOf<T>>]
export function injectMatches(): Signal<RouteMatch[]>
export function injectRouteData<T = any>(): Signal<T>
export function injectNavigation(): Signal<NavigationState>
export function injectBlocker(when: boolean | Signal<boolean> | (() => boolean) | ((info: { url: string | null; from: string; trigger: string }) => boolean)): {
  state: Signal<'blocked' | 'unblocked'>
  location: Signal<string | null>
  proceed(): Promise<NavigationResult | null>
  reset(): void
}
export function injectPrefetch(): Router['prefetch']
export function injectIsActive(path: string, options?: { end?: boolean }): Signal<boolean>
