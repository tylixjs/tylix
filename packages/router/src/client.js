// @tylix/router/client: the router for hosted frontends (React, Vue,
// Svelte, Angular). One core under the four adapters, so each exposes the
// same things under its own idiomatic names (docs/roadmap/ROUTER-API.md).
//
//   import { createRouter, pages } from '@tylix/router/client'
//   const router = createRouter({ pages: pages(import.meta.glob('./pages/**/*.jsx')) })
//
// Routes come from the pages folder by the same rules as native pages and
// the CLI (pageTable() in ./match.js): posts/[id].jsx is /posts/:id with
// the ID posts.$id, _layout.* wraps the pages below it, _not-found.* shows
// for a URL no page has, errors/ and components/ hold no pages. Nothing is
// generated: the bundler's glob lists the files, and each page is its own
// chunk, loaded when it is first needed.
//
// Navigation is the engine native pages use (./native.js): which clicks
// it takes over, history entries and scroll, superseding, guards, focus,
// the announcement, View Transitions, `tylix:beforenavigate`,
// `tylix:navigate` and `tylix:navigateerror`. This file is its host: it
// matches the URL, loads the page's module (and layout), runs the page's
// guard and `needs`, then hands the adapter one new state to render.
//
// A page module may export, next to its component:
//   meta    { title, auth, permissions, ... }  plain data; the CLI reads
//           auth and permissions to protect the path on the server
//   needs   ({ params, search }) => '/api/...' | [urls] | { name: url }
//           the API data the page shows, loaded before it does (and on
//           the server with SSR); useRouteData() returns the results in
//           the same shape, as { ok, status, data, error }
//   search  { page: { type: 'integer', default: 1 }, tags: 'string[]' }
//           plain data: the query string's rules (./search.js); state.search
//           then holds typed values, and setSearch() leaves defaults out
//
// On the server (no window, or `url` given) the router is a memory router:
// ready() resolves the URL once, and nothing listens to the browser.
import { createMatcher, buildPath, nearestFile, pageTable, parseLocation, parseQuery, stringifyQuery, withoutGroups } from './match.js'
import { createNavigator, NAVIGATION_STATUSES } from './native.js'
import { normalizeSearchRules, parseSearch, serializeSearch } from './search.js'

export { NAVIGATION_STATUSES, buildPath, parseQuery, stringifyQuery, normalizeSearchRules, parseSearch, serializeSearch }

