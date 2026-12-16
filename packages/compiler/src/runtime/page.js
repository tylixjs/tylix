// Mounting pages, and moving between them without reloading.
//
// Every page's script ends in __tylixPage({ ... }): a description of the
// page (how to create its instance, register its own components, render
// it, mount its layout). On a normal load it mounts once the document is
// parsed. With client navigation on (`navigation: 'client'` in
// tylix.config), a click on a link to another page of the app fetches
// that page, runs its script to get its description, waits for its data
// (`needs`, `prefetch`) while the current page stays on screen, then swaps
// the page: the old page and its components are destroyed (onDestroy
// runs), a layout both pages share stays mounted, capabilities keep their
// state, and the address bar, title and scroll position follow.
//
// A link falls back to a normal load when the next document is not a
// Tylix page built from the same runtime and app files (a deploy happened,
// a React page, a file), when it uses other stylesheets, or when anything
// fails.
//
// window gets `tylix:beforenavigate` (cancel it to stay, e.g. with unsaved
// changes) and `tylix:navigate` (the new page is up: analytics). With
// `viewTransitions`, the swap runs in document.startViewTransition().

let __tylixCurrent = null
let __tylixCapture = null

const __tylixNav = {
  installed: false,
  token: 0,
  url: '', // path and query of the page on screen
  href: '', // its whole URL: `from` of the next navigation
  prefetched: new Map(),
}

export function __tylixPage(def) {
  // Rendering on the server (ssr/environment.js).
  if (typeof window !== 'undefined' && window.__TYLIX_SERVER_CAPTURE__) {
    window.__TYLIX_SERVER_CAPTURE__(def)
    return
  }
  if (__tylixCapture) {
    __tylixCapture(def)
    return
  }
  const start = () => {
    __tylixShowPage(def, null).catch((err) => console.error('Tylix: the page failed to mount:', err))
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start)
  else start()
}

// Mounts def. `nav` is null on a normal load; during a navigation it is
// { current() } (false once a newer navigation started), { swap() }, which
// updates the title and styles right before the DOM changes, and
// { shown() }, called once the page is in the DOM, before its onMount.
async function __tylixShowPage(def, nav) {
  const ssr = nav ? null : __tylixTakeSsr(def)
  if (ssr) return __tylixShowServerPage(def, ssr)
  const instance = def.create()
  const components = __tylixComponents(def)
  if (!nav && def.loading) def.loading(document)

  // If __ready() rejects (a failed needs/prefetch call), log it and keep
  // going so the page still renders, instead of showing a blank screen.
  if (typeof instance.__ready === 'function') {
    try {
      await instance.__ready()
    } catch (err) {
      console.error('ready failed:', err)
    }
  }
  if (def.permissions.length && !(await __tylixPagePermitted(def.permissions, def.enforced))) {
    destroyInstance(instance)
    return false
  }
  if (nav && !nav.current()) {
    destroyInstance(instance)
    return false
  }
  if (def.required && __tylixRequiredFailed(instance, nav)) {
    destroyInstance(instance)
    return false
  }

  let disposePage = null
  const pageRoot = createRoot((dispose) => {
    disposePage = dispose
    return def.render(document, instance, components)
  })

  const app = document.getElementById('app')
  const previous = __tylixCurrent
  // A layout with the same source as the one on screen stays; another one
  // is mounted (its needs awaited) before anything on screen changes.
  let layout = null
  let newLayout = false
  if (def.layout) {
    if (previous && previous.layout && previous.layout.key === def.layout.key) {
      layout = previous.layout
    } else {
      layout = await __tylixMountLayout(def.layout, components)
      newLayout = true
      if (nav && !nav.current()) {
        layout.dispose()
        disposePage()
        destroyInstance(instance)
        return false
      }
    }
  }

  // Everything that changes the screen, in one synchronous step (a View
  // Transition animates between before and after it).
  const commit = () => {
    if (nav) nav.swap()
    if (layout && !newLayout) {
      __tylixLeave(previous, false)
      layout.slot.replaceChildren(pageRoot)
    } else {
      if (layout) layout.slot.appendChild(pageRoot)
      if (previous) __tylixLeave(previous, true)
      app.replaceChildren(layout ? layout.node : pageRoot)
    }
    __tylixCurrent = { instance, disposePage, layout, disposeHead: __tylixMountHead(def, instance), headTags: Boolean(def.head) }
    if (nav) nav.shown()
  }
  if (nav && def.viewTransitions && __tylixCanTransition()) {
    await document.startViewTransition(commit).updateCallbackDone
  } else {
    commit()
  }

  if (newLayout && typeof layout.instance.__onMount === 'function') {
    try {
      keepMountCleanup(layout.instance, await layout.instance.__onMount())
    } catch (err) {
      console.error('layout onMount failed:', err)
      if (typeof devReport === 'function') devReport(err, 'layout onMount failed')
    }
  }
  if (def.navigation) __tylixInstallNavigation()
  if (typeof instance.__onMount === 'function') {
    try {
      keepMountCleanup(instance, await instance.__onMount())
    } catch (err) {
      console.error('onMount failed:', err)
      if (typeof devReport === 'function') devReport(err, 'onMount failed')
    }
  }
  return true
}

