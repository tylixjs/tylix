// Picking up a page the server rendered (ssr in tylix.config).
//
// The server runs the page twice: once to load its data (needs, prefetch,
// what its components need), then once more, synchronously, from the
// state that load left behind. It sends the HTML of that second run,
// along with:
//   states  each capability's state after the load (__tylixEncode)
//   loads   the API answers the page got (GET /api/...), with how often
//   order   the creation number of each node in the HTML
//
// {{#await}} blocks are sent without numbers, between raw markers
// (<!--$r:ID-->...<!--$/r-->), and the server streams each one's content
// again when its promise settles, after the page's scripts: a <template>
// and its data in <script type="application/json" data-tylix-arrived>,
// which __tylixWatchArrivals hands to __tylixAwaitArrived; that swaps the
// content in and keeps the block's result (and the API answers it took).
// The payload itself is <script type="application/json" id="tylix-ssr">.
// Neither is a script the browser runs, so a strict CSP allows them. The page starts at
// DOMContentLoaded, once they are all in; the browser takes the blocks'
// content out and renders it itself from those results (awaitBlock in
// runtime/reactive.js), so it never has to match node for node.
//
// The browser restores the states, then runs the same render code once,
// in the same order, against the server's nodes: each createElement,
// createTextNode and createComment gets back the server's node with the
// same number, appending a node that is already where it belongs does
// nothing, and effects and listeners attach to what is on screen. Then the
// capabilities' init runs and the page's needs are awaited as on any load;
// their API calls get the server's answers instead of going to the
// network, so nothing on screen changes.
//
// When anything differs (another node than the server's, a node left
// over), the page is rendered again from scratch and replaces the
// server's HTML in one step, which looks the same.

let __tylixServer = false

// The value of window.__TYLIX_PAGE_SSR__ for this page, once.
// True once a page came rendered by the server: the app has `ssr`, so
// /_tylix/nav serves page data for client navigation (navigationRouter.js).
let __tylixServerRendered = false

// Reads the server's payload (<script type="application/json"
// id="tylix-ssr">) into window.__TYLIX_PAGE_SSR__, once.
function __tylixLoadSsr() {
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof document.getElementById !== 'function') return
  const el = document.getElementById('tylix-ssr')
  if (!el) return
  el.remove()
  try {
    window.__TYLIX_PAGE_SSR__ = JSON.parse(el.textContent)
  } catch (err) {
    console.error('Tylix: the server render payload is damaged:', err)
  }
}

// Streamed {{#await}} pieces arrive while the page loads, after the page's
// scripts. Each one's data is used once its JSON is complete (the network
// can split it); the rest are taken at DOMContentLoaded, before the page
// starts (this listener is added first, by the runtime file).
function __tylixWatchArrivals() {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined' || document.readyState !== 'loading') return
  // Only a server-rendered page gets pieces; its payload is above the
  // runtime's <script>, so it is already parsed.
  if (typeof document.getElementById !== 'function' || !document.getElementById('tylix-ssr')) return
  const take = (final) => {
    for (const el of document.querySelectorAll('script[data-tylix-arrived]')) {
      let data
      try {
        data = JSON.parse(el.textContent)
      } catch {
        if (final) el.remove()
        continue
      }
      el.remove()
      __tylixLoadSsr()
      __tylixAwaitArrived(data)
    }
  }
  const observer = new MutationObserver(() => take(false))
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true })
  document.addEventListener(
    'DOMContentLoaded',
    () => {
      observer.disconnect()
      take(true)
    },
    { once: true },
  )
}
__tylixWatchArrivals()

function __tylixTakeSsr(def) {
  if (typeof window === 'undefined') return null
  __tylixLoadSsr()
  const ssr = window.__TYLIX_PAGE_SSR__
  if (!ssr) return null
  window.__TYLIX_PAGE_SSR__ = undefined
  __tylixServerRendered = true
  // The locale t() rendered with (runtime/i18n.js), so the text stays.
  if (ssr.locale && typeof __tylixI18nAdopt === 'function') __tylixI18nAdopt(ssr.locale)
  return ssr.page === def.name ? ssr : null
}

