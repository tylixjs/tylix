// @tylix/router/react: React bindings for the Tylix router.

import type { ComponentType, ReactNode, AnchorHTMLAttributes, CSSProperties } from 'react'
import type { Router, RouterOptions, RouterState, RouteLocation, RouteMatch, NavigateTarget, NavigationState, PageId, ParamsOf, SearchOf, SetSearch, SearchValues, HrefArgs, StringTarget, TargetObject, PathTarget, LinkTo } from './client.js'
import type { NavigationResult } from './native.js'
export { pages } from './client.js'
export type { Router, RouterOptions, RouterState, PageMeta, NavigateTarget } from './client.js'

export function createRouter(options: RouterOptions<ComponentType<any>>): Router<ComponentType<any>>

/** Gives the router to everything below; without children it renders the page. */
export function RouterProvider(props: { router: Router<ComponentType<any>>; children?: ReactNode }): ReactNode
/** The layout at the top, the page inside the layout's own <Outlet />. */
export function Outlet(): ReactNode

export function useRouter(): Router<ComponentType<any>>
export function useNavigate(): Router['navigate']
export function useParams<T extends PageId | Record<string, string> = Record<string, string>>(): ParamsOf<T>
export function useLocation(): RouteLocation
export function useSearch<T extends PageId | Record<string, unknown> = SearchValues>(): [SearchOf<T>, SetSearch<SearchOf<T>>]
export function useMatches(): RouteMatch[]
export function useRouteData<T = any>(): T
export function useNavigation(): NavigationState
export function useBlocker(when: boolean | ((info: { url: string | null; from: string; trigger: string }) => boolean)): {
  state: 'blocked' | 'unblocked'
  location: string | null
  proceed(): Promise<NavigationResult | null>
  reset(): void
}
export function usePrefetch(): Router['prefetch']
export function useHref<Id extends PageId>(to: Id, ...args: HrefArgs<Id>): string
export function useHref<T extends string>(to: T & StringTarget<T, PathTarget>, params?: Record<string, string | number>, search?: Record<string, unknown> | string): string
export function useHref(to: TargetObject): string

/** What Link and NavLink add to the target. */
type LinkOptions = {
  replace?: boolean
  transition?: boolean
  prefetch?: 'intent' | 'render' | 'viewport'
}
/** T is the string given as `to` (inferred): see LinkTo. */
export type LinkProps<T extends string = string> = LinkTo<T> & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> & LinkOptions
export function Link<T extends string = string>(props: LinkProps<T>): ReactNode
export function NavLink<T extends string = string>(
  props: LinkTo<T> &
    Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href' | 'className' | 'style' | 'children'> &
    LinkOptions & {
      end?: boolean
      className?: string | ((state: { isActive: boolean }) => string)
      style?: CSSProperties | ((state: { isActive: boolean }) => CSSProperties)
      children?: ReactNode | ((state: { isActive: boolean }) => ReactNode)
    },
): ReactNode
export function Navigate<T extends string = string>(props: LinkTo<T> & { replace?: boolean }): null
export type { RouterState as State }
