// Client navigation, the router engine (`navigation.engine: "router"` in
// tylix.config). @tylix/router/native (inlined before this file as
// __tylixRouterNative) runs the navigation: links, history, prefetch,
// guards, events, scroll, focus and the title announcement. This file
// renders .tyx pages for it, the same way the classic engine
// (runtime/navigationClassic.js) does.
//
// Pages also get a `router` global (in templates too):
//   router.navigate('/posts/7', { replace, transition })  -> { status }
//   router.navigate({ to: 'posts.$id', params: { id: 7 }, search })  a route ID
//   router.back(), router.forward(), router.go(n), router.prefetch(href)
//   router.block(() => this.dirty)   a leave guard; returns its remover,
//                                    so `onMount { return router.block(...) }`
//   router.state                     { status: 'idle' | 'loading', to, from }

const __tylixRouterState = reactive({ status: 'idle', to: null, from: null })

const __tylixNavigator = __tylixRouterNative.createNavigator({
  // With `ssr`, a navigation also asks /_tylix/nav for the page's data
  // (contract/pages/navigation-data.md), rendered on the server for this
  // visitor while the page itself downloads. A hover prefetch doesn't (a
  // hover shouldn't run the page's loads), so a navigation that uses the
  // prefetched page asks for the data when the link is clicked.
  fetch(href, options) {
    const page = __tylixFetchPage(href, options.signal)
    if (!__tylixServerRendered || options.prefetch) return page
    return __tylixWithNavData(page, href, options.signal)
  },
  reuse(prefetched, href, options) {
    return __tylixServerRendered ? __tylixWithNavData(prefetched, href, options.signal) : prefetched
  },
  async prepare(fetched, url, again) {
    // Down for maintenance: the engine asks listeners first (navigateerror).
    if (fetched.status === 503) {
      return { reason: 'the server is down for maintenance (HTTP 503)', status: 503, retryAfter: fetched.retryAfter }
    }
    // The server checked the page's `permissions` block (contract/pages/
    // guards.md). Not signed in: to the login page, after one refresh (an
    // expired access token answers 401 too). Not allowed: the forbidden
    // screen, at the page's address.
    const guard = fetched.guard
    if (guard && guard.guard === 'login') {
      if (!again && (await __tylixRefreshSession())) {
        return this.prepare(await __tylixFetchPage(url.href), url, true)
      }
      return { redirect: guard.redirect || '/login?next=' + encodeURIComponent(url.pathname + url.search), devtools: { guard: 'login' } }
    }
    if (guard && guard.guard === 'forbidden') {
      const required = Array.isArray(guard.required) ? guard.required : []
      const page = { title: 'You don’t have access to this page', style: null, description: null }
      return {
        url: fetched.url,
        title: page.title,
        outcome: 'blocked',
        reason: 'forbidden',
        devtools: { guard: 'forbidden', required },
        show: (nav) => __tylixShowForbiddenPage(required, { commit: nav.commit, shown: nav.shown, swap: () => __tylixSwapHead(page) }),
      }
    }
    const page = __tylixReadPage(fetched)
    if (page.reason) return page
    const def = await __tylixRunPageScript(page)
    if (!def) return { reason: 'its page script did not run' }
    // The page's GET calls are answered from /_tylix/nav's loads.
    const nav = fetched.nav
    if (nav && nav.page === def.name && Array.isArray(nav.loads) && nav.loads.length) __tylixServeLoads(nav.loads)
    // A page with a `permissions` block was checked by the server before it
    // answered; the page checks again in the browser as it mounts.
    return {
      url: fetched.url,
      title: page.title,
      // For the devtools: the route, its layouts, and the server's check.
      devtools: { route: def.route, layouts: def.route ? def.route.layouts : undefined, guard: def.permissions.length && def.enforced ? 'allowed' : undefined },
      show: (nav) =>
        __tylixShowPage(def, {
          current: nav.current,
          commit: nav.commit,
          shown: nav.shown,
          swap: () => __tylixSwapHead(page),
        }),
    }
  },
  report: __tylixReport,
  start: __tylixRequestStart,
  end: __tylixRequestEnd,
  // Templates reading router.state update once, after all three fields.
  setState: (next) => batch(() => Object.assign(__tylixRouterState, next)),
})

// The page's data from /_tylix/nav (null when the server has none for it:
// the page then loads its own), added to the fetched page as `nav`.
function __tylixWithNavData(page, href, signal) {
  const url = new URL(href, location.href)
  const data = fetch('/_tylix/nav?url=' + encodeURIComponent(url.pathname + url.search), {
    credentials: 'same-origin',
    signal,
    headers: { Accept: 'application/json' },
  })
    .then((res) => (res.status === 200 ? res.json() : null))
    .catch(() => null)
  return Promise.all([page, data]).then(([fetched, nav]) => Object.assign(fetched, { nav }))
}

// POST /api/auth/refresh (the auth routes of `tylix make:auth`): true
// when the session was renewed.
function __tylixRefreshSession() {
  return fetch('/api/auth/refresh', { method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json' } })
    .then((res) => res.text().then(() => res.ok))
    .catch(() => false)
}

function __tylixInstallNavigation(def) {
  __tylixNavigator.install({ viewport: def.prefetch !== 'hover' })
}

const __tylixRouter = {
  get state() {
    return __tylixRouterState
  },
  navigate(to, options) {
    return navigateTo(to, options)
  },
  back: __tylixNavigator.back,
  forward: __tylixNavigator.forward,
  go: __tylixNavigator.go,
  prefetch: __tylixNavigator.prefetch,
  block: __tylixNavigator.block,
}
// A property of window, not a declaration, so an app's own `router` still
// works.
if (typeof window !== 'undefined' && !('router' in window)) window.router = __tylixRouter
var __tylixRouterHelpers = { router: __tylixRouter }

// For a page's own code: navigate as a link click would. `replace`
// replaces the current history entry instead of adding one. Resolves to
// { status, url } (see @tylix/router/native).
export function navigateTo(href, options = {}) {
  // A route ID, or { to, params, search, hash, replace } (runtime/routes.js).
  if (href && typeof href === 'object') options = { ...href, ...options }
  href = __tylixTarget(href)
  // render() in @tylix/cli/testing records navigations instead.
  if (typeof window.__tylixTestNavigate === 'function') {
    const url = new URL(href, location.href)
    window.__tylixTestNavigate(url.href, options)
    return Promise.resolve({ status: 'completed', url: url.href })
  }
  return __tylixNavigator.navigate(href, options)
}
