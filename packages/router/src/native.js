// @tylix/router/native: client navigation for pages a server renders.
//
// Moved out of the .tyx runtime (its T2 navigation, packages/compiler
// runtime/page.js) so every Tylix surface can share one engine. It owns
// what a navigation does around the page swap; the host renders.
// Specifically:
// - Which clicks it takes over: same-origin links, not files, not /api/ or
//   /_tylix/, not modified clicks, not target, download, rel="external" or
//   data-tylix-reload.
// - The history entry: its scroll position and its place in history, for
//   back and forward.
// - Prefetch on hover and touch, and of links that stay in view
//   (install({ viewport: true })).
// - Superseding: a newer navigation wins, and the older one's request is
//   aborted.
// - Leave guards (block()), `tylix:beforenavigate`, `tylix:navigate`,
//   `tylix:navigateerror` (cancelable when the request failed: offline,
//   503) and `tylix:updateavailable` (another build: a full load follows).
// - The View Transition (skipped with reduced motion).
// - Scroll restoration, focus, and the announcement of the new title.
//
// The host gives:
//   fetch(href, { signal, prefetch })  the next page, as the host reads
//                            it (prefetch: a hover, not a navigation)
//   reuse(prefetched, href, { signal })  optional: a navigation's answer
//                            built on its hover's fetch(..., { prefetch })
//                            promise, for a host whose prefetch leaves out
//                            what a navigation needs. Default: used as is.
//   prepare(fetched, url)    { reason } to load the URL normally instead
//                            (plus update: true for another build, or
//                            status and retryAfter for an HTTP failure),
//                            or { redirect } to go there instead (a
//                            guard's login page). May return a promise.
//                            Or { url, title, show(nav), outcome? }. show() mounts
//                            the page and resolves true once it is up.
//                            nav = { current(), commit(update, transition),
//                            shown(container) }
//   report(event)            optional: devtools entries; a prepared page's
//                            `devtools` ({ route, layouts, guard }) is
//                            added to its navigate (or redirect) entry
//   start(), end()           optional: around the request (loading bar)
//   setState(state)          optional: { status, to, from } changed
//   blocked(info)            optional: a guard held a navigation; info is
//                            { url, from, trigger, retry() }
//
// No imports, and no names outside createNavigator: the .tyx runtime
// inlines this file into its own script.
//
// Every navigation resolves to { status, url }, and the status is one of
// NAVIGATION_STATUSES:
// - completed, or redirected when the server answered for another URL;
// - cancelled (a `tylix:beforenavigate` listener) or blocked (a guard);
// - superseded (a newer navigation started);
// - failed (the page threw while mounting, or did not show, or a
//   `tylix:navigateerror` listener handled a failed request);
// - reloaded (the URL was handed to a normal load: another build, not a
//   Tylix page, a failed request).

export const NAVIGATION_STATUSES = ['completed', 'redirected', 'cancelled', 'blocked', 'superseded', 'failed', 'reloaded']