// ---- state ----
//
// JSON, plus what JSON loses: undefined, NaN and the infinities, Date,
// Map, Set, BigInt and RegExp, each as { $: tag, v: value }. An object
// with its own "$" key is wrapped ({ $: "o", v }). Anything else (a
// function, a class instance, a cycle) throws, and that capability
// starts from its initial state in the browser instead.
function __tylixEncode(value, seen) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return value
    return { $: 'n', v: String(value) }
  }
  if (value === undefined) return { $: 'u' }
  if (typeof value === 'bigint') return { $: 'b', v: String(value) }
  if (typeof value !== 'object') throw new TypeError('a ' + typeof value + ' cannot be sent to the browser')
  value = toRaw(value)
  seen = seen || []
  if (seen.includes(value)) throw new TypeError('a value that contains itself cannot be sent to the browser')
  seen.push(value)
  try {
    if (Array.isArray(value)) return value.map((v) => __tylixEncode(v, seen))
    const proto = Object.getPrototypeOf(value)
    if (proto === Date.prototype) return { $: 'd', v: value.getTime() }
    if (proto === Map.prototype) return { $: 'm', v: Array.from(value, ([k, v]) => [__tylixEncode(k, seen), __tylixEncode(v, seen)]) }
    if (proto === Set.prototype) return { $: 's', v: Array.from(value, (v) => __tylixEncode(v, seen)) }
    if (proto === RegExp.prototype) return { $: 'r', v: [value.source, value.flags] }
    // An {{#await}} that failed: its message and name come through.
    if (Object.prototype.toString.call(value) === '[object Error]') return { $: 'e', v: [String(value.name), String(value.message)] }
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError('an instance of ' + ((value.constructor && value.constructor.name) || 'a class') + ' cannot be sent to the browser')
    }
    const out = {}
    for (const key of Object.keys(value)) out[key] = __tylixEncode(value[key], seen)
    return Object.prototype.hasOwnProperty.call(value, '$') ? { $: 'o', v: out } : out
  } finally {
    seen.pop()
  }
}

function __tylixDecode(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(__tylixDecode)
  if (typeof value.$ === 'string') {
    const v = value.v
    switch (value.$) {
      case 'u':
        return undefined
      case 'n':
        return Number(v)
      case 'b':
        return BigInt(v)
      case 'd':
        return new Date(v)
      case 'm':
        return new Map(v.map(([k, x]) => [__tylixDecode(k), __tylixDecode(x)]))
      case 's':
        return new Set(v.map(__tylixDecode))
      case 'r':
        return new RegExp(v[0], v[1])
      case 'e': {
        const err = new Error(v[1])
        if (v[0] !== 'Error') err.name = v[0]
        return err
      }
      case 'o': {
        const out = {}
        for (const key of Object.keys(v)) out[key] = __tylixDecode(v[key])
        return out
      }
    }
  }
  const out = {}
  for (const key of Object.keys(value)) out[key] = __tylixDecode(value[key])
  return out
}

// ---- the server's API answers ----
//
// fetch() GETs of a URL the server loaded get its answer, as many times
// as the server asked for it, for the first ten seconds. Everything else
// goes to the network.
let __tylixAnswers = null
let __tylixAnswersTaken = null

// One of those answers, as useApi gives it ({ ok, status, data, error }),
// for a `load` entry that starts from it (loadOf in reactive.js). As on
// the server, where every load of a URL after the first starts from the
// first one's answer, a URL is taken once and then shared.
function __tylixTakeAnswer(key) {
  if (__tylixAnswersTaken && __tylixAnswersTaken.has(key)) return __tylixAnswersTaken.get(key)
  const hit = __tylixAnswers ? __tylixAnswers.get(key) : null
  if (!hit || hit.count <= 0 || hit.status < 200 || hit.status > 599) return undefined
  hit.count--
  let data = null
  try {
    if (hit.body) data = JSON.parse(hit.body)
  } catch (e) {}
  const ok = hit.status >= 200 && hit.status < 300
  const result = {
    ok,
    status: hit.status,
    data,
    error: ok ? null : (data && (data.error || data.message)) || 'Request failed (HTTP ' + hit.status + ')',
  }
  if (!__tylixAnswersTaken) __tylixAnswersTaken = new Map()
  __tylixAnswersTaken.set(key, result)
  return result
}

