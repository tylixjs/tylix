// @tylix/router/svelte: Svelte bindings for the Tylix router. The routing
// itself is ./client.js, shared by every adapter; this maps it to Svelte
// stores and context. Plain JavaScript (stores work in Svelte 5 as
// $store), so nothing here needs compiling.
//
//   // main.js
//   const router = createRouter({ pages: pages(import.meta.glob('./pages/**/*.svelte')) })
//   router.ready().then(() => hydrate(App, { target, props: { router } }))
//
//   <!-- App.svelte -->
//   <script>
//     import { setRouter, useView } from '@tylix/router/svelte'
//     let { router } = $props()
//     setRouter(router)
//     const view = useView()
//   </script>
//   {#snippet nest(i)}
//     {#if i < $view.layouts.length}
//       {@const Layout = $view.layouts[i]}
//       <Layout>{@render nest(i + 1)}</Layout>
//     {:else if $view.page}
//       {@const Page = $view.page}
//       <Page />
//     {/if}
//   {/snippet}
//   {@render nest(0)}
//
// $view.layouts are the page's layouts, outermost first (nested layouts:
// `export const meta = { nested: true }` in a _layout); each renders the
// next with {@render children()}.
//
// Links are plain <a href>: the router takes plain clicks on any link.
import { getContext, onDestroy, setContext, tick } from 'svelte'
import { createRouter as createCoreRouter, pages } from './client.js'

export { pages }

const ROUTER = Symbol.for('tylix:router/svelte')

// The router, with Svelte's tick() for the page swap (so a View Transition
// sees the new page, and focus lands on it).
export function createRouter(options = {}) {
  return createCoreRouter({
    flush: async (update) => {
      update()
      await tick()
    },
    ...options,
  })
}

// Gives the router to the components below: call it in the root
// component's <script> (Svelte's provider, as a function).
export function setRouter(router) {
  if (!router) throw new Error('setRouter(router) needs the router from createRouter() in @tylix/router/svelte')
  setContext(ROUTER, router)
  return router
}

export function useRouter() {
  const router = getContext(ROUTER)
  if (!router) throw new Error('No Tylix router here: call setRouter(router) in the root component.')
  return router
}

// A Svelte store of part of the router's state.
function select(router, pick) {
  return {
    subscribe(run) {
      const state = router.getState()
      if (state) run(pick(state))
      return router.subscribe((next) => run(pick(next)))
    },
  }
}

// { layout, page }: the components to render now (layout may be null).
export function useView() {
  return select(useRouter(), (s) => ({ layout: s.layout, layouts: s.layouts ?? [], page: s.page, notFound: s.notFound }))
}

export function useNavigate() {
  return useRouter().navigate
}

// A store: $params.id
export function useParams() {
  return select(useRouter(), (s) => s.params)
}

// A store: { pathname, search, hash, href }
export function useLocation() {
  return select(useRouter(), (s) => s.location)
}

// [search, setSearch]: $search.page, setSearch({ page: 2 }) merges.
export function useSearch() {
  const router = useRouter()
  return [select(router, (s) => s.search), router.setSearch]
}

export function useMatches() {
  return select(useRouter(), (s) => s.matches)
}

// A store of the page's `needs` results, in the shape needs() returned.
export function useRouteData() {
  return select(useRouter(), (s) => s.data)
}

// A store: { status: 'idle' | 'loading', to, from }
export function useNavigation() {
  return select(useRouter(), (s) => s.navigation)
}

// Holds navigations while `when` is true: a boolean, a store, or a
// function (of the navigation, or none) such as () => dirty.
//   const blocker = useBlocker(() => dirty)
//   {#if $blocker.state === 'blocked'}<button onclick={$blocker.proceed}>Leave</button>{/if}
export function useBlocker(when) {
  const router = useRouter()
  let latest = typeof when === 'boolean' ? when : false
  let unsubscribe = null
  if (when && typeof when.subscribe === 'function') {
    unsubscribe = when.subscribe((value) => {
      latest = Boolean(value)
    })
  }
  const remove = router.block((info) => (typeof when === 'function' ? when(info) : latest))
  onDestroy(() => {
    remove()
    if (unsubscribe) unsubscribe()
  })
  return select(router, (s) => ({
    state: s.blocked ? 'blocked' : 'unblocked',
    location: s.blocked ? s.blocked.url : null,
    proceed: router.proceed,
    reset: router.reset,
  }))
}

export function usePrefetch() {
  return useRouter().prefetch
}

// A store of whether `path` is the current page (end: exactly) or one
// above it, for a link's active class.
export function useIsActive(path, { end = false } = {}) {
  const router = useRouter()
  return select(router, () => router.isActive(path, { end }))
}