export function createNavigator(host) {
  const win = window
  const doc = document
  const loc = win.location
  const hist = win.history
  const PREFETCH_MS = 15000
  const PREFETCH_MAX = 20
  // Links in view: fetched two at a time once they stayed there a moment,
  // at most VIEW_MAX per page, and kept longer than a hover's, since the
  // click comes later.
  const VIEW_MS = 60000
  const VIEW_DELAY = 200
  const VIEW_MAX = 10
  let watchLinks = null
  const prefetched = new Map()
  const blockers = new Set()
  const state = { status: 'idle', to: null, from: null }
  let installed = false
  let token = 0
  let active = null // the AbortController of the navigation in progress
  let index = 0 // this entry's place in history
  let skipPops = 0 // popstates caused by putting the address back
  let forcePop = false // the next popstate passes the guards (retry())
  let onScreen = '' // path and query of the page on screen
  let onScreenHref = '' // its whole URL: `from` of the next navigation

  const report = (event) => host.report && host.report(event)
  const emit = (name, detail, cancelable) => win.dispatchEvent(new CustomEvent(name, { detail, cancelable }))
  const keep = (extra) => hist.replaceState(Object.assign({}, hist.state, extra), '')
  const setState = (status, to, from) => {
    state.status = status
    state.to = to
    state.from = from
    if (host.setState) host.setState(state)
  }

  function install({ viewport = false } = {}) {
    if (installed || !hist || !win.fetch) return
    installed = true
    onScreen = loc.pathname + loc.search
    onScreenHref = loc.href
    // The scroll position of each entry is restored here, on popstate. A
    // reload, or leaving the app, goes back to the browser's own.
    if ('scrollRestoration' in hist) {
      hist.scrollRestoration = 'manual'
      win.addEventListener('pagehide', () => {
        hist.scrollRestoration = 'auto'
      })
      win.addEventListener('pageshow', () => {
        hist.scrollRestoration = 'manual'
      })
    }
    const entry = hist.state || {}
    index = typeof entry.tylixIndex === 'number' ? entry.tylixIndex : 0
    keep({ tylixScroll: win.scrollY, tylixIndex: index })

    doc.addEventListener('click', (event) => {
      const url = linkTarget(event.target, event)
      if (!url) return
      event.preventDefault()
      run(url, { mode: 'push', trigger: 'link' })
    })

    win.addEventListener('popstate', (event) => {
      if (skipPops) {
        skipPops--
        return
      }
      const entry = event.state || {}
      const to = typeof entry.tylixIndex === 'number' ? entry.tylixIndex : null
      // Back to an anchor on the same page: the browser scrolls.
      if (loc.pathname + loc.search === onScreen) {
        if (to !== null) index = to
        return
      }
      const force = forcePop
      forcePop = false
      const scroll = typeof entry.tylixScroll === 'number' ? entry.tylixScroll : 0
      run(new URL(loc.href), { mode: 'pop', scroll, trigger: 'back-forward', to, force })
    })

    // Closing the tab or leaving the app while a guard holds the page.
    win.addEventListener('beforeunload', (event) => {
      if (guarded({ url: null, from: loc.href, trigger: 'unload' })) {
        event.preventDefault()
        event.returnValue = ''
      }
    })

    let hoverTimer = null
    const prefetchSoon = (event, delay) => {
      const url = linkTarget(event.target, null)
      clearTimeout(hoverTimer)
      if (!url || frugal()) return
      hoverTimer = setTimeout(() => prefetch(url), delay)
    }
    doc.addEventListener('mouseover', (event) => prefetchSoon(event, 65), { passive: true })
    doc.addEventListener('touchstart', (event) => prefetchSoon(event, 0), { passive: true })
    if (viewport && 'IntersectionObserver' in win) prefetchInView()
  }

  function prefetchInView() {
    const waiting = new Map() // link in view -> its timer
    let seen = new WeakSet()
    let queue = []
    let running = 0
    let left = VIEW_MAX
    const next = () => {
      // Not while a navigation runs: it needs the connection more.
      while (running < 2 && left > 0 && queue.length && !active && !frugal()) {
        const url = queue.shift()
        if (fresh(prefetched.get(url.pathname + url.search))) continue
        running++
        left--
        const done = () => {
          running--
          next()
        }
        prefetch(url, true).then(done, done)
      }
    }
    const observer = new win.IntersectionObserver((entries) => {
      for (const { target, isIntersecting } of entries) {
        clearTimeout(waiting.get(target))
        waiting.delete(target)
        if (!isIntersecting) continue
        waiting.set(target, setTimeout(() => {
          waiting.delete(target)
          observer.unobserve(target)
          const url = linkTarget(target, null)
          if (!url || url.pathname + url.search === loc.pathname + loc.search) return
          queue.push(url)
          next()
        }, VIEW_DELAY))
      }
    })
    const find = () => {
      if (frugal()) return
      for (const link of doc.querySelectorAll('a[href]')) {
        if (seen.has(link)) continue
        seen.add(link)
        observer.observe(link)
      }
    }
    // Again a moment after a navigation, and when scrolling pauses, for
    // links a page added since.
    let timer = null
    const soon = () => {
      clearTimeout(timer)
      timer = setTimeout(find, VIEW_DELAY)
    }
    win.addEventListener('scroll', soon, { passive: true })
    watchLinks = () => {
      observer.disconnect()
      for (const pending of waiting.values()) clearTimeout(pending)
      waiting.clear()
      seen = new WeakSet()
      queue = []
      left = VIEW_MAX
      setTimeout(find, 0) // the links there already
      soon()
    }
    watchLinks()
  }

  // The URL a click on `target` should navigate to in place, or null to
  // leave it to the browser.
  function linkTarget(target, event) {
    if (event && (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) {
      return null
    }
    const link = target && target.closest ? target.closest('a[href]') : null
    if (!link) return null
    if ((link.target && link.target !== '_self') || link.hasAttribute('download') || link.hasAttribute('data-tylix-reload')) return null
    if ((link.getAttribute('rel') || '').split(/\s+/).includes('external')) return null
    const url = new URL(link.href, loc.href)
    return inApp(url) ? url : null
  }

  function inApp(url) {
    if (url.origin !== loc.origin || (url.protocol !== 'http:' && url.protocol !== 'https:')) return false
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/_tylix/')) return false
    // A file (/report.pdf), not a page.
    if (/\.[A-Za-z0-9]+$/.test(url.pathname) && !/\.html?$/.test(url.pathname)) return false
    // An anchor on this page.
    return !(url.pathname === loc.pathname && url.search === loc.search && url.hash)
  }

  // One request per URL while it is fresh, and at most PREFETCH_MAX kept:
  // the oldest goes first.
  function prefetch(url, inView = false) {
    const key = url.pathname + url.search
    const found = prefetched.get(key)
    if (fresh(found)) return found.promise
    prefetched.delete(key)
    for (const [old, entry] of prefetched) {
      if (prefetched.size < PREFETCH_MAX && fresh(entry)) break
      prefetched.delete(old)
    }
    const promise = host.fetch(url.href, { prefetch: true })
    const entry = { at: Date.now(), ms: inView ? VIEW_MS : PREFETCH_MS, promise }
    promise.then(
      // A sign-in or a permission changes a guard's answer: not kept long.
      (fetched) => {
        if (fetched && fetched.guard) entry.ms = PREFETCH_MS
      },
      () => prefetched.delete(key),
    )
    prefetched.set(key, entry)
    report(inView ? { type: 'prefetch', url: url.href, inView: true } : { type: 'prefetch', url: url.href })
    return promise
  }

  function fresh(entry) {
    return Boolean(entry && Date.now() - entry.at < entry.ms)
  }

  // Hover and touch prefetch backs off when the visitor saves data or the
  // connection is slow (navigator.connection, where the browser has it).
  function frugal() {
    const connection = win.navigator && win.navigator.connection
    return Boolean(connection && (connection.saveData || /(^|-)2g$/.test(connection.effectiveType || '')))
  }

  // True when a guard holds the page. A guard that throws doesn't.
  function guarded(info) {
    for (const when of blockers) {
      try {
        if (when(info)) return true
      } catch (err) {
        console.error('Tylix: a navigation guard failed:', err)
      }
    }
    return false
  }

  function canTransition() {
    if (typeof doc.startViewTransition !== 'function') return false
    return !(win.matchMedia && win.matchMedia('(prefers-reduced-motion: reduce)').matches)
  }

  // Moves to `url`. `mode`: 'push' (a link, navigate()), 'replace'
  // (navigate() with replace) or 'pop' (back and forward: the address
  // already changed; `to` is the entry's place in history).
  async function run(url, { mode, scroll = 0, trigger, to = null, force = false, transition = true, hops = 0 }) {
    const from = onScreenHref
    const detail = { url: url.href, from, trigger }
    const result = (status, extra) => Object.assign({ status, url: url.href }, extra)
    // A redirect the server asked for (hops > 0) was already let through.
    const redirected = hops > 0

    // Back or forward to an entry made elsewhere can't be moved back, so it
    // isn't guarded.
    if (!force && !redirected && !(mode === 'pop' && to === null) && guarded(detail)) {
      const delta = to === null ? null : index - to
      // Back or forward already moved: move the address back.
      if (mode === 'pop' && delta) {
        skipPops++
        hist.go(delta)
      }
      report({ type: 'blocked', url: url.href, trigger })
      const retry = () => {
        if (mode !== 'pop') return run(url, { mode, scroll, trigger, force: true, transition })
        if (delta) {
          forcePop = true
          hist.go(-delta)
        }
        return Promise.resolve(result('blocked'))
      }
      // The host can ask the visitor (useBlocker's proceed and reset).
      if (host.blocked) host.blocked(Object.assign({ retry }, detail))
      return result('blocked', { retry })
    }
    // Back and forward can't be stopped here: the address already changed.
    if (!redirected && !emit('tylix:beforenavigate', detail, mode !== 'pop')) {
      report({ type: 'cancelled', url: url.href, trigger })
      return result('cancelled')
    }
    if (mode === 'pop' && to !== null) index = to

    const mine = ++token
    if (active) active.abort()
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    active = controller
    const current = () => mine === token
    const startedAt = Date.now()
    setState('loading', url.href, from)
    // A normal load instead: for back and forward the entry is already there.
    // With `failure` ({ error, status, retryAfter }), `tylix:navigateerror`
    // first: a listener that cancels it handles the failure itself (an
    // offline notice, a maintenance banner) and the page stays.
    const reload = (href, reason, failure) => {
      if (failure) {
        const handled = !emit('tylix:navigateerror', Object.assign({ url: href, from, trigger }, failure), true)
        if (handled) {
          report({ type: 'failed', url: href, reason, trigger })
          return result('failed', { reason, error: failure.error })
        }
      }
      report({ type: 'reload', url: href, reason, trigger })
      if (mode === 'push') loc.assign(href)
      else loc.replace(href)
      return result('reloaded', { reason })
    }

    try {
      if (mode === 'push') keep({ tylixScroll: win.scrollY })
      const key = url.pathname + url.search
      const early = prefetched.get(key)
      prefetched.delete(key)
      const usedPrefetch = fresh(early)
      let fetched = null
      let failure = null
      // Phase timings for the devtools: fetch, prepare (the page's script
      // and the guard answer), show (mounting, needs, onMount).
      const fetchStart = Date.now()
      if (host.start) host.start()
      try {
        const signal = controller ? controller.signal : undefined
        fetched = await (usedPrefetch
          ? host.reuse ? host.reuse(early.promise, url.href, { signal }) : early.promise
          : host.fetch(url.href, { signal }))
      } catch (err) {
        failure = err
      } finally {
        if (host.end) host.end()
      }
      if (!current()) return result('superseded')
      if (failure) {
        const offline = win.navigator && win.navigator.onLine === false
        return reload(url.href, offline ? 'the browser is offline' : 'the request failed', { error: failure, status: 0, offline })
      }
      const fetchedAt = Date.now()
      const page = await host.prepare(fetched, url)
      const preparedAt = Date.now()
      if (!current()) return result('superseded')
      // The server sends the visitor elsewhere (a guard's login page): a
      // navigation there, in place of this one.
      if (page.redirect) {
        const next = new URL(page.redirect, loc.href)
        report(Object.assign({ type: 'redirect', url: url.href, to: next.href, trigger }, page.devtools))
        if (hops >= 5 || !inApp(next)) return reload(next.href, hops >= 5 ? 'too many redirects' : 'it redirects off the app')
        const after = await run(next, { mode: mode === 'pop' ? 'replace' : mode, trigger, transition, hops: hops + 1 })
        return after.status === 'completed' ? Object.assign(after, { status: 'redirected' }) : after
      }
      if (page.reason && !page.show) {
        // Another build (a deploy since this page loaded): the app can say
        // so before the full load.
        if (page.update) emit('tylix:updateavailable', { url: url.href, from, trigger, reason: page.reason }, false)
        const failed = page.status ? { error: new Error(page.reason), status: page.status, retryAfter: page.retryAfter || null } : null
        return reload(url.href, page.reason, failed)
      }

      const finalUrl = new URL(page.url, loc.href)
      finalUrl.hash = url.hash
      if (mode === 'push') {
        index++
        hist.pushState({ tylixScroll: 0, tylixIndex: index }, '', finalUrl.href)
      } else if (mode === 'replace') {
        hist.replaceState(Object.assign({}, hist.state, { tylixScroll: 0, tylixIndex: index }), '', finalUrl.href)
      }
      onScreen = finalUrl.pathname + finalUrl.search

      const nav = {
        current,
        // Everything that changes the screen, in one synchronous step: a
        // View Transition animates between before and after it.
        commit(update, wanted) {
          if (wanted && transition !== false && canTransition()) {
            return doc.startViewTransition(update).updateCallbackDone
          }
          update()
          return Promise.resolve()
        },
        // As soon as the page is in place, before its onMount (which may
        // wait for data), so the old scroll position never shows on it.
        shown(container) {
          onScreenHref = loc.href
          const target = url.hash ? doc.getElementById(decodeURIComponent(url.hash.slice(1))) : null
          if (target) target.scrollIntoView()
          else win.scrollTo(0, scroll)
          focusPage(target, container)
        },
      }
      let shown = false
      try {
        shown = await page.show(nav)
      } catch (err) {
        console.error('Tylix: the page failed to mount, reloading:', err)
        // The address already shows the new page.
        const reason = `it failed to mount: ${err && err.message}`
        emit('tylix:navigateerror', { url: finalUrl.href, from, trigger, error: err }, false)
        report({ type: 'reload', url: finalUrl.href, reason, trigger })
        loc.replace(finalUrl.href)
        return result('failed', { reason, error: err })
      }
      if (!current()) return result('superseded')
      if (!shown) return result('failed', { reason: 'the page did not show' })
      // The page may have set its own title in onMount.
      announce(doc.title || page.title || headingText())
      const timings = { fetch: fetchedAt - fetchStart, prepare: preparedAt - fetchedAt, show: Date.now() - preparedAt }
      report(Object.assign({ type: 'navigate', url: loc.href, from, trigger, ms: Date.now() - startedAt, prefetched: usedPrefetch, timings }, page.devtools))
      emit('tylix:navigate', { url: loc.href, from, trigger }, false)
      // `outcome`: the host showed something else than the page (a guard's
      // forbidden screen is `blocked`).
      const status = page.outcome || (onScreen === key && !redirected ? 'completed' : 'redirected')
      return result(status, page.outcome ? { url: loc.href, reason: page.reason } : { url: loc.href })
    } finally {
      if (current()) {
        active = null
        setState('idle', null, null)
        if (watchLinks) watchLinks()
      }
    }
  }

  // Keyboard and screen-reader users start on the new page, not on the
  // link they left: the hash target, else the page's [autofocus] element
  // or first heading, else the page's container. Before onMount, so a
  // page can still move focus itself.
  function focusPage(target, container) {
    const root = container && container.nodeType === 1 ? container : doc.getElementById('app')
    const el = target || (root && (root.querySelector('[autofocus]') || root.querySelector('h1'))) || root
    if (!el || typeof el.focus !== 'function') return
    if (!el.hasAttribute('tabindex') && !/^(A|BUTTON|INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) el.setAttribute('tabindex', '-1')
    try {
      el.focus({ preventScroll: true })
    } catch {}
  }

  // A page without a title is announced by its first heading.
  function headingText() {
    const h1 = doc.querySelector('#app h1') || doc.querySelector('h1')
    return h1 ? h1.textContent.replace(/\s+/g, ' ').trim() : ''
  }

  // Screen readers hear the new page's title, as they would on a load.
  let announcing = 0
  function announce(title) {
    if (!title) return
    let region = doc.getElementById('tylix-route-announcer')
    if (!region) {
      region = doc.createElement('div')
      region.id = 'tylix-route-announcer'
      region.setAttribute('aria-live', 'assertive')
      region.setAttribute('aria-atomic', 'true')
      region.style.cssText =
        'position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0'
      doc.body.appendChild(region)
    }
    const turn = ++announcing
    if (region.textContent !== title) {
      region.textContent = title
      return
    }
    // The same words again (two pages with one title): a live region only
    // reads a change, so empty it first and say them a moment later.
    region.textContent = ''
    win.setTimeout(() => {
      if (turn === announcing) region.textContent = title
    }, 100)
  }

  return {
    state,
    get installed() {
      return installed
    },
    install,
    // Navigates as a link would. Another origin, or before install(), is
    // a normal load. Resolves to { status, url }.
    navigate(href, options = {}) {
      const url = new URL(href, loc.href)
      if (!installed || !inApp(url)) {
        if (options.replace) loc.replace(url.href)
        else loc.assign(url.href)
        return Promise.resolve({ status: 'reloaded', url: url.href })
      }
      return run(url, { mode: options.replace ? 'replace' : 'push', trigger: options.trigger || 'code', transition: options.transition })
    },
    back: () => hist.back(),
    forward: () => hist.forward(),
    go: (n) => hist.go(n),
    prefetch(href) {
      const url = new URL(href, loc.href)
      if (inApp(url)) prefetch(url)
    },
    // A leave guard: while when({ url, from, trigger }) is true, navigations
    // are blocked (back and forward are moved back) and closing the tab
    // asks first. Returns what removes it.
    block(when) {
      const guard = typeof when === 'function' ? when : () => true
      blockers.add(guard)
      return () => blockers.delete(guard)
    },
  }
}
