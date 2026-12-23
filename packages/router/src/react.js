// @tylix/router/react: React bindings for the Tylix router. The routing
// itself is ./client.js, shared by every adapter; this file only maps it
// to hooks and components. Written with createElement, no JSX, so it ships
// as plain JavaScript.
//
//   // main.jsx
//   const router = createRouter({ pages: pages(import.meta.glob('./pages/**/*.jsx')) })
//   await router.ready()
//   hydrateRoot(el, <RouterProvider router={router}><App /></RouterProvider>)
//
//   // App.jsx: <Outlet /> renders the layout, whose <Outlet /> renders the page
import { createContext, createElement, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { flushSync } from 'react-dom'
import { createRouter as createCoreRouter, pages } from './client.js'
import { keepTypedOnce } from './typed.js'

export { pages }

// The router, with React's synchronous render for the page swap (so a View
// Transition sees the new page, and focus lands on it).
export function createRouter(options = {}) {
  return createCoreRouter({ flush: (update) => flushSync(update), ...options })
}

const RouterContext = createContext(null)
const DepthContext = createContext(0)

// Gives the router to everything below. Without children it renders the
// page (and its layout) itself.
export function RouterProvider({ router, children }) {
  if (!router) throw new Error('<RouterProvider> needs a router: createRouter() from @tylix/router/react')
  // Hydration drops what was typed before it: noted at the first render,
  // put back once everything below listens. Not in the effect itself, where
  // React can't render each change at once and the caret would move.
  const [restoreTyped] = useState(keepTypedOnce)
  useEffect(() => queueMicrotask(restoreTyped), [restoreTyped])
  return createElement(RouterContext.Provider, { value: router }, children ?? createElement(Outlet))
}

export function useRouter() {
  const router = useContext(RouterContext)
  if (!router) throw new Error('This component must be inside <RouterProvider>.')
  return router
}

function useRouterState() {
  const router = useRouter()
  return useSyncExternalStore(router.subscribe, router.getState, router.getState)
}

// The layouts, outermost first, each inside the one above's <Outlet />,
// and the page inside the innermost's.
export function Outlet() {
  const state = useRouterState()
  const depth = useContext(DepthContext)
  const views = [...(state.layouts ?? []), state.page].filter(Boolean)
  const View = views[depth]
  if (!View) return null
  return createElement(DepthContext.Provider, { value: depth + 1 }, createElement(View))
}

export function useNavigate() {
  return useRouter().navigate
}

export function useParams() {
  return useRouterState().params
}

export function useLocation() {
  return useRouterState().location
}

// [search, setSearch]: setSearch({ page: 2 }) merges into the query.
export function useSearch() {
  const router = useRouter()
  return [useRouterState().search, router.setSearch]
}

export function useMatches() {
  return useRouterState().matches
}

// The page's `needs` results, in the shape needs() returned.
export function useRouteData() {
  return useRouterState().data
}

// { status: 'idle' | 'loading', to, from }
export function useNavigation() {
  return useRouterState().navigation
}

// Holds navigations while `when` is true (or when(info) returns true):
//   const blocker = useBlocker(dirty)
//   blocker.state === 'blocked' && <button onClick={blocker.proceed}>Leave</button>
export function useBlocker(when) {
  const router = useRouter()
  const state = useRouterState()
  const latest = useRef(when)
  latest.current = when
  useEffect(() => router.block((info) => (typeof latest.current === 'function' ? latest.current(info) : Boolean(latest.current))), [router])
  return {
    state: state.blocked ? 'blocked' : 'unblocked',
    location: state.blocked ? state.blocked.url : null,
    proceed: router.proceed,
    reset: router.reset,
  }
}

export function usePrefetch() {
  return useRouter().prefetch
}

export function useHref(to, params, search) {
  return useRouter().href(to, params, search)
}

const plainClick = (event) =>
  !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey

// A real <a href>: the router takes plain clicks on it (as on any link).
//   <Link to="/posts">           <Link to="posts.$id" params={{ id }}>
//   <Link to={{ to: 'posts.index', search: { page: 2 } }} replace>
// prefetch: 'intent' (hover, the default for every link), 'render' (when
// it mounts) or 'viewport' (when it scrolls into view).
export function Link({ to, params, search, hash, replace = false, transition, prefetch = 'intent', onClick, ...rest }) {
  const router = useRouter()
  const target = typeof to === 'object' && to !== null ? router.href(to) : router.href(to, params, search) + (hash ? `#${String(hash).replace(/^#/, '')}` : '')
  const ref = useRef(null)
  useEffect(() => {
    if (prefetch === 'render') router.prefetch(target)
    if (prefetch !== 'viewport' || typeof IntersectionObserver !== 'function' || !ref.current) return undefined
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        router.prefetch(target)
        observer.disconnect()
      }
    })
    observer.observe(ref.current)
    return () => observer.disconnect()
  }, [router, target, prefetch])
  const handle = (event) => {
    if (onClick) onClick(event)
    // Only what a plain link can't say goes through navigate().
    if ((replace || transition !== undefined) && plainClick(event) && (!rest.target || rest.target === '_self')) {
      event.preventDefault()
      router.navigate(target, { replace, transition })
    }
  }
  return createElement('a', { ...rest, ref, href: target, onClick: handle })
}

// A Link that knows whether it points at the current page: className and
// style may be functions of { isActive }, and aria-current="page" is set.
// `end`: active only on that exact path (always for "/").
export function NavLink({ className, style, end = false, children, ...props }) {
  const router = useRouter()
  useRouterState()
  const target = typeof props.to === 'object' && props.to !== null ? router.href(props.to) : router.href(props.to, props.params, props.search)
  const isActive = router.isActive(target, { end })
  return createElement(Link, {
    ...props,
    className: typeof className === 'function' ? className({ isActive }) : className,
    style: typeof style === 'function' ? style({ isActive }) : style,
    'aria-current': isActive ? 'page' : undefined,
    children: typeof children === 'function' ? children({ isActive }) : children,
  })
}

// Goes to `to` once rendered (replacing the entry by default). During a
// server render it sets the router's redirect, which entry-server answers
// with.
export function Navigate({ to, params, search, replace = true }) {
  const router = useRouter()
  const target = router.href(to, params, search)
  if (router.server) router.navigate(target)
  useEffect(() => {
    router.navigate(target, { replace })
  }, [router, target, replace])
  return null
}