// The glob of a pages folder (import.meta.glob('./pages/**/*.jsx'), lazy
// or eager) -> what createRouter takes. Keys are cut after their first
// "pages/" (or `root`), so './pages/posts/[id].jsx' is 'posts/[id].jsx'.
export function pages(modules, { root = 'pages/' } = {}) {
  const loaders = new Map()
  for (const [key, value] of Object.entries(modules ?? {})) {
    const at = key.indexOf(root)
    const file = at === -1 ? key.replace(/^\.?\//, '') : key.slice(at + root.length)
    loaders.set(file, typeof value === 'function' ? value : () => value)
  }
  const table = pageTable([...loaders.keys()])
  return { ...table, load: (file) => loaders.get(file)() }
}

// The result shape of useApi, from a loader's { status, data } (or a
// result already in that shape).
export function toResult(answer) {
  if (answer && typeof answer.ok === 'boolean' && 'status' in answer) return answer
  const status = answer?.status ?? 0
  const data = answer?.data ?? null
  const ok = status >= 200 && status < 300
  if (ok) return { ok, status, data, error: null, errors: null }
  let error = `Request failed (HTTP ${status})`
  if (data && typeof data === 'object') {
    if (typeof data.error === 'string') error = data.error
    else if (typeof data.message === 'string') error = data.message
  }
  return { ok, status, data, error, errors: data && typeof data === 'object' && data.errors ? data.errors : null }
}

async function fetchJson(url, { signal } = {}) {
  const res = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' }, signal })
  let data = null
  try {
    data = await res.json()
  } catch {
    // not JSON
  }
  return { status: res.status, data }
}

// needs() -> the URLs to load, in a stable order.
function needUrls(needs) {
  if (!needs) return []
  if (typeof needs === 'string') return [needs]
  if (Array.isArray(needs)) return needs.filter((u) => typeof u === 'string')
  if (typeof needs === 'object') return Object.values(needs).filter((u) => typeof u === 'string')
  return []
}

// The results, in the shape needs() returned.
function shapeResults(needs, results) {
  if (!needs) return null
  if (typeof needs === 'string') return results.get(needs) ?? null
  if (Array.isArray(needs)) return needs.map((u) => results.get(u) ?? null)
  const out = {}
  for (const [key, url] of Object.entries(needs)) out[key] = results.get(url) ?? null
  return out
}

const IDLE = Object.freeze({ status: 'idle', to: null, from: null })

// options:
//   pages       pages(import.meta.glob(...)): the routes (required)
//   url         the location to start at; on the server, the request's
//   load(url, { signal })  loads one needs URL: { status, data } or a
//               useApi result. Default: fetch() with the visitor's cookies.
//               On the server, the render's in-process load().
//   guard(to)   before a page shows: return a path to go there instead
//               (a login page), anything else to let it show. `to` is
//               { id, path, params, search, meta, url }. UX only: the
//               server and the API decide what a visitor may see.
//   flush(update)  the adapter's: runs update() and renders it before
//               resolving (flushSync, nextTick, tick, appRef.tick)
//   viewTransitions  animate page changes with a View Transition (default
//               false); a page's meta.viewTransition overrides it
//   container() the element focus moves into after a navigation (default
//               <main>, else the app's root element)
// A page module's search rules, normalized once. Bad rules are an error
// in development (the CLI reports them at build time too).
const normalized = new WeakMap()
function rulesOf(pageModule) {
  if (!normalized.has(pageModule)) {
    const { rules, problems } = normalizeSearchRules(pageModule.search)
    if (problems.length && typeof console !== 'undefined') console.error(`[tylix router] ${problems.map((p) => p.message).join('; ')}`)
    normalized.set(pageModule, rules)
  }
  return normalized.get(pageModule)
}

export function createRouter(options = {}) {
  const source = options.pages
  if (!source || !Array.isArray(source.pages)) throw new TypeError('createRouter({ pages }): pages must come from pages(import.meta.glob(...))')
  // Home's alias at "/" shares Home's ID; IDs must be unique in a matcher.
  const matcher = createMatcher(source.pages.map((p) => (p.alias ? { path: p.path, file: p.file, alias: true } : p)))
  const browser = typeof window !== 'undefined' && typeof document !== 'undefined' && options.url === undefined
  const load = options.load ?? fetchJson
  const flush = options.flush ?? ((update) => update())
  const listeners = new Set()
  let state = null
  let navigator = null
  let readyPromise = null
  // Results the server already loaded (SSR), used once by the first page.
  let seeded = browser ? globalThis.__TYLIX_DATA__ ?? null : null
  // Everything loaded by needs, by URL: the server render embeds it.
  const loaded = new Map()

  const set = (next) => {
    state = next
    for (const listener of [...listeners]) listener(state)
  }

  async function loadNeeds(needs, signal) {
    const results = new Map()
    await Promise.all(
      needUrls(needs).map(async (url) => {
        let result
        if (seeded && Object.hasOwn(seeded, url)) result = toResult(seeded[url])
        else {
          try {
            result = toResult(await load(url, { signal }))
          } catch (err) {
            if (signal?.aborted) throw err
            result = toResult({ status: 0, data: { error: err?.message ?? 'Request failed' } })
          }
        }
        results.set(url, result)
        loaded.set(url, result)
      }),
    )
    return results
  }

  // The layouts around a page, outermost first, with their modules: the
  // nearest _layout, then the one above it for as long as each says
  // `export const meta = { nested: true }`.
  async function layoutChain(from) {
    const chain = []
    let file = nearestFile(source.layouts, from)
    while (file) {
      const module = await source.load(file)
      chain.unshift({ file, module })
      if (!(module && module.meta && module.meta.nested)) break
      const folder = file.split('/').slice(0, -1)
      if (folder.length === 0) break
      file = nearestFile(source.layouts, folder.slice(0, -1).join('/') + '/')
    }
    return chain
  }

  // A URL -> the next state, with its modules loaded. Throws when a
  // module can't load; resolves { redirect } when the guard says so.
  async function resolve(href, { signal } = {}) {
    const loc = parseLocation(href)
    const hit = matcher.match(loc.pathname)
    const route = hit && hit.params ? hit.route : null
    const params = route ? hit.params : {}
    const pageFile = route ? route.file : nearestNotFound(source.notFound, folderOf(loc.pathname))
    const [pageModule, chain] = await Promise.all([pageFile ? source.load(pageFile) : null, layoutChain(pageFile ?? folderOf(loc.pathname))])
    const meta = (pageModule && pageModule.meta) || {}
    // The page's search rules type the query string (./search.js); keys
    // without a rule stay strings.
    const rules = route && pageModule && pageModule.search ? rulesOf(pageModule) : null
    const parsed = rules ? parseSearch(loc.query, rules) : { values: { ...loc.query }, errors: {} }
    const search = parsed.values
    const id = route ? (route.alias ? source.pages.find((p) => p.file === route.file && !p.alias)?.id ?? null : route.id) : null
    const url = loc.pathname + loc.search + loc.hash
    if (route && options.guard) {
      const decision = await options.guard({ id, path: route.path, params, search, meta, url })
      if (typeof decision === 'string' && decision) return { redirect: decision }
    }
    const needs = route && pageModule && typeof pageModule.needs === 'function' ? pageModule.needs({ params, search }) : null
    const results = await loadNeeds(needs, signal)
    const matches = chain.map(({ file, module }) => ({ kind: 'layout', id: null, path: null, file, params, meta: (module && module.meta) || {} }))
    const layouts = chain.map(({ module }) => (module ? module.default ?? null : null)).filter(Boolean)
    if (pageFile) matches.push({ kind: route ? 'page' : 'not-found', id, path: route ? route.path : null, file: pageFile, params, meta })
    return {
      location: { pathname: loc.pathname, search: loc.search, hash: loc.hash, href: url },
      route: route ? { id, path: route.path, file: route.file, search: rules } : null,
      params,
      search,
      searchErrors: parsed.errors,
      meta,
      matches,
      page: pageModule ? pageModule.default ?? null : null,
      // Outermost first; `layout` is the outermost, as before nesting.
      layouts,
      layout: layouts[0] ?? null,
      data: shapeResults(needs, results),
      notFound: !route,
      navigation: IDLE,
      blocked: null,
    }
  }

  function container() {
    if (options.container) return options.container()
    return document.querySelector('main') || document.getElementById('root') || document.getElementById('app') || document.querySelector('app-root')
  }

  // The engine's host.
  const host = {
    async fetch(href, { signal } = {}) {
      try {
        return await resolve(href, { signal })
      } catch (error) {
        if (signal?.aborted) throw error
        return { failed: error }
      }
    },
    prepare(next, url) {
      // A chunk that's gone (a deploy since this page loaded) or a page
      // that threw while loading: a full load gets the new build.
      if (next.failed) {
        console.error('Tylix: the page could not load:', next.failed)
        return { reason: 'the page could not load', update: true }
      }
      if (next.redirect) return { redirect: next.redirect, devtools: { guard: 'redirect' } }
      const transition = next.meta.viewTransition ?? options.viewTransitions ?? false
      return {
        url: url.href,
        title: next.meta.title,
        // For the devtools' navigation entries.
        devtools: {
          route: next.route ? { id: next.route.id, path: next.route.path, file: next.route.file } : null,
          layouts: next.matches.filter((m) => m.kind === 'layout').map((m) => m.file),
        },
        async show(nav) {
          await nav.commit(() => flush(() => set({ ...next, navigation: state.navigation })), transition)
          if (!nav.current()) return false
          if (typeof next.meta.title === 'string') document.title = next.meta.title
          nav.shown(container())
          return true
        },
      }
    },
    setState(nav) {
      set({ ...state, navigation: nav.status === 'idle' ? IDLE : { status: nav.status, to: nav.to, from: nav.from } })
    },
    blocked(info) {
      set({ ...state, blocked: info })
    },
    report(event) {
      const hook = typeof window !== 'undefined' && window.__TYLIX_DEVTOOLS_HOOK__
      if (hook && typeof hook.navigation === 'function') hook.navigation(event)
    },
  }

  // The devtools' route table (devtoolsHook.js, routes()).
  if (browser) {
    const hook = window.__TYLIX_DEVTOOLS_HOOK__
    if (hook && typeof hook.routes === 'function') {
      try {
        hook.routes(source.pages.filter((p) => !p.alias).map((p) => ({ id: p.id, path: p.path, file: p.file })))
      } catch {}
    }
  }

  const startUrl = () => (browser ? window.location.pathname + window.location.search + window.location.hash : options.url ?? '/')

  // Resolves the first page (and on the server, the only one). Adapters
  // await it before rendering, so the first render, and hydration, have
  // the page's module and data.
  function ready() {
    if (readyPromise) return readyPromise
    readyPromise = (async () => {
      let next = await resolve(startUrl())
      // A guard's redirect on the first page: in the browser a replace,
      // on the server the response's redirect.
      for (let hops = 0; next.redirect && hops < 5; hops++) {
        if (!browser) {
          router.redirect = next.redirect
          next = await resolve(next.redirect)
          continue
        }
        window.history.replaceState(window.history.state, '', next.redirect)
        next = await resolve(next.redirect)
      }
      seeded = null
      set(next)
      if (browser) {
        navigator = createNavigator(host)
        navigator.install()
      }
      return state
    })()
    return readyPromise
  }

  // to: '/path', a route ID ('posts.$id'), or { to, params, search, hash }
  function href(to, params, search) {
    if (typeof to === 'object' && to !== null) return href(to.to, to.params, to.search) + (to.hash ? (to.hash.startsWith('#') ? to.hash : `#${to.hash}`) : '')
    if (typeof to !== 'string') throw new TypeError('href(): give a path or a route ID')
    if (to.startsWith('/') || to.startsWith('?') || to.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(to)) {
      return search === undefined ? to : buildPath(to.split('?')[0], params, search)
    }
    const page = source.pages.find((p) => p.id === to && !p.alias)
    if (!page) throw new Error(`href(): no page with the route ID "${to}"`)
    return buildPath(page.path, params, search)
  }

  function navigate(to, opts = {}) {
    if (typeof to === 'number') {
      go(to)
      return Promise.resolve({ status: 'completed', url: browser ? window.location.href : startUrl() })
    }
    const target = href(to)
    const settings = typeof to === 'object' && to !== null ? { ...to, ...opts } : opts
    if (!browser) {
      router.redirect = target
      return Promise.resolve({ status: 'redirected', url: target })
    }
    if (!navigator) return ready().then(() => navigate(to, opts))
    return navigator.navigate(target, { replace: Boolean(settings.replace), transition: settings.transition, trigger: 'code' })
  }

  function go(delta) {
    if (browser) window.history.go(delta)
  }

  const router = {
    // Set on the server when the render asked to go elsewhere: the
    // response's redirect.
    redirect: null,
    // True on the server: a memory router that never navigates.
    server: !browser,
    get state() {
      return state
    },
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    ready,
    href,
    navigate,
    replace: (to, opts = {}) => navigate(to, { ...opts, replace: true }),
    back: () => go(-1),
    forward: () => go(1),
    go,
    reload() {
      if (browser) window.location.reload()
    },
    // Loads the page (and its data) ahead, as a hover does.
    prefetch(to, params, search) {
      if (navigator) navigator.prefetch(href(to, params, search))
    },
    // Merges `next` into the query string: { page: 2 }, null removes a key.
    setSearch(next, opts = {}) {
      const merged = { ...state.search, ...(typeof next === 'function' ? next(state.search) : next) }
      // With the page's rules, defaults are left out of the URL.
      const query = state.route && state.route.search ? serializeSearch(merged, state.route.search) : merged
      return navigate(state.location.pathname + stringifyQuery(query) + state.location.hash, opts)
    },
    // A leave guard: while when() is true, navigations are held (the
    // state's `blocked` says which) and closing the tab asks first.
    // Returns what removes it.
    block(when) {
      if (!navigator) {
        const pending = { off: null }
        ready().then(() => {
          if (pending.off !== false) pending.off = navigator.block(when)
        })
        return () => {
          if (pending.off) pending.off()
          pending.off = false
        }
      }
      return navigator.block(when)
    },
    // Lets a held navigation go on, past the guards.
    proceed() {
      const held = state.blocked
      if (!held) return Promise.resolve(null)
      set({ ...state, blocked: null })
      return held.retry()
    },
    // Forgets the held navigation: the visitor stays.
    reset() {
      if (state.blocked) set({ ...state, blocked: null })
    },
    // Is `path` the current page (end: exactly), or one above it?
    isActive(path, { end = false } = {}) {
      if (!state) return false
      const here = state.location.pathname
      const want = href(path).split(/[?#]/)[0]
      if (end || want === '/') return here === want
      return here === want || here.startsWith(want.endsWith('/') ? want : `${want}/`)
    },
    // What the server render embeds for hydration: every needs result by
    // URL, like useApi's data.
    serverData() {
      return Object.fromEntries(loaded)
    },
    get pages() {
      return source.pages
    },
  }
  return router
}

// The not-found page nearest a URL's folder. One in a group stands for
// the folder above the group; when two stand for one folder, the one with
// fewer folders wins (the page outside the group).
function nearestNotFound(files, folder) {
  const byUrl = new Map()
  const shallowFirst = [...files].sort((a, b) => a.split('/').length - b.split('/').length)
  for (const file of shallowFirst) {
    const key = withoutGroups(file)
    if (!byUrl.has(key)) byUrl.set(key, file)
  }
  const hit = nearestFile([...byUrl.keys()], folder)
  return hit === null ? null : byUrl.get(hit)
}

// "/admin/users" -> "admin/users/", for the nearest not-found page or
// layout of a URL no page has. Static segments are lowercased, as page
// files are.
function folderOf(pathname) {
  const parts = pathname.split('/').filter(Boolean)
  let decoded
  try {
    decoded = parts.map((p) => decodeURIComponent(p))
  } catch {
    decoded = parts
  }
  return decoded.length ? `${decoded.join('/')}/` : ''
}