function __tylixCanTransition() {
  if (typeof document.startViewTransition !== 'function') return false
  return !(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
}

function __tylixComponents(def) {
  const components = {}
  if (typeof __tylixSharedComponents === 'function') __tylixSharedComponents(components)
  def.components(components)
  return components
}

async function __tylixMountLayout(layoutDef, components) {
  const instance = layoutDef.create()
  if (typeof instance.__ready === 'function') {
    try {
      await instance.__ready()
    } catch (err) {
      console.error('layout ready failed:', err)
    }
  }
  return __tylixRenderLayout(layoutDef, instance, components)
}

function __tylixRenderLayout(layoutDef, instance, components) {
  let dispose = null
  const node = createRoot((d) => {
    dispose = d
    return layoutDef.render(document, instance, components)
  })
  const slot = __tylixFindSlot(node)
  if (!slot) throw new Error('_layout.tyx is missing a data-tylix-slot element')
  // A fragment empties when it is inserted; keep its first element.
  const root = __tylixRootNodes(node)
  return {
    key: layoutDef.key,
    instance,
    slot,
    node,
    dispose() {
      dispose()
      destroyInstance(instance)
      if (Array.isArray(root)) root.forEach((n) => n.remove())
    },
  }
}

// The page and its layout, rendered in one synchronous step, the same way
// on the server (its second pass) and in the browser adopting the
// server's nodes, so both create the same nodes in the same order.
// ---- required loads ----
//
// A `required` load that answered 4xx/5xx (loadFailure in reactive.js):
// the server answers such a page with the app's error page for that
// status (ssr/environment.js). In the browser: a 404 or 410 goes to the
// not-found page; after a client navigation, any other status loads the
// URL again, so the server answers it; on a first load the page renders,
// and can show the load's error itself. True when the page goes away.
function __tylixRequiredFailed(instance, nav) {
  const failed = loadFailure(instance)
  if (!failed) return false
  console.warn('Tylix: load ' + failed.name + ' answered ' + failed.status + ': ' + failed.message)
  if (failed.status === 404 || failed.status === 410) {
    notFound()
    return true
  }
  if (nav) {
    location.replace(location.href)
    return true
  }
  return false
}

// ---- title and head ----
//
// A title with {{ }} parts and the `head` section's tags
// (codegen/generateHead.js): set when the page renders and kept up to
// date until it goes. The tags go between <!--$h--> and <!--/$h--> in
// <head>, replacing what is there: the document's fixed tags, the
// server's render, the last page's. Returns what ends it, or null.
function __tylixHeadRegion() {
  const head = document.head
  let start = null
  let end = null
  for (let n = head.firstChild; n; n = n.nextSibling) {
    if (n.nodeType !== 8) continue
    if (n.data === '$h') start = n
    else if (n.data === '/$h') end = n
  }
  if (!start || !end || start.parentNode !== end.parentNode) {
    start = document.createComment('$h')
    end = document.createComment('/$h')
    head.appendChild(start)
    head.appendChild(end)
  }
  return { start, end }
}

function __tylixClearHead(region) {
  while (region.start.nextSibling && region.start.nextSibling !== region.end) region.start.nextSibling.remove()
}

function __tylixMountHead(def, instance) {
  if (!def.title && !def.head) return null
  let dispose = null
  createRoot((d) => {
    dispose = d
    if (def.title) {
      effect(() => {
        document.title = def.title(instance)
      })
    }
    if (def.head) {
      const region = __tylixHeadRegion()
      __tylixClearHead(region)
      region.end.parentNode.insertBefore(def.head(document, instance), region.end)
    }
  })
  return dispose
}

// The page goes: its head tags too (the next page may have none).
function __tylixUnmountHead(current) {
  if (!current || !current.disposeHead) return
  try {
    current.disposeHead()
    if (current.headTags) __tylixClearHead(__tylixHeadRegion())
  } catch (err) {
    console.error('Tylix: removing the head tags failed:', err)
  }
}

function __tylixBuild(def, instance, components) {
  let disposePage = null
  const pageRoot = createRoot((dispose) => {
    disposePage = dispose
    return def.render(document, instance, components)
  })
  const layout = def.layout ? __tylixRenderLayout(def.layout, def.layout.create(), components) : null
  return { instance, pageRoot, disposePage, layout }
}

function __tylixPlace(app, built) {
  if (built.layout) built.layout.slot.appendChild(built.pageRoot)
  app.appendChild(built.layout ? built.layout.node : built.pageRoot)
}

function __tylixDiscard(built) {
  try {
    built.disposePage()
    destroyInstance(built.instance)
    if (built.layout) built.layout.dispose()
  } catch (err) {
    console.error('Tylix: discarding a render failed:', err)
  }
}

// A page the server rendered: restore what it loaded, adopt its nodes
// (runtime/hydrate.js), then go on as after any first render: init, needs,
// onMount.
async function __tylixShowServerPage(def, ssr) {
  const states = {}
  for (const name of Object.keys(ssr.states || {})) states[name] = __tylixDecode(ssr.states[name])
  __tylixRestoreCapabilities(states)
  __tylixServeLoads(ssr.loads)
  const components = __tylixComponents(def)
  const app = document.getElementById('app')

  let built = null
  // Persisted state is read back at mount: the server rendered the
  // initial value (persistOf in reactive.js).
  __tylixPersistLater = true
  let instance
  try {
    instance = def.create()
  } finally {
    __tylixPersistLater = false
  }
  // {{#await}} blocks start from the server's results, and lazy components
  // find their own nodes' order (runtime/reactive.js).
  __tylixAwaitRecords = __tylixAwaitResults(ssr)
  __tylixIslandOrders = new Map(Object.entries(ssr.islands || {}))
  // Kept for lazy components adopted later; only read while adopting.
  __tylixTryFailed = new Map(Object.entries(ssr.failed || {}))
  __tylixResetIds()
  const problem = __tylixHydrate(app, ssr.order, () => {
    built = __tylixBuild(def, instance, components)
    __tylixPlace(app, built)
  })
  if (problem) {
    if (ssr.warn) console.warn('Tylix: the page was rendered again in the browser: ' + problem + '.')
    if (built) __tylixDiscard(built)
    else destroyInstance(instance)
    instance = def.create()
    __tylixResetIds()
    // Rendered from scratch: lazy components wait to be seen again.
    __tylixIslandOrders = null
    __tylixTryFailed = null
    built = __tylixBuild(def, instance, components)
    if (built.layout) built.layout.slot.appendChild(built.pageRoot)
    app.replaceChildren(built.layout ? built.layout.node : built.pageRoot)
  }
  __tylixAwaitRecords = null
  __tylixIslandOrders = null
  __tylixReport({ type: 'hydrate', url: location.href, page: def.name, adopted: !problem, reason: problem || undefined })
  __tylixCurrent = {
    instance,
    disposePage: built.disposePage,
    layout: built.layout,
    disposeHead: __tylixMountHead(def, instance),
    headTags: Boolean(def.head),
  }
  __tylixStartDeferredInits()

  const layout = built.layout
  if (typeof instance.__ready === 'function') {
    try {
      await instance.__ready()
    } catch (err) {
      console.error('ready failed:', err)
    }
  }
  if (layout && typeof layout.instance.__ready === 'function') {
    try {
      await layout.instance.__ready()
    } catch (err) {
      console.error('layout ready failed:', err)
    }
  }
  if (layout && typeof layout.instance.__onMount === 'function') {
    try {
      keepMountCleanup(layout.instance, await layout.instance.__onMount())
    } catch (err) {
      console.error('layout onMount failed:', err)
      if (typeof devReport === 'function') devReport(err, 'layout onMount failed')
    }
  }
  if (def.navigation) __tylixInstallNavigation()
  if (typeof instance.__onMount === 'function') {
    try {
      keepMountCleanup(instance, await instance.__onMount())
    } catch (err) {
      console.error('onMount failed:', err)
      if (typeof devReport === 'function') devReport(err, 'onMount failed')
    }
  }
  return true
}

// The page goes away: its effects stop, its components and the page
// itself run onDestroy. `layoutToo` when the next page has another layout.
function __tylixLeave(previous, layoutToo) {
  __tylixUnmountHead(previous)
  try {
    previous.disposePage()
    destroyInstance(previous.instance)
    if (layoutToo && previous.layout) previous.layout.dispose()
  } catch (err) {
    console.error('Tylix: leaving the page failed:', err)
  }
}

// ---- client navigation ----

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

function __tylixFetchPage(href) {
  return fetch(href, {
    credentials: 'same-origin',
    // The server then skips rendering the page itself (ssr): this page
    // renders here.
    headers: { Accept: 'text/html', 'X-Tylix-Navigation': '1' },
  }).then(async (res) => {
    // A 404 or an error answered as JSON (servers send pages only to
    // navigations) is not text/html: the caller then loads it normally.
    const type = res.headers.get('content-type') || ''
    return {
      url: res.url || href,
      status: res.status,
      type,
      html: type.includes('text/html') ? await res.text() : null,
    }
  })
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

// Reads a fetched page: its script, title and styles, or { reason } when
// it can't be shown without a reload.
function __tylixReadPage(fetched) {
  if (!fetched) return { reason: 'the request failed' }
  if (fetched.html === null) {
    return { reason: `the answer is not a page (HTTP ${fetched.status}, ${fetched.type || 'no content type'})` }
  }
  const next = new DOMParser().parseFromString(fetched.html, 'text/html')
  const asset = (doc, name) => {
    const el = doc.querySelector(`script[data-tylix-asset="${name}"]`)
    return el ? el.getAttribute('src') : null
  }
  if (!next.querySelector('script[data-tylix-page]')) return { reason: 'the answer is not a Tylix page' }
  for (const name of ['runtime', 'app']) {
    const here = asset(document, name)
    if (!here || here !== asset(next, name)) {
      return { reason: `it loads another ${name} file (${asset(next, name) || 'none'}): the app changed since this page loaded` }
    }
  }
  const sheets = (doc) =>
    Array.from(doc.querySelectorAll('link[rel="stylesheet"]'), (l) => l.getAttribute('href')).join('\n')
  if (sheets(next) !== sheets(document)) return { reason: 'it uses other stylesheets' }
  const style = next.querySelector('style[data-tylix-style]')
  const description = next.querySelector('meta[name="description"]')
  return {
    script: next.querySelector('script[data-tylix-page]').textContent,
    title: next.title,
    style: style ? style.textContent : null,
    description: description ? description.getAttribute('content') : null,
  }
}

// Tells the devtools (the Navigation section of the Tylix panel).
function __tylixReport(event) {
  const hook = typeof __tylixHook === 'function' ? __tylixHook() : undefined
  if (hook && typeof hook.navigation === 'function') {
    try {
      hook.navigation(Object.assign({ at: Date.now() }, event))
    } catch (err) {}
  }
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

  // Running the script registers the page instead of mounting it.
  let def = null
  __tylixCapture = (d) => {
    def = d
  }
  try {
    const script = document.createElement('script')
    script.textContent = page.script
    document.body.appendChild(script)
    script.remove()
  } finally {
    __tylixCapture = null
  }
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

  const swap = () => {
    document.title = page.title
    const style = document.querySelector('style[data-tylix-style]')
    if (page.style !== null) {
      if (style) style.textContent = page.style
      else {
        const el = document.createElement('style')
        el.setAttribute('data-tylix-style', '')
        el.textContent = page.style
        document.head.appendChild(el)
      }
    } else if (style) style.remove()
    if (page.description !== null) {
      const meta = document.querySelector('meta[name="description"]')
      if (meta) meta.setAttribute('content', page.description)
    }
  }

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
    shown = await __tylixShowPage(def, { current, swap, shown: scrollIntoPlace })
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
  __tylixReport({ type: 'navigate', url: location.href, from, trigger, ms: Date.now() - startedAt, prefetched: usedPrefetch })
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
  const url = new URL(href, location.href)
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
