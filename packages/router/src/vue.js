// @tylix/router/vue: Vue bindings for the Tylix router. The routing itself
// is ./client.js, shared by every adapter; this maps it to a plugin,
// composables and two components. Render functions, no SFCs, so it ships
// as plain JavaScript.
//
//   // main.js
//   const router = createRouter({ pages: pages(import.meta.glob('./pages/**/*.vue')) })
//   router.ready().then(() => createSSRApp(App).use(router).mount('#app'))
//
//   <!-- App.vue: the layout, whose own <RouterView /> renders the page -->
//   <RouterView />
//
// app.use(router) registers <RouterView> and <RouterLink> (vue-router's
// names, so moving over is a search and replace) and provides the router.
import { computed, defineComponent, h, inject, nextTick, onBeforeUnmount, provide, shallowRef, toValue } from 'vue'
import { createRouter as createCoreRouter, pages } from './client.js'
import { keepTypedOnce } from './typed.js'

export { pages }

const ROUTER = Symbol('tylix:router')
const DEPTH = Symbol('tylix:router-depth')

// The router, plus `current` (a shallow ref of its state) and install()
// for app.use(router).
export function createRouter(options = {}) {
  const router = createCoreRouter({
    // Vue patches the DOM on the next tick: wait for it, so a View
    // Transition sees the new page and focus lands on it.
    flush: async (update) => {
      update()
      await nextTick()
    },
    ...options,
  })
  const current = shallowRef(router.getState())
  router.subscribe((state) => {
    current.value = state
  })
  router.current = current
  router.install = (app) => {
    app.provide(ROUTER, router)
    app.component('RouterView', RouterView)
    app.component('RouterLink', Link)
    app.config.globalProperties.$router = router
    // Hydration empties the fields that were filled in before it.
    const mount = app.mount
    app.mount = (...args) => {
      const restoreTyped = keepTypedOnce()
      const root = mount(...args)
      restoreTyped()
      return root
    }
  }
  return router
}

export function useRouter() {
  const router = inject(ROUTER, null)
  if (!router) throw new Error('No Tylix router: app.use(router) with createRouter() from @tylix/router/vue.')
  return router
}

// A read-only object whose properties follow `read()`: reading one in a
// template, computed or watch tracks the router's state.
function live(read) {
  return new Proxy(
    {},
    {
      get: (_, key) => read()?.[key],
      has: (_, key) => key in (read() ?? {}),
      ownKeys: () => Reflect.ownKeys(read() ?? {}),
      getOwnPropertyDescriptor: (_, key) => {
        const value = read()?.[key]
        return value === undefined && !(key in (read() ?? {})) ? undefined : { value, enumerable: true, configurable: true }
      },
      set: () => false,
    },
  )
}

const stateOf = (router) => () => router.current.value

export function useNavigate() {
  return useRouter().navigate
}

// Reactive: params.id
export function useParams() {
  const state = stateOf(useRouter())
  return live(() => state().params)
}

// Reactive: { pathname, search, hash, href }
export function useLocation() {
  const state = stateOf(useRouter())
  return live(() => state().location)
}

// [search, setSearch]: search is reactive, setSearch({ page: 2 }) merges.
export function useSearch() {
  const router = useRouter()
  const state = stateOf(router)
  return [live(() => state().search), router.setSearch]
}

// vue-router's useRoute(), for templates moving over: path, fullPath,
// query, params, hash, meta and name (the route ID).
export function useRoute() {
  const state = stateOf(useRouter())
  return live(() => {
    const s = state()
    return { path: s.location.pathname, fullPath: s.location.href, query: s.search, params: s.params, hash: s.location.hash, meta: s.meta, name: s.route?.id ?? null }
  })
}

export function useMatches() {
  const state = stateOf(useRouter())
  return computed(() => state().matches)
}

// A computed ref of the page's `needs` results, in the shape needs() returned.
export function useRouteData() {
  const state = stateOf(useRouter())
  return computed(() => state().data)
}

// Reactive: { status: 'idle' | 'loading', to, from }
export function useNavigation() {
  const state = stateOf(useRouter())
  return live(() => state().navigation)
}

// Holds navigations while `when` (a boolean, ref or getter) is true:
//   const blocker = useBlocker(dirty)
//   <button v-if="blocker.state === 'blocked'" @click="blocker.proceed()">Leave</button>
export function useBlocker(when) {
  const router = useRouter()
  const state = stateOf(router)
  const remove = router.block((info) => (typeof when === 'function' ? when(info) : Boolean(toValue(when))))
  onBeforeUnmount(remove)
  return live(() => ({
    state: state().blocked ? 'blocked' : 'unblocked',
    location: state().blocked ? state().blocked.url : null,
    proceed: router.proceed,
    reset: router.reset,
  }))
}

export function usePrefetch() {
  return useRouter().prefetch
}

// The layouts, outermost first, each inside the one above's <RouterView />,
// and the page inside the innermost's.
// With a default slot it hands the component over instead:
//   <RouterView v-slot="{ Component }"><Transition><component :is="Component" /></Transition></RouterView>
export const RouterView = defineComponent({
  name: 'RouterView',
  setup(_, { slots }) {
    const router = useRouter()
    const depth = inject(DEPTH, 0)
    provide(DEPTH, depth + 1)
    return () => {
      const state = router.current.value
      if (!state) return null
      const View = [...(state.layouts ?? []), state.page].filter(Boolean)[depth] ?? null
      if (slots.default) return slots.default({ Component: View, route: state })
      return View ? h(View) : null
    }
  },
})

const plainClick = (event) =>
  !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey

// A real <a href>: the router takes plain clicks on it, as on any link.
//   <Link to="/posts">   <Link to="posts.$id" :params="{ id }">   <Link :to="{ to: 'posts.index', search: { page: 2 } }" replace>
// The class gets activeClass when the link points at the current page or
// one above it, exactActiveClass on that exact page (vue-router's names
// and defaults); `end` limits activeClass to the exact page.
export const Link = defineComponent({
  name: 'Link',
  props: {
    to: { type: [String, Object], required: true },
    params: Object,
    search: [Object, String],
    hash: String,
    replace: Boolean,
    transition: { type: Boolean, default: undefined },
    end: Boolean,
    activeClass: { type: String, default: 'router-link-active' },
    exactActiveClass: { type: String, default: 'router-link-exact-active' },
    prefetch: { type: String, default: 'intent' },
  },
  setup(props, { slots }) {
    const router = useRouter()
    const target = computed(() =>
      typeof props.to === 'object' && props.to !== null
        ? router.href(props.to)
        : router.href(props.to, props.params, props.search) + (props.hash ? `#${props.hash.replace(/^#/, '')}` : ''),
    )
    if (props.prefetch === 'render' && !router.server) router.prefetch(target.value)
    return () => {
      router.current.value
      const exact = router.isActive(target.value, { end: true })
      const active = props.end ? exact : router.isActive(target.value)
      return h(
        'a',
        {
          href: target.value,
          class: { [props.activeClass]: active, [props.exactActiveClass]: exact },
          'aria-current': exact ? 'page' : undefined,
          onClick: (event) => {
            if ((props.replace || props.transition !== undefined) && plainClick(event)) {
              event.preventDefault()
              router.navigate(target.value, { replace: props.replace, transition: props.transition })
            }
          },
        },
        slots.default?.({ isActive: active, isExactActive: exact }),
      )
    }
  },
})
