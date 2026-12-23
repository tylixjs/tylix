// What a .tyx page finds on the server: a window, a document (dom.js), a
// location for the request, empty storage, timers that end with the
// render, and a fetch() that reaches the app's own /api routes as the
// visitor. Runs inside the render's own context (renderOnServer.js), after
// dom.js and before the runtime, so everything here belongs to that
// context: a value the page reads (JSON from fetch, a URL) is one of its
// own objects.
//
// `host` comes from renderOnServer.js:
//   url, origin, userAgent, language, languages (Accept-Language, best
//   first), locale (the tylix_locale cookie), renderLocale (the one
//   picked for <html lang>, when the document lists the app's locales)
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
  // Only the locale the visitor chose (tylix_locale), for t(): the rest
  // of their cookies never reach the page code.
  if (host.locale) document.cookie = `tylix_locale=${encodeURIComponent(host.locale)}`
  // The locale renderOnServer picked for <html lang>, so t() renders in it.
  if (host.renderLocale) g.__TYLIX_RENDER_LOCALE__ = host.renderLocale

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
      if (state.closed) return
      // Nobody awaits a timer: an error left alone would end the server's
      // process, not this render.
      try {
        fn(...args)
      } catch (err) {
        if (!err || !err.quiet) console.error('Tylix: a timer failed while rendering on the server:', err)
      }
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
      // The props from the page's JSON block (renderOnServer reads it).
      def.props = host.props && typeof host.props === 'object' ? host.props : {}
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
      languages: host.languages && host.languages.length ? host.languages : [host.language || 'en'],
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
    // A page with `required` loads decides its status from them, so
    // nothing of it goes out before they are in (ssr/renderOnServer.js).
    // A timer that ends with the render, and its cancel.
    later: (fn, ms) => later(fn, ms, [], false),
    cancel,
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

// {{#await}} blocks on the server (awaitBlock in runtime/reactive.js). Pass
// 1 doesn't start them: the page goes out without waiting for them. Pass 2
// starts them, renders their content without node numbers, and after the
// page went out, marks each top-level block whose content changed (its
// promise, or one inside it, settled), so it can be sent again.
function __tylixAwaitHost() {
  const host = {
    pass: 1,
    quietly,
    tops: new Map(), // top-level id -> { start, end }
    pending: new Set(),
    results: new Map(), // id -> [phase, value], blocks no longer pending
    dirty: new Set(),
    streaming: false,
    // Whether the page has any: its effects may then run again after the
    // page went out.
    seen: false,
    block(id, start, end) {
      host.seen = true
      if (host.pass !== 2 || id.includes('.')) return
      start.__await = id
      start.__awaitEnd = end
      host.tops.set(id, { start, end })
    },
    wait(settled) {
      if (host.pass !== 2) return
      const done = () => host.pending.delete(watched)
      const watched = settled.then(done, done)
      host.pending.add(watched)
    },
    rendered(id, phase, value) {
      if (host.pass !== 2) return
      // The blocks inside it were made again.
      for (const key of [...host.results.keys()]) if (key.startsWith(id + '.')) host.results.delete(key)
      if (phase === 'pending') host.results.delete(id)
      else host.results.set(id, [phase, value])
      if (host.streaming) host.dirty.add(id.split('.')[0])
    },
  }
  return host
}

function __tylixHeadEnds() {
  const region = __tylixHeadRegion()
  return [region.start, region.end]
}

