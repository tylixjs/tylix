// Client navigation, the classic engine (`navigation.engine: "classic"`,
// the default in 2.x): T2's, as it was before RT4. The router engine
// (runtime/navigationRouter.js over @tylix/router/native) replaces this
// file in the runtime when tylix.config asks for it. Both give page.js
// __tylixInstallNavigation() and navigateTo(), and run the swap (`commit`).

const __tylixNav = {
  installed: false,
  token: 0,
  url: '', // path and query of the page on screen
  href: '', // its whole URL: `from` of the next navigation
  prefetched: new Map(),
}

function __tylixCanTransition() {
  if (typeof document.startViewTransition !== 'function') return false
  return !(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
}

// Runs the swap, in a View Transition when the page asks for one.
async function __tylixCommit(commit, wanted) {
  if (wanted && __tylixCanTransition()) await document.startViewTransition(commit).updateCallbackDone
  else commit()
}

function __tylixInstallNavigation() {
  if (__tylixNav.installed || typeof window === 'undefined' || !window.history || !window.fetch) return
  __tylixNav.installed = true
  __tylixNav.url = location.pathname + location.search
  __tylixNav.href = location.href
  // The scroll position of each history entry is restored here, on
  // popstate. A reload, or leaving the app, goes back to the browser's own.
  if ('scrollRestoration' in history) {
    history.scrollRestoration = 'manual'
    window.addEventListener('pagehide', () => {
      history.scrollRestoration = 'auto'
    })
    window.addEventListener('pageshow', () => {
      history.scrollRestoration = 'manual'
    })
  }
  history.replaceState(Object.assign({}, history.state, { tylixScroll: window.scrollY }), '')

  document.addEventListener('click', (event) => {
    const url = __tylixLinkTarget(event.target, event)
    if (!url) return
    event.preventDefault()
    __tylixNavigate(url, { mode: 'push', trigger: 'link' })
  })

  window.addEventListener('popstate', (event) => {
    // Back to an anchor on the same page: the browser scrolls.
    if (location.pathname + location.search === __tylixNav.url) return
    const scroll = event.state && typeof event.state.tylixScroll === 'number' ? event.state.tylixScroll : 0
    __tylixNavigate(new URL(location.href), { mode: 'pop', scroll, trigger: 'back-forward' })
  })

  let hoverTimer = null
  const prefetchSoon = (event, delay) => {
    const url = __tylixLinkTarget(event.target, null)
    clearTimeout(hoverTimer)
    if (!url) return
    hoverTimer = setTimeout(() => __tylixPrefetch(url), delay)
  }
  document.addEventListener('mouseover', (event) => prefetchSoon(event, 65), { passive: true })
  document.addEventListener('touchstart', (event) => prefetchSoon(event, 0), { passive: true })
}

// The URL a click on `target` should navigate to without a reload, or
// null to leave it to the browser.
function __tylixLinkTarget(target, event) {
  if (event && (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) {
    return null
  }
  const link = target && target.closest ? target.closest('a[href]') : null
  if (!link) return null
  if ((link.target && link.target !== '_self') || link.hasAttribute('download') || link.hasAttribute('data-tylix-reload')) return null
  if ((link.getAttribute('rel') || '').split(/\s+/).includes('external')) return null
  const url = new URL(link.href, location.href)
  if (url.origin !== location.origin || (url.protocol !== 'http:' && url.protocol !== 'https:')) return null
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/_tylix/')) return null
  // A file (/report.pdf), not a page.
  if (/\.[A-Za-z0-9]+$/.test(url.pathname) && !/\.html?$/.test(url.pathname)) return null
  // An anchor on this page.
  if (url.pathname === location.pathname && url.search === location.search && url.hash) return null
  return url
}

function __tylixPrefetch(url) {
  const key = url.pathname + url.search
  const found = __tylixNav.prefetched.get(key)
  if (found && Date.now() - found.at < 15000) return
  const promise = __tylixFetchPage(url.href)
  promise.catch(() => __tylixNav.prefetched.delete(key))
  __tylixNav.prefetched.set(key, { at: Date.now(), promise })
  __tylixReport({ type: 'prefetch', url: url.href })
}

// `tylix:beforenavigate` (cancelable, except for back and forward, where
// the address already changed) and `tylix:navigate`, on window. Returns
// false when a listener cancelled.
function __tylixEmit(name, detail, cancelable) {
  return window.dispatchEvent(new CustomEvent(name, { detail, cancelable }))
}

// Moves to `url`. `mode`: 'push' (a link), 'replace' (navigateTo with
// replace) or 'pop' (back/forward: the address already changed).
async function __tylixNavigate(url, { mode, scroll = 0, trigger }) {
  // For back/forward the address already shows the next page.
  const from = __tylixNav.href
  const detail = { url: url.href, from, trigger }
  if (!__tylixEmit('tylix:beforenavigate', detail, mode !== 'pop')) {
    __tylixReport({ type: 'cancelled', url: url.href, trigger })
    return
  }
  const token = ++__tylixNav.token
  const current = () => token === __tylixNav.token
  const startedAt = Date.now()
  // A normal load instead: for back/forward the entry is already there.
  const reload = (href, reason) => {
    __tylixReport({ type: 'reload', url: href, reason, trigger })
    if (mode === 'push') location.assign(href)
    else location.replace(href)
  }
  if (mode === 'push') history.replaceState(Object.assign({}, history.state, { tylixScroll: window.scrollY }), '')

  const key = url.pathname + url.search
  const prefetched = __tylixNav.prefetched.get(key)
  __tylixNav.prefetched.delete(key)
  const usedPrefetch = Boolean(prefetched && Date.now() - prefetched.at < 15000)
  __tylixRequestStart()
  let fetched
  try {
    fetched = usedPrefetch ? await prefetched.promise : await __tylixFetchPage(url.href)
  } catch {
    fetched = null
  } finally {
    __tylixRequestEnd()
  }
  if (!current()) return
  const page = __tylixReadPage(fetched)
  if (page.reason) {
    reload(url.href, page.reason)
    return
  }

  const def = __tylixRunPageScript(page.script)
  if (!def) {
    reload(url.href, 'its page script did not run')
    return
  }
  // A page with a `permissions` block may send the user to /login or show
  // the forbidden screen: that is done by a normal load.
  if (def.permissions.length && def.enforced) {
    reload(url.href, 'it has a permissions block')
    return
  }

  const finalUrl = new URL(fetched.url, location.href)
  finalUrl.hash = url.hash
  if (mode === 'push') history.pushState({ tylixScroll: 0 }, '', finalUrl.href)
  else if (mode === 'replace') history.replaceState(Object.assign({}, history.state, { tylixScroll: 0 }), '', finalUrl.href)
  __tylixNav.url = finalUrl.pathname + finalUrl.search

  const swap = () => __tylixSwapHead(page)

  // As soon as the new page is in place, before its onMount (which may
  // wait for data), so the old scroll position never shows on it.
  const scrollIntoPlace = () => {
    __tylixNav.href = location.href
    const target = url.hash ? document.getElementById(decodeURIComponent(url.hash.slice(1))) : null
    if (target) target.scrollIntoView()
    else window.scrollTo(0, scroll)
  }

  let shown = false
  try {
    shown = await __tylixShowPage(def, { current, swap, shown: scrollIntoPlace, commit: __tylixCommit })
  } catch (err) {
    console.error('Tylix: the page failed to mount, reloading:', err)
    // The address already shows the new page.
    __tylixReport({ type: 'reload', url: finalUrl.href, reason: `it failed to mount: ${err && err.message}`, trigger })
    location.replace(finalUrl.href)
    return
  }
  if (!shown || !current()) return
  // The page may have set its own title in onMount.
  __tylixAnnounce(document.title || page.title)
  __tylixReport({ type: 'navigate', url: location.href, from, trigger, ms: Date.now() - startedAt, prefetched: usedPrefetch, route: def.route, layouts: def.route ? def.route.layouts : undefined })
  __tylixEmit('tylix:navigate', { url: location.href, from, trigger }, false)
}

// Screen readers hear the new page's title, as they would on a load.
function __tylixAnnounce(title) {
  let region = document.getElementById('tylix-route-announcer')
  if (!region) {
    region = document.createElement('div')
    region.id = 'tylix-route-announcer'
    region.setAttribute('aria-live', 'assertive')
    region.setAttribute('aria-atomic', 'true')
    region.style.cssText =
      'position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0'
    document.body.appendChild(region)
  }
  region.textContent = title
}

// For a page's own code: navigate as a link click would. `replace`
// replaces the current history entry instead of adding one.
export function navigateTo(href, options = {}) {
  // A route ID, or { to, params, search, hash, replace } (runtime/routes.js).
  if (href && typeof href === 'object') options = { ...href, ...options }
  const url = new URL(__tylixTarget(href), location.href)
  // render() in @tylix/cli/testing records navigations instead.
  if (typeof window.__tylixTestNavigate === 'function') {
    window.__tylixTestNavigate(url.href, options)
    return
  }
  if (!__tylixNav.installed || url.origin !== location.origin) {
    if (options.replace) location.replace(url.href)
    else location.assign(url.href)
    return
  }
  __tylixNavigate(url, { mode: options.replace ? 'replace' : 'push', trigger: 'code' })
}
