// @tylix/router/svelte: Svelte bindings for the Tylix router.

import type { Component } from 'svelte'
import type { Readable } from 'svelte/store'
import type { Router as CoreRouter, RouterOptions, RouteLocation, RouteMatch, NavigationState, PageId, ParamsOf, SearchOf, SetSearch, SearchValues } from './client.js'
import type { NavigationResult } from './native.js'
export { pages } from './client.js'
export type { RouterOptions, RouterState, PageMeta, NavigateTarget } from './client.js'

export type Router = CoreRouter<Component<any>>

export function createRouter(options: RouterOptions<Component<any>>): Router
/** Gives the router to the components below: call it in the root component. */
export function setRouter(router: Router): Router
export function useRouter(): Router

/** The components to render now. */
export function useView(): Readable<{ layout: Component<any> | null; layouts: Component<any>[]; page: Component<any> | null; notFound: boolean }>
export function useNavigate(): Router['navigate']
export function useParams<T extends PageId | Record<string, string> = Record<string, string>>(): Readable<ParamsOf<T>>
export function useLocation(): Readable<RouteLocation>
export function useSearch<T extends PageId | Record<string, unknown> = SearchValues>(): [Readable<SearchOf<T>>, SetSearch<SearchOf<T>>]
export function useMatches(): Readable<RouteMatch[]>
export function useRouteData<T = any>(): Readable<T>
export function useNavigation(): Readable<NavigationState>
export function useBlocker(when: boolean | Readable<unknown> | ((info?: { url: string | null; from: string; trigger: string }) => boolean)): Readable<{
  state: 'blocked' | 'unblocked'
  location: string | null
  proceed(): Promise<NavigationResult | null>
  reset(): void
}>
export function usePrefetch(): Router['prefetch']
export function useIsActive(path: string, options?: { end?: boolean }): Readable<boolean>