//
// Two shortcuts, by `mode` (renderOnServer.js picks it, and starts again
// with the next one after { again: true }):
//   'direct'   Pass 1 only waits for the page's and its layouts' own loads
//              and renders nothing; pass 2 follows. That is the page, unless
//              pass 2 turns out to load something, to start a capability, or
//              to have an {{#await}} block or a streamed load.
//   'twice'    Both passes, the second without tracking (__tylixOnce in
//              runtime/reactive.js), unless the page has such a block.
//   'tracked'  Both passes, tracking: a page that writes, while it renders,
//              what it has read.
export async function __tylixServerRender(env, settle, mode = 'tracked') {
  const def = __tylixServerDef
  if (!def) throw new Error('The page script did not describe a page.')
  __tylixServer = true
  const awaits = __tylixAwaitHost()
  __tylixAwaitServer = awaits
  // Lazy components (lazyBlock in runtime/reactive.js): rendered at once,
  // their nodes numbered on their own, from 0, and marked for the
  // serializer, which sends them with their own order.
  __tylixIslandServer = (id, start, end, build) => {
    const outer = document.__count
    document.__count = 0
    try {
      return build()
    } finally {
      document.__count = outer
      start.__island = id
      start.__islandEnd = end
    }
  }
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
  // A `required` load answered 4xx/5xx: the page's answer is the app's
  // error page with that status (the server sends it).
  const missed = def.required ? loadFailure(first) : null
  if (missed) {
    const err = new Error('load ' + missed.name + ' answered ' + missed.status + ': ' + missed.message)
    err.quiet = true
    err.status = missed.status
    err.statusMessage = missed.message
    throw err
  }
  if (mode === 'direct') {
    const layers = []
    for (const layer of __tylixLayerDefs(def.layout)) {
      const instance = layer.create()
      layers.push(instance)
      if (typeof instance.__ready !== 'function') continue
      try {
        await instance.__ready()
      } catch (err) {
        console.error('layout ready failed:', err)
      }
    }
    await settle()
    destroyInstance(first)
    for (const instance of layers) destroyInstance(instance)
  } else {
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
  }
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

  // Pass 2 from here, the page's constructor too (a `load ... stream`
  // starts in it).
  const direct = mode === 'direct'
  const once = direct || (mode === 'twice' && !awaits.seen)
  const loadsBefore = env.state.loadCount
  if (!direct) awaits.pass = 2
  if (once) __tylixOnce.begin()
  const instance = def.create()
  document.__count = 0
  __tylixResetIds()
  // {{#try}} blocks that fail in this pass (tryBlock, runtime/reactive.js).
  __tylixTryServer = new Map()
  const built = __tylixBuild(def, instance, components)
  __tylixPlace(env.app, built)
  if (once) __tylixOnce.built()
  const failed = Object.fromEntries(__tylixTryServer)
  __tylixTryServer = null
  // Whether this pass can't be the page after all.
  const wrong = () =>
    (once && awaits.seen) || (direct && (env.state.loadCount !== loadsBefore || Object.keys(__tylixCapabilityStates()).length !== Object.keys(raw).length))
  const again = () => {
    __tylixOnce.end()
    __tylixDiscard(built)
    return { again: true }
  }
  if (wrong()) return again()
  const out = serializeChildren(env.app)
  // The title and head tags (__tylixMountHead in runtime/page.js), after
  // the page's nodes, so their numbering is the browser's.
  const disposeHead = __tylixMountHead(def, instance)
  const head = disposeHead
    ? { title: def.title ? document.title : null, html: def.head ? serializeRange(...__tylixHeadEnds()) : null }
    : null
  // What the render started may still load something, or write.
  if (direct) {
    await settle()
    if (env.state.redirect) {
      const err = new Error('The page redirected while rendering on the server.')
      err.quiet = true
      throw err
    }
  }
  if (once && (wrong() || __tylixOnce.end())) {
    if (disposeHead) disposeHead()
    return again()
  }
  // From here on a block that renders again is sent again.
  awaits.streaming = true

  const loads = []
  const sent = new Map() // path -> answers sent so far
  for (const [path, l] of env.state.loads) {
    loads.push([path, l.status, l.type, l.body, l.count])
    sent.set(path, l.count)
  }

  // The next piece to stream: the blocks whose content changed, with their
  // results and the API answers taken since the last piece. null once no
  // block is waiting, or at `until` (ms since the epoch).
  async function next(until) {
    for (;;) {
      if (awaits.dirty.size) {
        // Blocks settling at the same moment go in one piece.
        await new Promise((resolve) => env.later(resolve, 0))
        return piece()
      }
      if (!awaits.pending.size) return null
      const left = until - Date.now()
      if (left <= 0) return null
      let timer = null
      await Promise.race([Promise.race(awaits.pending), new Promise((resolve) => (timer = env.later(resolve, left)))])
      env.cancel(timer)
    }
  }

  function piece() {
    const ids = [...awaits.dirty]
    awaits.dirty.clear()
    let html = ''
    const blocks = []
    for (const id of ids) {
      const top = awaits.tops.get(id)
      if (!top || !top.start.parentNode || top.end.parentNode !== top.start.parentNode) continue
      html += '<template data-tylix-await="' + id + '">' + serializeRange(top.start, top.end) + '</template>'
      const results = []
      for (const [key, [phase, value]] of awaits.results) {
        if (key !== id && !key.startsWith(id + '.')) continue
        try {
          results.push([key, phase, __tylixEncode(value)])
        } catch (err) {
          console.warn('Tylix: {{#await}} block ' + key + ' starts over in the browser: ' + err.message + '.')
        }
      }
      blocks.push([id, results])
    }
    const added = []
    for (const [path, l] of env.state.loads) {
      const before = sent.get(path) || 0
      if (l.count > before) {
        added.push([path, l.status, l.type, l.body, l.count - before])
        sent.set(path, l.count)
      }
    }
    return { html, data: { blocks, loads: added } }
  }

  return {
    html: out.html,
    order: packOrder(out.order),
    islands: out.islands,
    failed,
    states,
    loads,
    title: document.title,
    head,
    awaiting: awaits.pending.size > 0,
    next,
    discard: () => {
      if (disposeHead) disposeHead()
      __tylixDiscard(built)
    },
  }
}
