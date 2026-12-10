// What a .tyx page finds on the server: a window, a document (dom.js), a
// location for the request, empty storage, timers that end with the
// render, and a fetch() that reaches the app's own /api routes as the
// visitor. Runs inside the render's own context (renderOnServer.js), after
// dom.js and before the runtime, so everything here belongs to that
// context: a value the page reads (JSON from fetch, a URL) is one of its
// own objects.
//
// `host` comes from renderOnServer.js:
//   url, origin, userAgent, language
//   load(path) -> Promise<{ status, type, body }>   a GET of /api/..., as the visitor
//   setTimeout, clearTimeout                         the process's own timers
//   console                                          where the page's logs go
//   platform                                         URL, TextEncoder, AbortController...

export function __tylixServerEnvironment(host) {
  const g = globalThis
  // URL, TextEncoder, AbortController, crypto...: the platform's own, which a
  // fresh context doesn't have.
  Object.assign(g, host.platform)
  const timers = new Set()
  const state = { closed: false, redirect: null, inflight: new Set(), loads: new Map(), loadCount: 0 }

  // ---- document ----
  const document = new Document()
  const app = document.createElement('div')
  app.setAttribute('id', 'app')
  document.body.appendChild(app)
  document.__count = 0

  // ---- location ----
  const here = new URL(host.url, host.origin)
  const redirect = (to) => {
    state.redirect = String(to)
    const err = new Error('The page asked to go to ' + to + ' while rendering on the server.')
    err.quiet = true
    throw err
  }
  const location = {
    get href() {
      return here.href
    },
    set href(to) {
      redirect(to)
    },
    get origin() {
      return here.origin
    },
    get protocol() {
      return here.protocol
    },
    get host() {
      return here.host
    },
    get hostname() {
      return here.hostname
    },
    get port() {
      return here.port
    },
    get pathname() {
      return here.pathname
    },
    get search() {
      return here.search
    },
    get hash() {
      return ''
    },
    assign: redirect,
    replace: redirect,
    reload() {},
    toString() {
      return here.href
    },
  }

  // ---- storage ----
  const storage = () => {
    const map = new Map()
    return {
      get length() {
        return map.size
      },
      key: (i) => [...map.keys()][i] ?? null,
      getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
      setItem: (k, v) => void map.set(String(k), String(v)),
      removeItem: (k) => void map.delete(String(k)),
      clear: () => map.clear(),
    }
  }

  // ---- timers: all of them end with the render ----
  const later = (fn, ms, args, repeat) => {
    if (state.closed || typeof fn !== 'function') return 0
    const id = {}
    const run = () => {
      if (repeat) id.handle = host.setTimeout(run, Math.max(10, ms | 0))
      else timers.delete(id)
      if (!state.closed) fn(...args)
    }
    id.handle = host.setTimeout(run, Math.max(0, ms | 0))
    timers.add(id)
    return id
  }
  const cancel = (id) => {
    if (id && timers.has(id)) {
      host.clearTimeout(id.handle)
      timers.delete(id)
    }
  }

  // ---- fetch ----
  class Headers {
    constructor(init) {
      this.map = new Map()
      if (!init) return
      const entries = init instanceof Headers ? init.map : Array.isArray(init) ? init : Object.entries(init)
      for (const [k, v] of entries) this.map.set(String(k).toLowerCase(), String(v))
    }
    get(k) {
      return this.map.get(String(k).toLowerCase()) ?? null
    }
    has(k) {
      return this.map.has(String(k).toLowerCase())
    }
    set(k, v) {
      this.map.set(String(k).toLowerCase(), String(v))
    }
    append(k, v) {
      const key = String(k).toLowerCase()
      this.map.set(key, this.map.has(key) ? this.map.get(key) + ', ' + v : String(v))
    }
    delete(k) {
      this.map.delete(String(k).toLowerCase())
    }
    forEach(fn) {
      for (const [k, v] of this.map) fn(v, k, this)
    }
    entries() {
      return this.map.entries()
    }
    keys() {
      return this.map.keys()
    }
    values() {
      return this.map.values()
    }
    [Symbol.iterator]() {
      return this.map.entries()
    }
  }

  class Response {
    constructor(body, init = {}) {
      this._body = body == null ? '' : String(body)
      this.status = init.status ?? 200
      this.statusText = init.statusText ?? ''
      this.headers = new Headers(init.headers)
      this.ok = this.status >= 200 && this.status < 300
      this.url = init.url ?? ''
      this.redirected = false
      this.type = 'basic'
      this.bodyUsed = false
    }
    async text() {
      this.bodyUsed = true
      return this._body
    }
    async json() {
      return JSON.parse(await this.text())
    }
    clone() {
      return new Response(this._body, { status: this.status, statusText: this.statusText, headers: this.headers, url: this.url })
    }
  }

  const answer = (status, data) =>
    new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })

  const fetch = (input, init = {}) => {
    const run = (async () => {
      const method = String(init.method || (input && typeof input === 'object' && input.method) || 'GET').toUpperCase()
      const target = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, here)
      const path = target.pathname + target.search
      if (target.origin !== here.origin || !target.pathname.startsWith('/api/')) {
        return answer(400, { error: 'Server rendering can only load /api/ URLs.' })
      }
      if (method !== 'GET' || init.body != null) {
        return answer(400, { error: 'Server rendering only sends GET requests.' })
      }
      if (++state.loadCount > host.maxLoads) {
        return answer(429, { error: 'Too many loads in one server render.' })
      }
      const got = await host.load(path)
      if (state.closed) throw new Error('The server render is over.')
      const status = Number(got.status) || 500
      const type = got.type ? String(got.type) : ''
      const body = got.body == null ? '' : String(got.body)
      const seen = state.loads.get(path)
      state.loads.set(path, { status, type, body, count: (seen ? seen.count : 0) + 1 })
      return new Response(body, { status, headers: type ? { 'content-type': type } : {}, url: target.href })
    })()
    state.inflight.add(run)
    run.then(
      () => state.inflight.delete(run),
      () => state.inflight.delete(run),
    )
    return run
  }

  // ---- stubs for what only a browser has ----
  class Observer {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return []
    }
  }
  class Socket {
    constructor() {
      this.readyState = 0
    }
    addEventListener() {}
    removeEventListener() {}
    send() {}
    close() {}
  }
  const media = (query) => ({
    matches: false,
    media: String(query),
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })

  Object.assign(g, {
    // runtime/page.js hands the page's description here instead of
    // mounting it.
    __TYLIX_SERVER_CAPTURE__(def) {
      __tylixServerDef = def
    },
    window: g,
    self: g,
    document,
    location,
    history: {
      length: 1,
      state: null,
      scrollRestoration: 'auto',
      pushState() {},
      replaceState() {},
      back() {},
      forward() {},
      go() {},
    },
    navigator: {
      userAgent: host.userAgent || 'Tylix server render',
      language: host.language || 'en',
      languages: [host.language || 'en'],
      onLine: true,
      cookieEnabled: false,
    },
    localStorage: storage(),
    sessionStorage: storage(),
    matchMedia: media,
    fetch,
    Headers,
    Response,
    setTimeout: (fn, ms, ...args) => later(fn, ms, args, false),
    setInterval: (fn, ms, ...args) => later(fn, ms, args, true),
    clearTimeout: cancel,
    clearInterval: cancel,
    requestAnimationFrame: (fn) => later(() => fn(Date.now()), 16, [], false),
    cancelAnimationFrame: cancel,
    requestIdleCallback: (fn) => later(() => fn({ didTimeout: false, timeRemaining: () => 0 }), 1, [], false),
    cancelIdleCallback: cancel,
    queueMicrotask: (fn) => Promise.resolve().then(fn),
    IntersectionObserver: Observer,
    ResizeObserver: Observer,
    MutationObserver: Observer,
    PerformanceObserver: Observer,
    WebSocket: Socket,
    EventSource: Socket,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    scrollTo() {},
    scrollBy() {},
    scroll() {},
    scrollX: 0,
    scrollY: 0,
    pageXOffset: 0,
    pageYOffset: 0,
    innerWidth: 1280,
    innerHeight: 800,
    outerWidth: 1280,
    outerHeight: 800,
    devicePixelRatio: 1,
    isSecureContext: here.protocol === 'https:',
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => true,
    alert() {},
    confirm: () => false,
    prompt: () => null,
    open: () => null,
    print() {},
    focus() {},
    blur() {},
    Node,
    Element,
    HTMLElement: Element,
    SVGElement: Element,
    Text,
    Comment,
    DocumentFragment,
    Document,
    console: host.console,
  })

  return {
    state,
    app,
    page: () => (__tylixServerDef ? __tylixServerDef.name : null),
    close() {
      state.closed = true
      for (const id of timers) host.clearTimeout(id.handle)
      timers.clear()
    },
  }
}

