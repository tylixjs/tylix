// @tylix/router/vue: Vue bindings for the Tylix router.

import type { App, Component, ComputedRef, DefineComponent, MaybeRefOrGetter, ShallowRef } from 'vue'
import type { Router as CoreRouter, RouterOptions, RouterState, RouteLocation, RouteMatch, NavigateTarget, NavigationState, PageMeta, PageId, ParamsOf, SearchOf, SetSearch, SearchValues, LinkTo } from './client.js'
import type { NavigationResult } from './native.js'
export { pages } from './client.js'
export type { RouterOptions, RouterState, PageMeta, NavigateTarget } from './client.js'

export interface Router extends CoreRouter<Component> {
  /** The router's state as a shallow ref. */
  readonly current: ShallowRef<RouterState<Component> | null>
  /** app.use(router): provides it and registers RouterView and RouterLink. */
  install(app: App): void
}

export function createRouter(options: RouterOptions<Component>): Router

export function useRouter(): Router
export function useNavigate(): Router['navigate']
/** Reactive: params.id */
export function useParams<T extends PageId | Record<string, string> = Record<string, string>>(): Readonly<ParamsOf<T>>
/** Reactive: { pathname, search, hash, href } */
export function useLocation(): Readonly<RouteLocation>
/** [search, setSearch]: search is reactive, setSearch({ page: 2 }) merges. */
export function useSearch<T extends PageId | Record<string, unknown> = SearchValues>(): [Readonly<SearchOf<T>>, SetSearch<SearchOf<T>>]
/** vue-router's useRoute(), for templates moving over. */
export function useRoute(): Readonly<{
  path: string
  fullPath: string
  query: SearchValues
  params: Record<string, string>
  hash: string
  meta: PageMeta
  /** The route ID. */
  name: string | null
}>
export function useMatches(): ComputedRef<RouteMatch[]>
export function useRouteData<T = any>(): ComputedRef<T>
/** Reactive: { status, to, from } */
export function useNavigation(): Readonly<NavigationState>
export function useBlocker(when: MaybeRefOrGetter<boolean> | ((info: { url: string | null; from: string; trigger: string }) => boolean)): Readonly<{
  state: 'blocked' | 'unblocked'
  location: string | null
  proceed(): Promise<NavigationResult | null>
  reset(): void
}>
export function usePrefetch(): Router['prefetch']

/** The layout at the top, the page inside the layout's own <RouterView />. */
export const RouterView: DefineComponent<{}>
/**
 * A real <a href>, with vue-router's active classes. Vue components can't
 * tell a literal `to` from a run-time string, so Link checks targets only
 * loosely: router.href() and navigate() check route IDs, params and search
 * once router.generated.ts registers the app's pages.
 */
export const Link: DefineComponent<LinkTo & {
  replace?: boolean
  transition?: boolean
  end?: boolean
  activeClass?: string
  exactActiveClass?: string
  /** 'intent' (hover, every link has it) or 'render' (when shown). */
  prefetch?: 'intent' | 'render'
}>