function __tylixServeLoads(loads) {
  if (!Array.isArray(loads) || loads.length === 0 || typeof window.fetch !== 'function') return
  const real = window.fetch
  const answers = new Map()
  __tylixAnswers = answers
  for (const [key, status, type, body, count] of loads) {
    // Streamed {{#await}} blocks add their own calls of a URL.
    const before = answers.get(key)
    answers.set(key, { status, type, body, count: count + (before ? before.count : 0) })
  }
  const noBody = (status) => status === 101 || status === 204 || status === 205 || status === 304
  const served = function (input, init) {
    try {
      const method = (init && init.method) || (input && typeof input === 'object' && input.method) || 'GET'
      if (String(method).toUpperCase() === 'GET' && !(init && init.body != null)) {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href)
        const hit = url.origin === location.origin ? answers.get(url.pathname + url.search) : null
        if (hit && hit.count > 0 && hit.status >= 200 && hit.status <= 599) {
          hit.count--
          const headers = hit.type ? { 'content-type': hit.type } : {}
          return Promise.resolve(new Response(noBody(hit.status) ? null : hit.body, { status: hit.status, headers }))
        }
      }
    } catch {}
    return real.apply(this, arguments)
  }
  window.fetch = served
  setTimeout(() => {
    if (window.fetch === served) window.fetch = real
    answers.clear()
    if (__tylixAnswers === answers) {
      __tylixAnswers = null
      __tylixAnswersTaken = null
    }
  }, 10000)
}

// ---- adopting the server's nodes ----

const __TYLIX_MARK_EMPTY = '$e'
const __TYLIX_MARK_SPLIT = '$s'
const __TYLIX_MARK_RAW = '$r'
const __TYLIX_MARK_RAW_END = '$/r'
const __TYLIX_FREE = -2147483648
const __TYLIX_MARK_ISLAND = '$i'
const __TYLIX_MARK_ISLAND_END = '$/i'

// <!--$r--> ({{@html}}) or <!--$r:ID--> ({{#await}} block ID).
function __tylixIsRawStart(data) {
  return data === __TYLIX_MARK_RAW || data.startsWith(__TYLIX_MARK_RAW + ':')
}

function __tylixUnpackOrder(packed) {
  const order = []
  for (let i = 0; i + 1 < packed.length; i += 2) {
    const start = packed[i]
    const length = packed[i + 1]
    if (start < 0) order.push(start)
    else for (let k = 0; k < length; k++) order.push(start + k)
  }
  return order
}