// ---- the render itself ----
//
// Runs after the runtime, the app file and the page script, which handed
// the page's description to __tylixCapture. Pass 1 renders the page and
// its layout as a first load in a browser would, and waits until nothing
// is loading any more (settle). Pass 2 renders them again from the state
// that left, synchronously and with node numbers from 0: the render the
// browser repeats over the HTML (runtime/hydrate.js).

let __tylixServerDef = null

export async function __tylixServerRender(env, settle) {
  const def = __tylixServerDef
  if (!def) throw new Error('The page script did not describe a page.')
  __tylixServer = true
  const components = __tylixComponents(def)

  const first = def.create()
  if (typeof first.__ready === 'function') {
    try {
      await first.__ready()
    } catch (err) {
      console.error('ready failed:', err)
    }
  }
  if (def.permissions.length && !(await __tylixPagePermitted(def.permissions, def.enforced))) {
    const err = new Error('The visitor may not see this page; the browser decides what to show.')
    err.quiet = true
    throw err
  }
  let disposeFirst = null
  createRoot((dispose) => {
    disposeFirst = dispose
    return def.render(document, first, components)
  })
  const firstLayout = def.layout ? await __tylixMountLayout(def.layout, components) : null
  await settle()
  disposeFirst()
  destroyInstance(first)
  if (firstLayout) firstLayout.dispose()
  if (env.state.redirect) {
    const err = new Error('The page redirected while rendering on the server.')
    err.quiet = true
    throw err
  }

  const states = {}
  const raw = __tylixCapabilityStates()
  for (const name of Object.keys(raw)) {
    try {
      states[name] = __tylixEncode(raw[name])
    } catch (err) {
      console.warn('Tylix: capability "' + name + '" starts over in the browser: ' + err.message + '.')
    }
  }

  const instance = def.create()
  document.__count = 0
  const built = __tylixBuild(def, instance, components)
  __tylixPlace(env.app, built)
  const out = serializeChildren(env.app)
  __tylixDiscard(built)

  const loads = []
  for (const [path, l] of env.state.loads) loads.push([path, l.status, l.type, l.body, l.count])
  return { html: out.html, order: packOrder(out.order), states, loads, title: document.title }
}