// The server's nodes by creation number. Markers go: an empty text node's
// marker becomes the empty text node, a split marker goes, and markup
// between raw markers ({{@html}}) is removed, for the render puts it back.
// Returns null when the HTML has other nodes than the server listed (the
// parser moved something, or a browser extension added nodes).
// `from` and `to` limit the walk to some of app's children (a lazy
// component's nodes, __tylixAdoptIsland). A lazy component's nodes
// (between <!--$i:ID--> and <!--$/i-->) are its own: the walk leaves them
// where they are, unclaimed.
function __tylixClaimTable(app, order, from = app.firstChild, to = null) {
  const table = new Map()
  const nodes = []
  const free = []
  let k = 0
  let ok = true
  const walk = (parent, first = parent.firstChild, last = null) => {
    let n = first
    while (n && n !== last && ok) {
      let next = n.nextSibling
      if (n.nodeType === 8 && n.data.startsWith(__TYLIX_MARK_ISLAND + ':')) {
        let m = n.nextSibling
        while (m && !(m.nodeType === 8 && m.data === __TYLIX_MARK_ISLAND_END)) m = m.nextSibling
        if (!m) {
          ok = false
          return
        }
        n = m.nextSibling
        continue
      }
      if (n.nodeType === 8 && n.data === __TYLIX_MARK_SPLIT) {
        parent.removeChild(n)
        n = next
        continue
      }
      if (n.nodeType === 8 && __tylixIsRawStart(n.data)) {
        let m = n
        while (m && !(m.nodeType === 8 && m.data === __TYLIX_MARK_RAW_END)) {
          const after = m.nextSibling
          parent.removeChild(m)
          m = after
        }
        if (!m) {
          ok = false
          return
        }
        next = m.nextSibling
        parent.removeChild(m)
        n = next
        continue
      }
      if (n.nodeType === 8 && n.data === __TYLIX_MARK_EMPTY) {
        const text = document.createTextNode('')
        parent.replaceChild(text, n)
        n = text
      }
      if (k >= order.length) {
        ok = false
        return
      }
      const number = order[k++]
      if (number === __TYLIX_FREE) {
        free.push(n)
        n = next
        continue
      }
      const own = number >= 0
      table.set(own ? number : -1 - number, n)
      nodes.push(n)
      if (own && n.nodeType === 1 && n.localName !== 'template') walk(n)
      n = next
    }
  }
  walk(app, from, to)
  if (!ok || k !== order.length) return null
  return { table, nodes, free }
}

// Runs build() with document's create methods handing out the server's
// nodes and appends of nodes already in place doing nothing. Returns null
// when every server node was taken and put where it was, or the reason it
// didn't work out.
function __tylixHydrate(app, packedOrder, build, from, to) {
  const claims = __tylixClaimTable(app, __tylixUnpackOrder(packedOrder || []), from, to)
  if (!claims) return 'the HTML has other nodes than the server rendered'

  const H = {
    table: claims.table,
    next: 0,
    claimed: new Set(),
    placed: new Set(),
    virtual: new WeakMap(),
    failed: null,
    // Above 0 while an {{#await}} block renders: its nodes are new.
    paused: 0,
  }
  const fail = (reason) => {
    if (!H.failed) H.failed = reason
  }
  const doc = document
  const NodeProto = Node.prototype
  const FragProto = DocumentFragment.prototype
  const realCreate = {
    createElement: Document.prototype.createElement,
    createElementNS: Document.prototype.createElementNS,
    createTextNode: Document.prototype.createTextNode,
    createComment: Document.prototype.createComment,
    createDocumentFragment: Document.prototype.createDocumentFragment,
  }
  const realAppend = NodeProto.appendChild
  const realInsert = NodeProto.insertBefore

  const claim = (check, fresh) => {
    if (H.paused) return fresh()
    const i = H.next++
    if (H.failed) return fresh()
    const node = H.table.get(i)
    if (node === undefined) return fresh()
    const problem = check(node)
    if (problem) {
      fail(problem)
      return fresh()
    }
    H.claimed.add(node)
    return node
  }

  const own = {
    createElement(tag) {
      const name = String(tag).toLowerCase()
      return claim(
        (n) => (n.nodeType === 1 && n.namespaceURI === 'http://www.w3.org/1999/xhtml' && n.localName === name ? null : `expected <${name}>, found ${__tylixDescribe(n)}`),
        () => realCreate.createElement.call(doc, tag),
      )
    },
    createElementNS(ns, tag) {
      return claim(
        (n) => (n.nodeType === 1 && n.namespaceURI === ns && n.localName === tag ? null : `expected <${tag}>, found ${__tylixDescribe(n)}`),
        () => realCreate.createElementNS.call(doc, ns, tag),
      )
    },
    createTextNode(data) {
      return claim(
        (n) => (n.nodeType === 3 ? null : `expected text, found ${__tylixDescribe(n)}`),
        () => realCreate.createTextNode.call(doc, data),
      )
    },
    createComment(data) {
      return claim(
        (n) => (n.nodeType === 8 && n.data === String(data) ? null : `expected <!--${data}-->, found ${__tylixDescribe(n)}`),
        () => realCreate.createComment.call(doc, data),
      )
    },
    createDocumentFragment() {
      if (!H.paused) H.next++
      return realCreate.createDocumentFragment.call(doc)
    },
  }

  // A fragment's claimed nodes stay where they are on screen; the fragment
  // only lists them, until it is itself inserted.
  const listOf = (frag) => {
    let list = H.virtual.get(frag)
    if (!list) H.virtual.set(frag, (list = []))
    return list
  }
  const addToFragment = (frag, node, ref) => {
    const list = listOf(frag)
    const at = ref ? list.indexOf(ref) : -1
    if (at === -1) list.push(node)
    else list.splice(at, 0, node)
  }
  const placeAll = (parent, list, ref) => {
    for (const node of list) {
      H.placed.add(node)
      if (node.parentNode === parent) continue
      // Taken out by the render (a block clearing its range): put back.
      if (node.parentNode === null) realInsert.call(parent, node, ref && ref.parentNode === parent ? ref : null)
      else fail(`${__tylixDescribe(node)} is somewhere else on the server`)
    }
  }
  const place = (parent, child, ref) => {
    if (H.failed) return realInsert.call(parent, child, ref)
    if (H.claimed.has(child)) {
      if (parent.nodeType === 11) addToFragment(parent, child, ref)
      else placeAll(parent, [child], ref)
      return child
    }
    if (child.nodeType === 11) {
      const list = H.virtual.get(child)
      if (list) {
        H.virtual.delete(child)
        if (child.firstChild) {
          fail('a block mixes server nodes and new ones')
          return realInsert.call(parent, child, ref)
        }
        if (parent.nodeType === 11) for (const node of list) addToFragment(parent, node, ref)
        else placeAll(parent, list, ref)
        return child
      }
    }
    return realInsert.call(parent, child, ref)
  }

  const fragFirst = Object.getOwnPropertyDescriptor(NodeProto, 'firstChild')
  const fragLast = Object.getOwnPropertyDescriptor(NodeProto, 'lastChild')
  const patches = {
    appendChild(child) {
      return place(this, child, null)
    },
    insertBefore(child, ref) {
      return place(this, child, ref == null ? null : ref)
    },
  }

  for (const name of Object.keys(own)) doc[name] = own[name]
  NodeProto.appendChild = patches.appendChild
  NodeProto.insertBefore = patches.insertBefore
  Object.defineProperty(FragProto, 'firstChild', {
    configurable: true,
    get() {
      const list = H.virtual.get(this)
      return list && list.length ? list[0] : fragFirst.get.call(this)
    },
  })
  Object.defineProperty(FragProto, 'lastChild', {
    configurable: true,
    get() {
      const list = H.virtual.get(this)
      return list && list.length ? list[list.length - 1] : fragLast.get.call(this)
    },
  })
  __tylixHydration = H

  try {
    build()
  } catch (err) {
    fail('the render threw: ' + (err && err.message ? err.message : err))
  } finally {
    __tylixHydration = null
    for (const name of Object.keys(own)) delete doc[name]
    NodeProto.appendChild = realAppend
    NodeProto.insertBefore = realInsert
    delete FragProto.firstChild
    delete FragProto.lastChild
  }
  if (H.failed) return H.failed
  for (const node of claims.nodes) {
    if (!H.claimed.has(node)) return `${__tylixDescribe(node)} was not rendered in the browser`
    if (!H.placed.has(node)) return `${__tylixDescribe(node)} was not placed in the browser`
  }
  for (const node of claims.free) {
    if (app.contains(node)) return `${__tylixDescribe(node)} was rendered twice`
  }
  return null
}

// A lazy component coming into view (lazyBlock in runtime/reactive.js):
// build() mounts it against the server's nodes between start and end,
// numbered on their own (`order`). Returns null when they were adopted, or
// why not; the caller then renders it again in their place.
function __tylixAdoptIsland(start, end, order, build) {
  const parent = start.parentNode
  if (!parent || end.parentNode !== parent) return 'its markers moved'
  const open = start.nextSibling
  const close = end.previousSibling
  if (!open || open.nodeType !== 8 || !open.data.startsWith(__TYLIX_MARK_ISLAND + ':')) return 'its server nodes are gone'
  if (!close || close.nodeType !== 8 || close.data !== __TYLIX_MARK_ISLAND_END) return 'its server nodes are gone'
  parent.removeChild(open)
  parent.removeChild(close)
  return __tylixHydrate(parent, order, build, start.nextSibling, end)
}

// ---- streamed {{#await}} blocks ----
//
// Called for each streamed piece (__tylixWatchArrivals), while the page is
// still loading: data is { blocks: [[id, results]], loads }, with the
// content of block `id` in the <template data-tylix-await="id"> before the
// script, and `results` the [id, phase, value] of that block and the ones
// inside it. A block whose markers aren't found (the parser moved them)
// keeps what it showed; the browser renders it anyway.
function __tylixAwaitArrived(data) {
  const ssr = window.__TYLIX_PAGE_SSR__
  if (!ssr || !data) return
  const app = document.getElementById('app')
  for (const [id, results] of data.blocks || []) {
    const template = document.querySelector('template[data-tylix-await="' + id + '"]')
    if (!template) continue
    const start = app && __tylixFindComment(app, __TYLIX_MARK_RAW + ':' + id)
    const end = start && __tylixFindComment(start.parentNode, __TYLIX_MARK_RAW_END, start)
    if (end) {
      while (start.nextSibling && start.nextSibling !== end) start.parentNode.removeChild(start.nextSibling)
      start.parentNode.insertBefore(template.content, end)
    }
    template.remove()
    const awaits = (ssr.awaits = ssr.awaits || [])
    for (let i = awaits.length - 1; i >= 0; i--) {
      if (awaits[i][0] === id || awaits[i][0].startsWith(id + '.')) awaits.splice(i, 1)
    }
    for (const result of results || []) awaits.push(result)
  }
  if (Array.isArray(data.loads)) ssr.loads = (ssr.loads || []).concat(data.loads)
  const script = document.currentScript
  if (script && script.parentNode) script.parentNode.removeChild(script)
}

// The first comment with this text under root, after `after` (a sibling).
function __tylixFindComment(root, text, after) {
  if (after) {
    for (let n = after.nextSibling; n; n = n.nextSibling) if (n.nodeType === 8 && n.data === text) return n
    return null
  }
  const walker = document.createTreeWalker(root, 128)
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.data === text) return n
  return null
}

// Whether two values would reach the browser the same (__tylixEncode).
function __tylixSameValue(a, b) {
  try {
    return JSON.stringify(__tylixEncode(a)) === JSON.stringify(__tylixEncode(b))
  } catch {
    return false
  }
}

// The server's results for its {{#await}} blocks, decoded, by id.
function __tylixAwaitResults(ssr) {
  const records = new Map()
  for (const [id, phase, value] of ssr.awaits || []) records.set(id, [phase, __tylixDecode(value)])
  return records
}

function __tylixDescribe(node) {
  if (!node) return 'nothing'
  if (node.nodeType === 1) return '<' + node.localName + '>'
  if (node.nodeType === 3) return 'text "' + String(node.data).slice(0, 30) + '"'
  if (node.nodeType === 8) return '<!--' + node.data + '-->'
  return 'a node'
}

// The nodes a page or layout root stands for: itself, or a fragment's
// children (the ones it lists while hydrating).
function __tylixRootNodes(node) {
  if (node.nodeType !== 11) return node
  const list = __tylixHydration && __tylixHydration.virtual.get(node)
  return list ? list.slice() : Array.from(node.childNodes)
}

function __tylixFindSlot(node) {
  const roots = __tylixRootNodes(node)
  for (const root of Array.isArray(roots) ? roots : [roots]) {
    if (root.nodeType !== 1) continue
    if (root.hasAttribute('data-tylix-slot')) return root
    const found = root.querySelector('[data-tylix-slot]')
    if (found) return found
  }
  return null
}
