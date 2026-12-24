/**
 * Minimal fine-grained reactivity core (Proxy get/set + dependency
 * tracking), the same fundamental technique Vue 3 and Solid use to
 * avoid virtual-DOM diffing entirely. An effect() records which
 * reactive properties it read; reactive() re-runs exactly the effects
 * that depend on a property when that property is written -- nothing
 * else re-renders.
 *
 * What is wrapped: plain objects, arrays, Map, Set and Date, lazily
 * on read and memoized (so repeated reads return the same Proxy
 * identity). Promise, RegExp, DOM nodes and other class instances are
 * left alone: their methods need the real object as `this` and break
 * when called through a Proxy.
 *
 * Map and Set: get/has/set/add/delete/clear, size, forEach and
 * iteration are instrumented. Reads of a key re-run when that key is
 * added, changed or removed; size and iteration re-run when entries
 * are added, removed (or, for a Map, changed).
 *
 * Date: every read method (getDate, toLocaleDateString, ...) is
 * tracked, and every setter (setDate, setHours, ...) re-runs readers
 * when it actually changes the time value.
 *
 * What is tracked on plain objects: property reads, `key in obj`, and
 * key enumeration (Object.keys, for...in). Writes that ADD a key also
 * notify readers of the array's length / the object's key list, which
 * is what makes `items.push(x)` re-render a list that iterates
 * `items`.
 *
 * Below: scheduling and batch(), effects and their owners (onCleanup,
 * root), cached computed values (memo), the component lifecycle
 * (onDestroy) and the {{#if}} / {{#each}} blocks templates compile to.
 */

let activeEffect = null
// The component instance whose template is being built (or whose block is
// building content again): the parent of components mounted now. Each
// effect remembers the one it was made under, so content built later by
// an {{#if}}, {{#each}} or lazy block gets the right parent too.
let renderingInstance = null
// The {{#try}} block (tryBlock below) that content being built belongs to.
// Effects remember theirs too: one that throws later fails that block.
let currentBoundary = null
const targetMap = new WeakMap()

// target -> proxy, so re-reading the same nested object returns the
// same Proxy instance (dependencies tracked against one wrapper must
// match the wrapper read on later passes).
const reactiveMap = new WeakMap()
// Every proxy we have handed out, to avoid double-wrapping.
const proxies = new WeakSet()
// proxy -> original object, so a Map/Set key or value that is already
// a proxy can still be looked up by its original.
const proxyToRaw = new WeakMap()

const ITERATE_KEY = Symbol('iterate')
const DATE_KEY = Symbol('date')

function collectionKind(val) {
  const proto = Object.getPrototypeOf(val)
  if (proto === Map.prototype) return 'map'
  if (proto === Set.prototype) return 'set'
  if (proto === Date.prototype) return 'date'
  return null
}

function isReactiveTarget(val) {
  if (val === null || typeof val !== 'object') return false
  if (proxies.has(val)) return true
  if (Object.isFrozen(val)) return false
  if (Array.isArray(val)) return true
  const proto = Object.getPrototypeOf(val)
  return (
    proto === Object.prototype || proto === null || collectionKind(val) !== null
  )
}

function isIndexKey(key) {
  return typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key)
}

// Returns the original object behind a reactive proxy (or the value
// itself when it is not a proxy).
export function toRaw(value) {
  return proxyToRaw.get(value) ?? value
}

function wrapValue(value) {
  return isReactiveTarget(value) ? reactive(value) : value
}

// ---- plain objects and arrays ----

// Array methods that write several indexes run as one batch, untracked:
// a splice() of one row in a list of 1,000 updates the list once, never
// in the half-shifted state between its writes.
const ARRAY_MUTATORS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin'])
const arrayMutators = {}
for (const name of ARRAY_MUTATORS) {
  const method = Array.prototype[name]
  arrayMutators[name] = function (...args) {
    return batch(() => withoutTracking(() => method.apply(this, args)))
  }
}

// Like untracked(), but the running effect stays the running effect, so
// a write it makes still doesn't re-trigger it.
function withoutTracking(fn) {
  const current = activeEffect
  if (!current || current.noTrack) return fn()
  current.noTrack = true
  try {
    return fn()
  } finally {
    current.noTrack = false
  }
}

const objectHandler = {
  get(obj, key, receiver) {
    if (Array.isArray(obj) && typeof key === 'string' && ARRAY_MUTATORS.has(key)) {
      return arrayMutators[key]
    }
    const result = Reflect.get(obj, key, receiver)
    if (typeof key !== 'symbol') track(obj, key)
    // Lazily wrap nested reactive targets so writes to THEIR
    // properties are tracked too.
    return isReactiveTarget(result) ? reactive(result) : result
  },
  has(obj, key) {
    if (typeof key !== 'symbol') track(obj, key)
    return Reflect.has(obj, key)
  },
  ownKeys(obj) {
    track(obj, Array.isArray(obj) ? 'length' : ITERATE_KEY)
    return Reflect.ownKeys(obj)
  },
  set(obj, key, value, receiver) {
    const isArray = Array.isArray(obj)
    const hadKey =
      isArray && isIndexKey(key)
        ? Number(key) < obj.length
        : Object.prototype.hasOwnProperty.call(obj, key)
    const oldValue = obj[key]
    const result = Reflect.set(obj, key, value, receiver)
    if (!hadKey) {
      trigger(obj, key, 'add')
    } else if (!Object.is(oldValue, value)) {
      trigger(obj, key, 'set', isArray && key === 'length' ? value : undefined)
    }
    return result
  },
  deleteProperty(obj, key) {
    const hadKey = Object.prototype.hasOwnProperty.call(obj, key)
    const result = Reflect.deleteProperty(obj, key)
    if (hadKey && result) trigger(obj, key, 'delete')
    return result
  },
}

// ---- Map and Set ----

function makeIterator(inner, wrap) {
  return {
    next() {
      const step = inner.next()
      return step.done ? step : { value: wrap(step.value), done: false }
    },
    [Symbol.iterator]() {
      return this
    },
  }
}

const wrapEntry = (entry) => [wrapValue(entry[0]), wrapValue(entry[1])]

// Each method receives (rawTarget, proxy, ...args).
const mapMethods = {
  get(obj, self, key) {
    key = toRaw(key)
    track(obj, key)
    return wrapValue(obj.get(key))
  },
  has(obj, self, key) {
    key = toRaw(key)
    track(obj, key)
    return obj.has(key)
  },
  set(obj, self, key, value) {
    key = toRaw(key)
    value = toRaw(value)
    const had = obj.has(key)
    const old = obj.get(key)
    obj.set(key, value)
    if (!had) trigger(obj, key, 'add')
    else if (!Object.is(old, value)) trigger(obj, key, 'set')
    return self
  },
  delete(obj, self, key) {
    key = toRaw(key)
    const had = obj.has(key)
    const result = obj.delete(key)
    if (had) trigger(obj, key, 'delete')
    return result
  },
  clear(obj) {
    const had = obj.size > 0
    obj.clear()
    if (had) trigger(obj, undefined, 'clear')
  },
  forEach(obj, self, callback, thisArg) {
    track(obj, ITERATE_KEY)
    obj.forEach((v, k) =>
      callback.call(thisArg, wrapValue(v), wrapValue(k), self),
    )
  },
  keys(obj) {
    track(obj, ITERATE_KEY)
    return makeIterator(obj.keys(), wrapValue)
  },
  values(obj) {
    track(obj, ITERATE_KEY)
    return makeIterator(obj.values(), wrapValue)
  },
  entries(obj) {
    track(obj, ITERATE_KEY)
    return makeIterator(obj.entries(), wrapEntry)
  },
}
mapMethods[Symbol.iterator] = mapMethods.entries

const setMethods = {
  has(obj, self, value) {
    value = toRaw(value)
    track(obj, value)
    return obj.has(value)
  },
  add(obj, self, value) {
    value = toRaw(value)
    if (!obj.has(value)) {
      obj.add(value)
      trigger(obj, value, 'add')
    }
    return self
  },
  delete(obj, self, value) {
    value = toRaw(value)
    const had = obj.has(value)
    const result = obj.delete(value)
    if (had) trigger(obj, value, 'delete')
    return result
  },
  clear(obj) {
    const had = obj.size > 0
    obj.clear()
    if (had) trigger(obj, undefined, 'clear')
  },
  forEach(obj, self, callback, thisArg) {
    track(obj, ITERATE_KEY)
    obj.forEach((v) => {
      const wrapped = wrapValue(v)
      callback.call(thisArg, wrapped, wrapped, self)
    })
  },
  values(obj) {
    track(obj, ITERATE_KEY)
    return makeIterator(obj.values(), wrapValue)
  },
  entries(obj) {
    track(obj, ITERATE_KEY)
    return makeIterator(obj.entries(), wrapEntry)
  },
}
setMethods.keys = setMethods.values
setMethods[Symbol.iterator] = setMethods.values

function collectionHandler(methods) {
  return {
    get(obj, key, receiver) {
      if (key === 'size') {
        track(obj, ITERATE_KEY)
        return obj.size
      }
      if (Object.prototype.hasOwnProperty.call(methods, key)) {
        const method = methods[key]
        return (...args) => method(obj, receiver, ...args)
      }
      const result = Reflect.get(obj, key, obj)
      return typeof result === 'function' && key !== 'constructor'
        ? result.bind(obj)
        : result
    },
  }
}

const mapHandler = collectionHandler(mapMethods)
const setHandler = collectionHandler(setMethods)

// ---- Date ----

const dateHandler = {
  get(obj, key, receiver) {
    const result = Reflect.get(obj, key, obj)
    if (typeof result !== 'function' || key === 'constructor') return result
    const isSetter = typeof key === 'string' && key.startsWith('set')
    return (...args) => {
      if (isSetter) {
        const before = obj.getTime()
        const out = result.apply(obj, args)
        if (!Object.is(before, obj.getTime())) trigger(obj, DATE_KEY, 'set')
        return out
      }
      track(obj, DATE_KEY)
      return result.apply(obj, args)
    }
  },
}

export function reactive(target) {
  if (!isReactiveTarget(target)) return target
  if (proxies.has(target)) return target
  const existing = reactiveMap.get(target)
  if (existing) return existing

  const kind = collectionKind(target)
  const handler =
    kind === 'map'
      ? mapHandler
      : kind === 'set'
        ? setHandler
        : kind === 'date'
          ? dateHandler
          : objectHandler

  const proxy = new Proxy(target, handler)
  reactiveMap.set(target, proxy)
  proxies.add(proxy)
  proxyToRaw.set(proxy, target)
  return proxy
}

// ---- tracking ----

// An owner that is not an effect (a root, a list row) or an effect that
// is building DOM it does not want to depend on sets `noTrack`: reads
// made while it is the active owner subscribe nothing. Effects created
// inside it still track their own reads.
function track(obj, key) {
  if (!activeEffect || activeEffect.noTrack) return
  if (activeEffect.once) {
    onceReads.add(obj)
    return
  }
  let depsMap = targetMap.get(obj)
  if (!depsMap) targetMap.set(obj, (depsMap = new Map()))
  let dep = depsMap.get(key)
  if (!dep) depsMap.set(key, (dep = new Set()))
  if (!dep.has(activeEffect)) {
    dep.add(activeEffect)
    activeEffect.deps.push(dep)
  }
}

// The server's last render of a page (ssr/environment.js): its effects run
// once and never again, so they subscribe to nothing, which is most of what
// a long list costs. Only what they read is noted: a write to any of it
// would have run one again, and `conflict` then says the page must be
// rendered with tracking after all. Computed values still track.
let onceReads = null
let onceEffects = false
let onceConflict = false
export const __tylixOnce = {
  begin() {
    onceReads = new Set()
    onceEffects = true
    onceConflict = false
  },
  // Effects made from here on track again; writes are still watched.
  built() {
    onceEffects = false
  },
  end() {
    onceReads = null
    onceEffects = false
    return onceConflict
  },
}

// ---- scheduling ----
//
// A write collects the effects that read what changed and queues them.
// Outside a batch the queue is flushed before the write returns, so the
// DOM is up to date on the next line, as it always was. Inside batch()
// (every event handler and every array method runs in one) the queue is
// flushed once, when the outermost batch ends: ten writes, one update,
// and no effect ever sees a half-finished change such as the hole a
// splice() leaves while it shifts items.
//
// The queue runs in creation order (each effect has an increasing id),
// so an {{#if}} or {{#each}} block that rebuilds runs before the effects
// inside it, which it disposes, instead of after them.
//
// A computed (memo) is not queued: a write marks it stale at once, so an
// action that writes state and then reads a computed reads a fresh one.

let nextOwnerId = 0
let batchDepth = 0
let flushing = false
let pendingEffects = []

function scheduleEffect(fn) {
  if (fn.queued) return
  fn.queued = true
  pendingEffects.push(fn)
}

function flushEffects() {
  if (flushing) return
  flushing = true
  let failed = false
  let firstError
  let rounds = 0
  try {
    while (pendingEffects.length) {
      if (++rounds > 1000) {
        pendingEffects.forEach((fn) => (fn.queued = false))
        pendingEffects = []
        throw new Error('Tylix: effects kept re-triggering each other (an effect writes state another effect reads, which writes it back)')
      }
      const list = pendingEffects
      pendingEffects = []
      if (list.length > 1) list.sort(byEffectId)
      for (const fn of list) {
        fn.queued = false
        if (!fn.active) continue
        // Run every queued effect even if one throws, then rethrow the
        // first error so a failing effect can't starve the others.
        try {
          fn()
        } catch (err) {
          if (!failed) {
            failed = true
            firstError = err
          }
        }
      }
    }
  } finally {
    flushing = false
  }
  if (failed) throw firstError
}

const byEffectId = (a, b) => a.id - b.id

function trigger(obj, key, type, newLength) {
  if (onceReads !== null && onceReads.has(obj)) onceConflict = true
  const depsMap = targetMap.get(obj)
  if (!depsMap) return

  const queued = new Set()
  const collect = (dep) => {
    if (dep) for (const fn of dep) queued.add(fn)
  }

  if (type === 'clear') {
    // Map/Set cleared: every reader of any key or of the contents.
    for (const dep of depsMap.values()) collect(dep)
  } else {
    collect(depsMap.get(key))

    if (type === 'add') {
      if (Array.isArray(obj)) {
        if (isIndexKey(key)) collect(depsMap.get('length'))
      } else {
        collect(depsMap.get(ITERATE_KEY))
      }
    } else if (type === 'delete' && !Array.isArray(obj)) {
      collect(depsMap.get(ITERATE_KEY))
    } else if (type === 'set' && obj instanceof Map) {
      // values() / entries() / forEach() readers see the new value.
      collect(depsMap.get(ITERATE_KEY))
    }

    // `arr.length = 0` / splice shrinking: readers of the removed
    // indices must hear about it too.
    if (Array.isArray(obj) && key === 'length' && newLength !== undefined) {
      for (const [k, dep] of depsMap) {
        if (isIndexKey(k) && Number(k) >= newLength) collect(dep)
      }
    }
  }

  batchDepth++
  try {
    for (const fn of queued) {
      if (!fn.active || fn === activeEffect) continue
      if (fn.stale) fn.stale()
      else scheduleEffect(fn)
    }
  } finally {
    batchDepth--
  }
  if (batchDepth === 0) flushEffects()
}

// Runs fn with the DOM updates of every write it makes held back until it
// returns, then applies them once. Returns what fn returns. An async fn
// is batched up to its first await; what it writes after that updates as
// it goes.
export function batch(fn) {
  batchDepth++
  try {
    return fn()
  } finally {
    batchDepth--
    if (batchDepth === 0) flushEffects()
  }
}

// Resolves once pendingEffects updates are on the page. Inside an event handler
// (which is batched) the DOM catches up when the handler returns, so an
// action that shows something and then needs its element awaits this
// first:  this.open = true; await nextTick(); input.focus()
export function nextTick() {
  return Promise.resolve()
}

// ---- effects and owners ----
//
// Every effect records (a) which dep Sets it's currently a member of,
// (b) which child effects were created while it was running (e.g. an
// {{#if}} block's branch re-creating its children's own effects on every
// rebuild) and (c) cleanup functions registered with onCleanup(). Before
// an effect re-runs, it detaches from every dep, disposes every child,
// recursively, and runs its cleanups. A disposed effect is skipped even
// if it is already queued, so a replaced block can never fire against
// DOM nodes that were already removed.
//
// The owner is fixed when an effect is created: an effect that re-runs
// while another one is running (a write inside an effect) is not adopted
// by it.

function makeOwner(fields) {
  return Object.assign({ id: nextOwnerId++, active: true, deps: [], children: [], cleanups: null, queued: false }, fields)
}

function cleanup(owner) {
  for (const dep of owner.deps) dep.delete(owner)
  owner.deps.length = 0
  if (owner.children.length) {
    const children = owner.children
    owner.children = []
    for (const child of children) disposeOwner(child)
  }
  if (owner.cleanups) {
    const cleanups = owner.cleanups
    owner.cleanups = null
    for (let i = cleanups.length - 1; i >= 0; i--) {
      try {
        cleanups[i]()
      } catch (err) {
        console.error('Tylix: a cleanup failed:', err)
      }
    }
  }
}

function disposeOwner(owner) {
  if (!owner.active) return
  owner.active = false
  cleanup(owner)
}

function createEffect(fn, detached) {
  let ran = false
  const wrapped = () => {
    if (!wrapped.active) return
    if (ran) cleanup(wrapped)
    ran = true
    const previousEffect = activeEffect
    const previousInstance = renderingInstance
    const previousBoundary = currentBoundary
    activeEffect = wrapped
    renderingInstance = wrapped.instance
    currentBoundary = wrapped.boundary
    try {
      return fn()
    } catch (err) {
      if (wrapped.boundary && wrapped.boundary.fail(err)) return
      throw err
    } finally {
      activeEffect = previousEffect
      renderingInstance = previousInstance
      currentBoundary = previousBoundary
    }
  }
  wrapped.instance = renderingInstance
  wrapped.boundary = currentBoundary
  wrapped.id = nextOwnerId++
  wrapped.active = true
  wrapped.deps = []
  wrapped.children = []
  wrapped.cleanups = null
  wrapped.queued = false
  wrapped.noTrack = false
  wrapped.once = onceEffects && !detached
  if (activeEffect && !detached) activeEffect.children.push(wrapped)
  return wrapped
}

export function effect(fn) {
  const wrapped = createEffect(fn, false)
  wrapped()
  return wrapped
}

// Stops an effect, its children and its cleanups for good.
export function stopEffect(effectFn) {
  if (effectFn) disposeOwner(effectFn)
}

// Registers fn to run when the current owner (the effect, row or root
// that is building this code) re-runs or is disposed. Returns false when
// nothing owns the current code, as at the top level of a page, which
// lives as long as the document.
export function onCleanup(fn) {
  if (!activeEffect) return false
  ;(activeEffect.cleanups ||= []).push(fn)
  return true
}

// Runs fn(dispose) under a new owner that belongs to no one and tracks
// nothing. Everything fn creates is disposed by disposeOwner().
export function createRoot(fn) {
  const owner = makeOwner({ noTrack: true })
  const previousEffect = activeEffect
  activeEffect = owner
  try {
    return fn(() => disposeOwner(owner))
  } finally {
    activeEffect = previousEffect
  }
}

// Runs fn with dependency tracking switched off, then restores it.
// Reads inside fn do NOT subscribe whichever effect happens to be
// running, which is what you want for one-off setup code that gets
// triggered from inside a render effect (capability init()).
export function untracked(fn) {
  const previousEffect = activeEffect
  activeEffect = null
  try {
    return fn()
  } finally {
    activeEffect = previousEffect
  }
}

// ---- computed ----
//
// memo(getter).value is getter()'s result, computed on first read and
// kept until something it read changes. A write marks it stale at once
// (and everything that read it); it is computed again on the next read,
// so a computed nobody reads costs nothing. A getter that reads no
// reactive state at all (Date.now(), say) is never cached: it runs on
// every read, as computed getters always did.
export function memo(getter) {
  const holder = { value: undefined, error: undefined }
  let dirty = true
  let volatile = false
  const runner = createEffect(() => {
    try {
      holder.value = getter()
      holder.error = undefined
    } catch (err) {
      holder.value = undefined
      holder.error = { err }
    }
  }, true)
  runner.stale = () => {
    if (dirty) return
    dirty = true
    trigger(holder, 'value', 'set')
  }
  return {
    get value() {
      if (volatile) return getter()
      if (dirty) {
        dirty = false
        runner()
        if (runner.deps.length === 0) {
          volatile = true
          disposeOwner(runner)
        }
      }
      track(holder, 'value')
      if (holder.error) throw holder.error.err
      return holder.value
    },
    stop() {
      disposeOwner(runner)
      volatile = true
    },
  }
}

// The cached value behind a component's `computed` entry: one memo per
// instance and name, made on first read.
export function computedOf(instance, name, getter) {
  let memos = instance.__memos
  if (!memos) {
    memos = {}
    Object.defineProperty(instance, '__memos', { value: memos, configurable: true })
  }
  const found = memos[name]
  if (found) return found.value
  const created = memo(getter)
  memos[name] = created
  return created.value
}

// A component's `watch` entry: handler(value, old) runs whenever read()
// gives a different value (Object.is) than last time, not for the value
// it has when the watch starts. It runs once per update however many
// writes that update made, after the page has been updated; it tracks
// nothing, and what it writes is one update. destroyInstance stops it.
export function watchOf(instance, read, handler, label) {
  if (instance.__destroyed) return
  let watches = instance.__watches
  if (!watches) {
    watches = []
    Object.defineProperty(instance, '__watches', { value: watches, configurable: true })
  }
  let started = false
  let old
  const runner = createEffect(() => {
    let value
    try {
      value = read()
    } catch (err) {
      console.error(`Tylix: watch ${label}: reading it failed:`, err)
      devReport(err, `watch ${label}`)
    }
    if (!started) {
      started = true
      old = value
      return
    }
    if (Object.is(value, old)) return
    const previous = old
    old = value
    const failed = (err) => {
      console.error(`Tylix: watch ${label} failed:`, err)
      devReport(err, `watch ${label}`)
    }
    untracked(() =>
      batch(() => {
        try {
          const result = handler(value, previous)
          if (result && typeof result.then === 'function') result.then(undefined, failed)
        } catch (err) {
          failed(err)
        }
      }),
    )
  }, true)
  watches.push(runner)
  runner()
}

// ---- load ----
//
// A `load` entry: data a page or component GETs from the API, as
// { data, ok, status, error, loading, refresh() }. A page awaits its loads
// (in __ready, after `needs`) before it renders, so the first render has
// the data, on the server too. A component renders at once (loading true),
// then fills in. In the browser the URL is watched once the page is up:
// when what it reads changes, the data is loaded again (an answer to an
// older URL is dropped), and a URL of null, undefined or false loads
// nothing.
//
// Server rendering renders the page twice (ssr/environment.js): the first
// pass loads, the second must render from the same answers, at once. The
// first pass keeps each answer by URL (loadAnswers), and the second
// starts from it. The browser does the same with the answers the server
// sent (__tylixTakeAnswer in hydrate.js), so the HTML is adopted as it is
// and nothing is fetched twice.
//
// Options (the 5th argument; `true` alone is { required: true }):
// - required: see loadFailure.
// - stream: nothing waits for it. It renders loading, on the server too,
//   whose second pass starts it and sends its answer after the page, as
//   for an {{#await}} block (__tylixAwaitServer). The browser adopts the
//   loading state, then loads (getting that answer, not the network).
// - every (ms): loads again that often while the page is up and the tab
//   is visible, and at once when the tab comes back after that long.
let loadAnswers = null

function loadKey(url) {
  try {
    const base = typeof location !== 'undefined' && location && location.href ? location.href : 'http://localhost/'
    const u = new URL(url, base)
    return u.origin === new URL(base).origin ? u.pathname + u.search : u.href
  } catch (e) {
    return String(url)
  }
}

// Each entry gets its own copy of the data: two loads of one URL share an
// answer, not what they do to it.
function answeredLoad(url) {
  const key = loadKey(url)
  let known
  if (typeof __tylixServer !== 'undefined' && __tylixServer) known = loadAnswers ? loadAnswers.get(key) : undefined
  else if (typeof __tylixTakeAnswer === 'function') known = __tylixTakeAnswer(key)
  if (!known) return undefined
  return { ...known, data: known.data == null ? known.data : JSON.parse(JSON.stringify(known.data)) }
}

export function loadOf(instance, name, url, request, options = false) {
  const opts = options === true ? { required: true } : options || {}
  const required = Boolean(opts.required)
  const stream = Boolean(opts.stream)
  const resource = reactive({ data: null, ok: false, status: 0, error: null, loading: false })
  let seq = 0
  let settled = false
  let pending = null
  let lastUrl
  let controller = null
  const server = typeof __tylixServer !== 'undefined' && __tylixServer
  const label = 'load ' + name

  const readUrl = () => {
    try {
      const value = url()
      return value == null || value === false ? null : String(value)
    } catch (err) {
      console.error('Tylix: ' + label + ': working out its URL failed:', err)
      devReport(err, label)
      return { failed: err }
    }
  }
  const fill = (result) =>
    batch(() => {
      resource.data = result.data === undefined ? null : result.data
      resource.ok = Boolean(result.ok)
      resource.status = result.status || 0
      resource.error = result.ok ? null : result.error || 'Request failed (HTTP ' + result.status + ')'
      resource.loading = false
    })
  const start = (target) => {
    const mine = ++seq
    lastUrl = target
    if (controller) controller.abort()
    controller = null
    if (target === null || (target && target.failed)) {
      settled = true
      pending = null
      fill(target ? { ok: false, status: 0, data: null, error: target.failed.message } : { ok: false, status: 0, data: null, error: null })
      return Promise.resolve()
    }
    resource.loading = true
    controller = !server && typeof AbortController !== 'undefined' ? new AbortController() : null
    const run = Promise.resolve(request(target, controller ? { signal: controller.signal } : {})).then((result) => {
      if (mine !== seq || instance.__destroyed) return
      if (server) {
        if (!loadAnswers) loadAnswers = new Map()
        loadAnswers.set(loadKey(target), result)
      }
      settled = true
      loadedAt = Date.now()
      fill(result)
    })
    pending = run
    return run
  }
  let loadedAt = 0

  // A known answer fills it now, before the first render (not a streamed
  // one: the server rendered it loading, and so does the browser).
  const first = untracked(readUrl)
  lastUrl = first
  if (first === null || (first && first.failed)) {
    start(first)
  } else {
    const known = stream ? undefined : answeredLoad(first)
    if (known) {
      settled = true
      loadedAt = Date.now()
      fill(known)
    } else {
      resource.loading = true
    }
  }
  // The server's second pass: start it, keep the page as it is, and send
  // the answer after the page (the fetch records it).
  const awaitHost = server && stream && typeof __tylixAwaitServer !== 'undefined' ? __tylixAwaitServer : null
  if (awaitHost) awaitHost.seen = true
  if (awaitHost && awaitHost.pass === 2 && typeof first === 'string') {
    const answered = Promise.resolve(request(first, {})).then(() => {
      if (awaitHost.streaming) awaitHost.dirty.add('$load')
    })
    awaitHost.wait(answered)
  }

  Object.defineProperty(toRaw(resource), 'refresh', {
    value: () => start(untracked(readUrl)),
    enumerable: false,
  })

  let entries = instance.__loadEntries
  if (!entries) {
    entries = []
    Object.defineProperty(instance, '__loadEntries', { value: entries, configurable: true })
    Object.defineProperty(instance, '__loads', { value: {}, configurable: true })
  }
  instance.__loads[name] = resource
  entries.push({
    name,
    required,
    resource,
    // __ready: the first load, unless an answer was known. A streamed one
    // starts in the browser and isn't waited for; on the server see above.
    ready: () => {
      if (stream) {
        if (!server && !settled && !pending) start(untracked(readUrl))
        return undefined
      }
      return settled ? undefined : pending || start(untracked(readUrl))
    },
    // In the browser, once the page is up: load again when the URL changes,
    // and every `every` ms.
    watch: () => {
      if (stream && !settled && !pending) start(untracked(readUrl))
      watchOf(instance, readUrl, (target) => (target === lastUrl ? undefined : start(target)), label)
      if (opts.every > 0) pollLoad(instance, opts.every, () => loadedAt, () => resource.loading, () => start(untracked(readUrl)))
    },
  })
  return resource
}

// `every`: a timer while the instance lives; ticks in a hidden tab, or
// soon after a load (a refresh(), a new URL), are skipped.
function pollLoad(instance, every, loadedAt, busy, load) {
  if (typeof window === 'undefined' || instance.__destroyed) return
  const doc = window.document
  const due = () => !busy() && Date.now() - loadedAt() >= every * 0.9
  const tick = () => {
    if (doc.visibilityState !== 'hidden' && due()) load()
  }
  const timer = setInterval(tick, every)
  const shown = () => {
    if (doc.visibilityState === 'visible' && due()) load()
  }
  doc.addEventListener('visibilitychange', shown)
  keepMountCleanup(instance, () => {
    clearInterval(timer)
    doc.removeEventListener('visibilitychange', shown)
  })
}

// The first `required` load that answered 4xx or 5xx: { name, status,
// message }, or null. The page then answers with the app's error page for
// that status instead of itself (the server render, runtime/page.js).
export function loadFailure(instance) {
  for (const e of instance.__loadEntries ?? []) {
    const status = e.resource.status
    if (e.required && status >= 400 && status <= 599) {
      return { name: e.name, status, message: e.resource.error || 'Request failed (HTTP ' + status + ')' }
    }
  }
  return null
}

// Every load of the instance, in parallel (a page's __ready awaits it).
export function loadsReady(instance) {
  const entries = instance.__loadEntries
  if (!entries) return undefined
  return Promise.all(entries.map((e) => e.ready()))
}

export function loadsWatch(instance) {
  const entries = instance.__loadEntries
  if (entries) for (const e of entries) e.watch()
}

// ---- persisted state ----
//
// `draft: "" persist` (localStorage) or `persist session`
// (sessionStorage): the field's value is saved as JSON under
// "tylix:Unit.field" whenever it changes (deep changes too: the watch
// reads the JSON), and read back when the page or component is made.
// Where the browser adopts the server's HTML, the server rendered the
// initial value, so the saved one is read back at mount instead (after
// adoption, as a normal update); loads that read it then load again.
// Storage that is missing, full or blocked is ignored.
export let __tylixPersistLater = false

function persistStore(kind) {
  try {
    const store = kind === 'session' ? window.sessionStorage : window.localStorage
    return store || null
  } catch {
    return null
  }
}

export function persistOf(instance, unit, entries) {
  if (typeof __tylixServer !== 'undefined' && __tylixServer) return
  if (typeof window === 'undefined') return
  const fields = entries.map(([name, kind]) => ({ name, store: persistStore(kind), key: 'tylix:' + unit + '.' + name }))
  const restore = () => {
    for (const f of fields) {
      if (!f.store) continue
      let raw = null
      try {
        raw = f.store.getItem(f.key)
      } catch {}
      if (raw == null) continue
      try {
        instance.__state[f.name] = JSON.parse(raw)
      } catch {
        // Not JSON (written by something else): keep the initial value.
      }
    }
  }
  const later = __tylixPersistLater || __tylixHydration !== null
  if (!later) restore()
  Object.defineProperty(instance, '__persist', {
    value: {
      start() {
        if (later) restore()
        for (const f of fields) {
          if (!f.store) continue
          watchOf(
            instance,
            () => JSON.stringify(instance.__state[f.name]),
            (json) => {
              try {
                if (json === undefined) f.store.removeItem(f.key)
                else f.store.setItem(f.key, json)
              } catch {}
            },
            f.name + ' (persist)',
          )
        }
      },
    },
    configurable: true,
  })
}

export function persistWatch(instance) {
  if (instance.__persist) instance.__persist.start()
}

// ---- error boundaries ----
//
// {{#try}}…{{#catch error, retry}}…{{/try}}: renderTry() builds the
// content. When something throws while it is built (a component's
// constructor or state, its render), in an effect it made later, or in a
// component's `needs` or onMount inside it, the content is disposed and
// renderCatch(error, retry) shows instead; retry() builds the content
// again. A throw in the catch content goes to the block around it.
// `{{ }}` errors don't get here: each expression catches its own.
//
// Server rendering: a block that failed on the server sends its id (like
// an {{#await}}'s) with the page, and the browser taking the page over
// starts it from the catch content, without running the content again.
export let __tylixTryServer = null
export let __tylixTryFailed = null
let tryCount = 0

export function tryBlock(start, end, renderTry, renderCatch, label) {
  const id = awaitDepth > 0 ? null : islandAwaits ? islandAwaits.prefix + 't' + (islandAwaits.t = (islandAwaits.t || 0) + 1) : 't' + tryCount++
  const holder = { v: 0 }
  const outer = currentBoundary
  let building = false
  const boundary = {
    active: true,
    failed: false,
    error: undefined,
    // true when it took the error.
    fail(err) {
      if (!boundary.active || boundary.failed) return outer ? outer.fail(err) : false
      boundary.failed = true
      boundary.error = err
      console.error(`Tylix: ${label} caught:`, err)
      if (typeof __tylixReport === 'function') __tylixReport({ type: 'error', where: label, message: String((err && err.message) || err) })
      if (!building) trigger(holder, 'v', 'set')
      return true
    },
  }
  onCleanup(() => {
    boundary.active = false
  })
  const fromServer = id !== null && __tylixHydration && __tylixTryFailed ? __tylixTryFailed.get(id) : undefined
  if (fromServer) {
    boundary.failed = true
    boundary.error = Object.assign(new Error(fromServer.message), { name: fromServer.name })
  }
  const retry = () => {
    if (!boundary.active || !boundary.failed) return
    boundary.failed = false
    boundary.error = undefined
    trigger(holder, 'v', 'set')
  }
  effect(() => {
    track(holder, 'v')
    removeBetween(start, end)
    const self = activeEffect
    self.noTrack = true
    let frag = null
    try {
      if (!boundary.failed) {
        // On the server, nodes are numbered as they are made: the ones a
        // failed build made are dropped, so their numbers are given back
        // (the browser starts from the catch content and never makes them).
        const counted = __tylixTryServer ? document.__count : undefined
        currentBoundary = boundary
        building = true
        try {
          frag = renderTry()
        } catch (err) {
          if (!boundary.failed) boundary.fail(err)
        } finally {
          building = false
          currentBoundary = outer
        }
        if (boundary.failed) {
          // What was built before the throw goes: its effects, its
          // components (their onDestroy runs).
          frag = null
          disposeOwned(self)
          if (counted !== undefined) document.__count = counted
          if (__tylixTryServer && id !== null) {
            const err = boundary.error
            __tylixTryServer.set(id, { name: String((err && err.name) || 'Error'), message: String((err && err.message) || err) })
          }
        }
      }
      if (boundary.failed && renderCatch) frag = renderCatch(boundary.error, retry)
    } finally {
      self.noTrack = false
    }
    if (frag && end.parentNode) end.parentNode.insertBefore(frag, end)
  })
}

// Disposes what an owner made in its current run (children, cleanups),
// keeping it and what it tracks.
function disposeOwned(owner) {
  const children = owner.children
  owner.children = []
  for (const child of children) disposeOwner(child)
  const cleanups = owner.cleanups
  owner.cleanups = null
  if (cleanups) {
    for (let i = cleanups.length - 1; i >= 0; i--) {
      try {
        cleanups[i]()
      } catch (err) {
        console.error('Tylix: a cleanup failed:', err)
      }
    }
  }
}

// The block a component mounting now is in, and where its later failures
// (needs, onMount) go: that block, or the console.
export function boundaryHere() {
  return currentBoundary
}

export function failTo(boundary, err, message) {
  if (boundary && boundary.fail(err)) return
  console.error(message, err)
  devReport(err, message)
}

// Dev only (`tylix dev` puts the overlay on the page): an error the runtime
// caught and logged also shows in the error overlay, placed in the .tyx file.
function devReport(err, where) {
  const overlay = typeof window !== 'undefined' ? window.__TYLIX_OVERLAY__ : undefined
  if (overlay && typeof overlay.report === 'function') {
    try {
      overlay.report(err, where)
    } catch (e) {}
  }
}

// ---- context (provide / inject) ----
//
// renderingAs(instance, build) builds an instance's template: components
// mounted meanwhile get it as their parent (instance.__parent). A page and
// a layout are roots. `inject x` reads the nearest ancestor that has
// `provide x`: its getter runs on every read, so a provided value stays
// reactive.
export function renderingAs(instance, build) {
  if (instance.__parent === undefined) {
    Object.defineProperty(instance, '__parent', { value: renderingInstance, configurable: true, writable: true })
  }
  const previous = renderingInstance
  renderingInstance = instance
  try {
    return build()
  } finally {
    renderingInstance = previous
  }
}

const NOT_PROVIDED = () => undefined
const warnedInjects = new Set()

export function injectOf(instance, name, fallback, label) {
  // Read before the parent is known (a state initial value): start from
  // whatever is being rendered, without remembering the answer.
  const known = instance.__parent !== undefined
  let found = known && instance.__injects ? instance.__injects[name] : undefined
  if (found === undefined) {
    found = NOT_PROVIDED
    for (let p = known ? instance.__parent : renderingInstance; p; p = p.__parent) {
      const read = typeof p.__provides === 'function' ? p.__provides(name) : null
      if (read) {
        found = read
        break
      }
    }
    if (known) {
      if (!instance.__injects) Object.defineProperty(instance, '__injects', { value: {}, configurable: true })
      instance.__injects[name] = found
    }
    if (found === NOT_PROVIDED && fallback === undefined && known && !warnedInjects.has(label + '\0' + name)) {
      warnedInjects.add(label + '\0' + name)
      console.warn(`Tylix: ${label} injects "${name}", but nothing above it provides it.`)
    }
  }
  return found === NOT_PROVIDED ? (fallback === undefined ? undefined : fallback()) : found()
}

// ---- component lifecycle ----

// Called when the block that rendered a component removes it: stops its
// computed values, runs the cleanup onMount returned and its onDestroy.
// ---- forms ----
//
// A `form` section's object: its fields (form.email, bound with
// bind:value), checked in the browser with @tylix/shared/validation's
// rules, the same rules and messages as the API's.
//   errors.<field>  the field's message: shown once the visitor has left
//                   the field (bind: tells the form) or tried to submit,
//                   then kept up to date as they type; a 422's message
//                   for the field until it changes
//   valid           every field passes, now
//   submit(url, options)  marks every field, and when they pass posts
//                   the values with useApi (options.method, ...); a 422's
//                   `errors` go on the fields, any other failure in
//                   form.error. Returns useApi's result.
//   values, dirty, touched, submitting, submitted, error, reset(),
//   validate() (shows every message; true when they all pass),
//   setErrors({ field: message })
// `rules` is the rule set (the runtime file's __tylixRules); `api` the
// request function (useApi).
export function formOf(
  instance,
  name,
  fields,
  rules = typeof __tylixRules !== 'undefined' ? __tylixRules : null,
  api = typeof useApi === 'function' ? useApi : null,
  route = null,
) {
  const names = Object.keys(fields)
  const schema = {}
  for (const field of names) schema[field] = rules ? fields[field].rules(rules) : []
  const start = () => {
    const out = {}
    for (const field of names) out[field] = fields[field].value()
    return out
  }
  let initial = start()
  const values = reactive({ ...initial })
  const state = reactive({ touched: {}, server: {}, submitted: false, submitting: false, error: null })

  // The field's message from its rules, or undefined.
  const problem = (field) => {
    if (!rules) return undefined
    const result = rules.validate(values, { [field]: schema[field] })
    return result.valid ? undefined : result.errors[field][0]
  }
  const shown = (field) => state.touched[field] || state.submitted

  const errors = {}
  for (const field of names) {
    Object.defineProperty(errors, field, {
      enumerable: true,
      get() {
        const server = state.server[field]
        if (server) return server
        return shown(field) ? problem(field) : undefined
      },
    })
  }

  const clearServer = (field) => {
    if (!toRaw(state.server)[field]) return
    const next = { ...toRaw(state.server) }
    delete next[field]
    state.server = next
  }
  const asMessages = (errs) => {
    const out = {}
    for (const key of Object.keys(errs || {})) {
      const value = errs[key]
      const message = Array.isArray(value) ? value[0] : value
      if (message) out[key] = String(message)
    }
    return out
  }
  const same = (a, b) => Object.is(a, b) || (typeof a === 'object' && typeof b === 'object' && JSON.stringify(a) === JSON.stringify(b))
  const snapshot = () => {
    const out = {}
    for (const field of names) out[field] = toRaw(values[field])
    return out
  }

  const form = {}
  for (const field of names) {
    Object.defineProperty(form, field, {
      enumerable: true,
      get: () => values[field],
      set: (value) => {
        values[field] = value
        clearServer(field)
      },
    })
  }
  Object.defineProperties(form, {
    errors: { value: errors },
    valid: { get: () => names.every((field) => !problem(field)) },
    values: { get: snapshot },
    dirty: { get: () => names.some((field) => !same(values[field], initial[field])) },
    touched: { get: () => state.touched },
    submitting: { get: () => state.submitting },
    submitted: { get: () => state.submitted },
    error: { get: () => state.error },
    validate: {
      value() {
        state.submitted = true
        return form.valid
      },
    },
    setErrors: {
      value(errs) {
        const messages = asMessages(errs)
        state.server = messages
        const other = Object.keys(messages).filter((key) => !names.includes(key))
        if (other.length) state.error = messages[other[0]]
      },
    },
    reset: {
      value() {
        batch(() => {
          initial = start()
          for (const field of names) values[field] = initial[field]
          state.touched = {}
          state.server = {}
          state.submitted = false
          state.error = null
        })
      },
    },
    submit: {
      async value(url, options = {}) {
        // submit({ params }) on a form from a route: its own URL.
        if (url && typeof url === 'object') {
          options = url
          url = undefined
        }
        if (!url && route) url = routeUrl(name, route.path, options.params)
        if (!url) throw new Error(`form ${name}: submit needs the URL to send it to, like ${name}.submit("/api/${name}")`)
        batch(() => {
          state.submitted = true
          state.error = null
        })
        if (!form.valid) return { ok: false, status: 0, data: null, error: 'The form has errors.', debug: null }
        if (!api) throw new Error(`form ${name}: no useApi to send it with`)
        state.submitting = true
        let result
        try {
          const { params: _params, ...rest } = options
          result = await api(url, { ...rest, method: rest.method || (route && route.method) || 'POST', body: rest.body ?? snapshot() })
        } finally {
          state.submitting = false
        }
        batch(() => {
          const errs = result && result.data && result.data.errors
          if (!result.ok && result.status === 422 && errs && typeof errs === 'object' && !Array.isArray(errs)) form.setErrors(errs)
          else if (!result.ok) state.error = result.error
          else state.server = {}
        })
        return result
      },
    },
    // bind:value on a field calls this when the visitor leaves the input.
    __touch: {
      value(field) {
        if (names.includes(field) && !toRaw(state.touched)[field]) state.touched = { ...toRaw(state.touched), [field]: true }
      },
    },
  })
  return form
}

// A route's path with its :name (or {name}) parts filled from params.
function routeUrl(form, path, params) {
  return path.replace(/:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)[^}]*\}/g, (_, colon, brace) => {
    const key = colon || brace
    const value = params && params[key]
    // "." and ".." would lead to another route, encoded or not.
    if (value === undefined || value === null || value === '' || /^\.\.?$/.test(value)) {
      throw new Error(`form ${form}: its route ${path} needs ${key}; send it with ${form}.submit({ params: { ${key}: … } })`)
    }
    return encodeURIComponent(String(value))
  })
}

export function destroyInstance(instance) {
  if (!instance || instance.__destroyed) return
  Object.defineProperty(instance, '__destroyed', { value: true, configurable: true })
  const memos = instance.__memos
  if (memos) for (const name of Object.keys(memos)) memos[name].stop()
  const watches = instance.__watches
  if (watches) for (const runner of watches) disposeOwner(runner)
  const fns = instance.__mountCleanups
  if (fns) {
    for (const fn of fns) {
      try {
        fn()
      } catch (err) {
        console.error('Tylix: the cleanup returned by onMount failed:', err)
      }
    }
  }
  if (typeof instance.__onDestroy === 'function') {
    try {
      const result = instance.__onDestroy()
      if (result && typeof result.then === 'function') {
        result.then(undefined, (err) => console.error('Tylix: onDestroy failed:', err))
      }
    } catch (err) {
      console.error('Tylix: onDestroy failed:', err)
    }
  }
  // The devtools stop listing it (runtime/devtoolsHook.js).
  const hook = typeof window !== 'undefined' ? window.__TYLIX_DEVTOOLS_HOOK__ : undefined
  if (hook && typeof hook.unregister === 'function') {
    try {
      hook.unregister(instance)
    } catch (err) {}
  }
}

// onMount may return a function: it runs when the component goes away.
// If it already went away while onMount was awaiting, it runs now.
export function keepMountCleanup(instance, result) {
  if (typeof result !== 'function') return
  if (instance.__destroyed) {
    result()
    return
  }
  let fns = instance.__mountCleanups
  if (!fns) {
    fns = []
    Object.defineProperty(instance, '__mountCleanups', { value: fns, configurable: true })
  }
  fns.push(result)
}

// ---- template blocks ----
//
// Every {{#if}} / {{#each}} block owns the DOM range BETWEEN two comment
// markers (start, end). `fx` is the effect function in scope where the
// block sits: inside an {{#each}} row whose item can change it is the
// row's own, which also follows the row.

// Set while the browser adopts server-rendered nodes (runtime/hydrate.js):
// a block's first render then finds its content already on screen, and
// must not clear it.
export let __tylixHydration = null

function removeBetween(start, end) {
  const parent = start.parentNode
  if (__tylixHydration || !parent || start.nextSibling === end) return
  // The block fills its parent (a list in its own <tbody> or <ul>, the
  // usual case): emptying the parent at once is far cheaper than removing
  // a thousand rows one by one.
  if (parent.firstChild === start && parent.lastChild === end) {
    parent.textContent = ''
    parent.appendChild(start)
    parent.appendChild(end)
    return
  }
  let node = start.nextSibling
  while (node && node !== end) {
    const next = node.nextSibling
    parent.removeChild(node)
    node = next
  }
}

// Empties a {{#await}} or {{@html}} range before it renders again.
export function clearRange(start, end) {
  if (__tylixHydration) return
  while (start.nextSibling && start.nextSibling !== end) start.nextSibling.remove()
}

// {{#await}}: promiseOf() is the block's expression and render(phase,
// value) builds its branch for "pending", "then" or "catch". One effect
// follows the expression and where its promise is, in a plain holder, then
// bumps a counter; the range effect reads the counter and renders the
// matching branch, so everything it creates has a normal owner and is
// disposed on the next run. A promise that settles after a newer one
// replaced it is ignored. `where` labels a rejection the block has no
// {{#catch}} for (null when it has one).
//
// Server rendering streams these blocks (ssr/environment.js,
// runtime/hydrate.js). Each block has an id, the same on the server and in
// the browser: its number among the blocks the page's first build makes
// ("0", "1"), or for a block inside another one's branch, that block's id
// and its number in that branch ("0.1"). The server renders a block's
// content without node numbers (__tylixAwaitServer), sends the page with
// it, then each block's content again as its promise settles. The browser
// never claims that content: it renders it itself, from the server's
// result for the block (__tylixAwaitRecords) instead of starting pending.
export let __tylixAwaitServer = null
export let __tylixAwaitRecords = null
let awaitScope = null
let awaitCount = 0
// Above 0 while an {{#await}} block's content renders.
let awaitDepth = 0
// Inside a lazy component's content (lazyBlock below): its blocks are
// numbered on their own ("i0:0", "i0:1"), since the browser builds them
// later than the rest of the page.
let islandAwaits = null

// Before a page's first build: {{#await}} and lazy component ids start
// again from "0".
export function __tylixResetIds() {
  tryCount = 0
  awaitCount = 0
  awaitScope = null
  islandCount = 0
  islandAwaits = null
}

export function awaitBlock(fx, start, end, promiseOf, render, where) {
  const id = awaitScope
    ? awaitScope.id + '.' + awaitScope.n++
    : islandAwaits
      ? islandAwaits.prefix + islandAwaits.n++
      : String(awaitCount++)
  const holder = { phase: 'pending', value: undefined, token: 0 }
  const signal = reactive({ n: 0 })
  const server = __tylixAwaitServer
  const record = __tylixAwaitRecords ? __tylixAwaitRecords.get(id) : undefined
  const bump = () =>
    untracked(() => {
      signal.n++
    })
  if (server) server.block(id, start, end)
  fx(() => {
    // The server's first pass only loads the page's own data.
    if (server && server.pass === 1) return
    const p = promiseOf()
    const token = ++holder.token
    if (p != null && typeof p.then === 'function') {
      if (token === 1 && record) {
        holder.phase = record[0]
        holder.value = record[1]
      } else {
        holder.phase = 'pending'
        holder.value = undefined
      }
      // Started from the server's result: the browser's own answer, when it
      // is the same, leaves what is on screen (and the blocks inside) be.
      const settle = (phase, value) => {
        if (holder.token !== token) return
        const same = token === 1 && record && record[0] === phase && __tylixSameValue(record[1], value)
        holder.phase = phase
        holder.value = value
        if (!same) bump()
      }
      const settled = Promise.resolve(p).then(
        (v) => settle('then', v),
        (e) => {
          if (holder.token !== token) return
          if (where) console.error(where, e)
          settle('catch', e)
        },
      )
      if (server) server.wait(settled)
    } else {
      holder.phase = 'then'
      holder.value = p
    }
    bump()
  })
  effect(() => {
    signal.n
    clearRange(start, end)
    const outer = awaitScope
    awaitScope = { id, n: 0 }
    awaitDepth++
    let frag
    try {
      const build = () => render(holder.phase, holder.value)
      if (server) frag = server.quietly(build)
      else if (__tylixHydration) {
        // The server's content was taken out (runtime/hydrate.js): this
        // one is new, and claims nothing.
        __tylixHydration.paused++
        try {
          frag = build()
        } finally {
          __tylixHydration.paused--
        }
      } else frag = build()
    } finally {
      awaitScope = outer
      awaitDepth--
    }
    if (frag && end.parentNode) end.parentNode.insertBefore(frag, end)
    if (server) server.rendered(id, holder.phase, holder.value)
  })
}

// <Name lazy />: a component mounted only when it comes into view (an
// island). render() mounts it and returns its node.
//
// In the browser, the block holds a placeholder (an empty <span>) and an
// IntersectionObserver mounts the component once that is within 200px of
// the viewport; without IntersectionObserver it mounts at once.
//
// With server rendering, the server renders it at once, but numbers its
// nodes on their own (__tylixIslandServer, ssr/environment.js) and sends
// them between <!--$i:ID--> and <!--$/i-->, with their own order
// (`islands` in the page's payload). The page's hydration leaves them be
// (runtime/hydrate.js); once they come into view, the component is built
// against them alone, adopting them as the page adopts its own nodes, or
// rendered again in their place if they don't match.
//
// Ids are the order lazy blocks are made in during the page's first
// build, the same on both sides. A lazy component inside another one, or
// inside an {{#await}} block's content, has no id and isn't an island of
// its own: inside another it mounts with it; inside an {{#await}} it
// mounts at once while the page is adopted (its content is rendered fresh
// then), and when it is seen otherwise.
export let __tylixIslandServer = null
export let __tylixIslandOrders = null
let islandCount = 0
let islandDepth = 0

// The `tylix` Trusted Types policy (CSP_TRUSTED_TYPES): what the framework
// itself writes as markup or loads as a script, and {{@html}} with
// sanitizeHtml() or trusted(). One per window; the dev overlay shares it.
export const __tylixTypes = (() => {
  if (typeof window === 'undefined' || !window.trustedTypes) return null
  const same = (value) => value
  try {
    return (window.__tylixPolicy ||= window.trustedTypes.createPolicy('tylix', { createHTML: same, createScript: same, createScriptURL: same }))
  } catch (err) {
    return null // a policy of the app's own that doesn't list it
  }
})()
export function __tylixMarkup(html) {
  return __tylixTypes ? __tylixTypes.createHTML(html) : html
}

// Template cloning (codegen/staticMarkup.js): the static markup of an
// element and what's below it, parsed once per document and cloned on
// every render. `size` is how many nodes the markup makes and `picks` the
// positions (in document order, root 0, ascending) of the ones the render
// code needs; it gets them back in that order.
//
// While the browser adopts a server render (runtime/hydrate.js), the clone
// is the server's nodes: the server numbered the clone's nodes in document
// order, one after another, as it does for anything it creates, so they
// are the next `size` numbers.
const __tylixTemplates = new WeakMap()

function __tylixTemplateOf(document, html, size) {
  let cache = __tylixTemplates.get(document)
  if (!cache) __tylixTemplates.set(document, (cache = new Map()))
  let root = cache.get(html)
  if (root) return root
  if (document.__tylixTemplate) {
    root = document.__tylixTemplate(html)
  } else {
    // The document's own createElement: while hydrating, document's create
    // methods hand out the server's nodes.
    const t = Object.getPrototypeOf(document).createElement.call(document, 'template')
    t.innerHTML = __tylixMarkup(html)
    root = t.content.firstChild
    if (!root || root.nextSibling || __tylixCountNodes(root) !== size) {
      throw new Error('Tylix: the browser parsed this template differently from the compiler: ' + html)
    }
  }
  cache.set(html, root)
  return root
}

function __tylixCountNodes(root) {
  let count = 0
  for (let n = root; n; n = __tylixNextNode(n, root)) count++
  return count
}

// The node after `n` in document order, staying inside `root`.
function __tylixNextNode(n, root) {
  if (n.firstChild) return n.firstChild
  while (n !== root && !n.nextSibling) n = n.parentNode
  return n === root ? null : n.nextSibling
}

export function __tylixClone(document, html, size, picks) {
  const template = __tylixTemplateOf(document, html, size)
  const H = __tylixHydration
  if (H && !H.paused) {
    const base = H.next
    H.next += size
    if (!H.failed) {
      const nodes = __tylixClaimClone(H, template, base, size)
      if (nodes) return picks.map((k) => nodes[k])
    }
  }
  const root = document.importNode(template, true)
  const out = new Array(picks.length)
  let p = 0
  let i = 0
  for (let n = root; p < picks.length; n = __tylixNextNode(n, root), i++) {
    if (i === picks[p]) out[p++] = n
  }
  return out
}

// The server's nodes numbered base .. base+size-1, checked against the
// template; null (and the hydration marked failed) when they differ.
function __tylixClaimClone(H, template, base, size) {
  const nodes = new Array(size)
  let i = 0
  for (let n = template; n; n = __tylixNextNode(n, template), i++) {
    const got = H.table.get(base + i)
    const same = got && got.nodeType === n.nodeType && (n.nodeType !== 1 || (got.localName === n.localName && got.namespaceURI === n.namespaceURI))
    if (!same) {
      const what = (x) => (!x ? 'nothing' : x.nodeType === 1 ? '<' + x.localName + '>' : x.nodeType === 3 ? 'text' : x.nodeType === 8 ? 'a comment' : 'a node')
      if (!H.failed) H.failed = 'expected ' + what(n) + ', found ' + what(got)
      return null
    }
    nodes[i] = got
  }
  for (let k = 0; k < size; k++) {
    H.claimed.add(nodes[k])
    // The root is placed by whatever inserts it; the rest are where the
    // server put them.
    if (k > 0) H.placed.add(nodes[k])
  }
  return nodes
}

// A template expression that threw (`post.date.toLocaleDateString()`
// while `post` is still null): logged with its template line, and
// `fallback` is shown instead, so the render goes on. Reads made before
// the throw are still tracked, so the effect runs again once the data is
// there.
export function __tylixFail(error, what, line, fallback) {
  console.error('Tylix: error in ' + what + (line ? ' at line ' + line : '') + ':', error)
  devReport(error, what)
  return fallback
}

// ---- element refs and actions ----
//
// bind:this="{{ input }}": set(value) writes the element (or a component's
// instance) when it is built; when it goes away, null is written back if
// the field still holds it (another row may have taken it over).
export function __tylixRef(value, get, set) {
  untracked(() => set(value))
  onCleanup(() => untracked(() => {
    if (get() === value) set(null)
  }))
}

// use:name="{{ value }}": call(el, value) runs a microtask after the
// element is built (so it is on the page), never on the server, tracking
// nothing. It may return a cleanup function, or { update(value),
// destroy() }. When the value changes the cleanup runs and the action is
// called again (or update is called); when the element goes away the
// cleanup (or destroy) runs. A throw goes to the {{#try}} around it.
export function __tylixUse(el, get, call, read, label) {
  if (typeof __tylixServer !== 'undefined' && __tylixServer) return
  const boundary = currentBoundary
  const fail = (err) => failTo(boundary, err, 'Tylix: ' + label + ' failed:')
  let alive = true
  let ready = false
  let latest
  let result = null
  const stop = () => {
    const r = result
    result = null
    try {
      if (typeof r === 'function') r()
      else if (r && typeof r.destroy === 'function') r.destroy()
    } catch (err) {
      fail(err)
    }
  }
  const run = (value) => {
    if (!alive) return
    untracked(() => {
      if (result && typeof result === 'object' && typeof result.update === 'function') {
        try {
          result.update(value)
        } catch (err) {
          fail(err)
        }
        return
      }
      stop()
      let fn
      try {
        fn = get()
      } catch (err) {
        fail(err)
        return
      }
      if (typeof fn !== 'function') {
        fail(new TypeError(label + ': the action is ' + (fn === undefined ? 'undefined' : 'not a function') + '; use: needs a function (element, value) => cleanup'))
        return
      }
      try {
        result = call(el, value)
      } catch (err) {
        fail(err)
      }
    })
  }
  effect(() => {
    const value = read ? read() : undefined
    if (ready) run(value)
    else latest = value
  })
  onCleanup(() => {
    alive = false
    stop()
  })
  queueMicrotask(() => {
    if (!alive) return
    ready = true
    run(latest)
  })
}

export function lazyBlock(start, end, render, name) {
  const server = __tylixIslandServer
  const id = islandDepth > 0 || awaitDepth > 0 ? null : String(islandCount++)
  const packed = id !== null && __tylixIslandOrders ? __tylixIslandOrders.get(id) : undefined
  const adopting = !!__tylixHydration
  let adopt = adopting && packed !== undefined ? packed : null
  // Its {{#await}} blocks' results, for when it is built.
  let records = null
  if (adopt && __tylixAwaitRecords) {
    records = new Map()
    for (const [key, value] of __tylixAwaitRecords) if (key.startsWith('i' + id + ':')) records.set(key, value)
  }
  const shown = reactive({ on: !!server || islandDepth > 0 || (adopting && adopt === null) })

  const run = () => {
    const outer = islandAwaits
    const outerRecords = __tylixAwaitRecords
    islandAwaits = id !== null ? { prefix: 'i' + id + ':', n: 0 } : outer
    if (records) __tylixAwaitRecords = records
    islandDepth++
    try {
      return render()
    } finally {
      islandDepth--
      islandAwaits = outer
      if (records) __tylixAwaitRecords = outerRecords
    }
  }
  const place = (node) => {
    if (node && end.parentNode) end.parentNode.insertBefore(node, end)
  }

  effect(() => {
    if (!shown.on) return
    // Owned by this effect, tracking nothing: a prop read while it mounts
    // doesn't mount it again.
    let dispose = null
    const build = (fn) => createRoot((d) => ((dispose = d), fn()))
    onCleanup(() => dispose && dispose())
    if (adopt !== null) {
      const order = adopt
      adopt = null
      const inside = (node) => start.compareDocumentPosition(node) & 4 && end.compareDocumentPosition(node) & 2
      const restoreTyped = __tylixTyped.keepTyped(document, inside)
      const problem = __tylixAdoptIsland(start, end, order, () => build(() => place(run())))
      if (typeof __tylixReport === 'function') __tylixReport({ type: 'island', component: name, adopted: !problem, reason: problem || undefined })
      if (problem) {
        if (dispose) dispose()
        removeBetween(start, end)
        build(() => place(run()))
      }
      restoreTyped()
      return
    }
    removeBetween(start, end)
    if (server && id !== null) build(() => place(server(id, start, end, run)))
    else build(() => place(run()))
  })

  if (!shown.on) {
    // Watch the server's nodes, or a placeholder until it mounts.
    let targets = []
    if (adopting) {
      for (let n = start.nextSibling; n && n !== end; n = n.nextSibling) if (n.nodeType === 1) targets.push(n)
    } else {
      const holder = document.createElement('span')
      holder.setAttribute('data-tylix-lazy', name)
      end.parentNode.insertBefore(holder, end)
      targets = [holder]
    }
    const stop = __tylixWhenSeen(targets.length ? targets : [start.parentNode], () => {
      shown.on = true
    })
    onCleanup(stop)
  }
}

// Calls show() once any of `targets` is within 200px of the viewport (at
// once without IntersectionObserver). Returns a function that stops
// watching. Targets are watched from the next microtask, once the block
// they are in has been put in the page.
let lazyObserver = null
const lazyWatched = new Map() // element -> watcher
function __tylixWhenSeen(targets, show) {
  if (typeof IntersectionObserver !== 'function') {
    show()
    return () => {}
  }
  const watcher = { targets, show, done: false }
  const stop = () => {
    watcher.done = true
    for (const t of targets) {
      if (lazyWatched.get(t) === watcher) {
        lazyWatched.delete(t)
        if (lazyObserver) lazyObserver.unobserve(t)
      }
    }
  }
  watcher.stop = stop
  if (!lazyObserver) {
    lazyObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          const w = lazyWatched.get(entry.target)
          if (!w || w.done) continue
          w.stop()
          w.show()
        }
      },
      { rootMargin: '200px' },
    )
  }
  Promise.resolve().then(() => {
    if (watcher.done) return
    for (const t of targets) {
      if (!t) continue
      lazyWatched.set(t, watcher)
      lazyObserver.observe(t)
    }
  })
  return stop
}

// ---- transitions ----
//
// transition:fade, in:fly, out:slide and animate:flip on an element.
// The element registers with the block it belongs to (the {{#if}} branch
// or {{#each}} row being built, not one further out: transitions are
// local), and the block plays them: the enter animation after it inserts
// the content, the leave animation before it removes it (the nodes stay
// on screen, out of the block's bookkeeping, until it ends). Nothing
// plays on a block's first build, while the browser adopts server HTML,
// on the server, without el.animate, or with prefers-reduced-motion.
// Web Animations only: no CSS to ship.
let transitionScope = null

// `custom` (transition:pop, in:receive): returns the function, read when
// the transition plays.
export function __tylixTransition(el, kind, name, options, custom) {
  if (transitionScope) transitionScope.push({ el, kind, name, options, custom: custom || null })
}

// Runs build() collecting the transitions of what it builds.
function withTransitions(build) {
  const list = []
  const previous = transitionScope
  transitionScope = list
  try {
    return [build(), list]
  } finally {
    transitionScope = previous
  }
}

function motionAllowed(el) {
  if (__tylixHydration || typeof el.animate !== 'function') return false
  const view = el.ownerDocument && el.ownerDocument.defaultView
  return !(view && typeof view.matchMedia === 'function' && view.matchMedia('(prefers-reduced-motion: reduce)').matches)
}

// Keyframes from hidden to shown; leaving plays them backwards.
const TRANSITIONS = {
  fade: (el, style) => [{ opacity: 0 }, { opacity: style.opacity }],
  scale: (el, style, o) => [
    { opacity: 0, transform: `scale(${o.start ?? 0.95})` },
    { opacity: style.opacity, transform: style.transform === 'none' ? 'scale(1)' : style.transform },
  ],
  fly: (el, style, o) => [
    { opacity: 0, transform: `translate(${o.x ?? 0}px, ${o.y ?? 8}px)` },
    { opacity: style.opacity, transform: style.transform === 'none' ? 'translate(0, 0)' : style.transform },
  ],
  slide: (el, style) => {
    const zero = { height: '0px', paddingTop: '0px', paddingBottom: '0px', marginTop: '0px', marginBottom: '0px', borderTopWidth: '0px', borderBottomWidth: '0px' }
    const full = {}
    for (const key of Object.keys(zero)) full[key] = style[key]
    return [zero, full]
  },
}

function optionsOf(entry) {
  if (!entry.options) return {}
  try {
    return entry.options() || {}
  } catch (err) {
    console.error(`Tylix: error in the options of ${entry.kind}:${entry.name}:`, err)
    return {}
  }
}

// Plays one transition; the Animation (or something with its `finished`),
// or null when nothing plays.
function playTransition(entry, direction) {
  const el = entry.el
  if (!motionAllowed(el)) return null
  const o = optionsOf(entry)
  if (entry.custom) return playCustom(entry, direction, o)
  const make = TRANSITIONS[entry.name]
  if (!make) return null
  const view = el.ownerDocument.defaultView
  const style = view.getComputedStyle(el)
  const animation = animateFrames(entry, direction, make(el, style, o), o)
  if (animation && entry.name === 'slide') {
    const overflow = el.style.overflow
    el.style.overflow = 'hidden'
    const restore = () => {
      el.style.overflow = overflow
    }
    animation.finished.then(restore, restore)
  }
  return animation
}

// Keyframes from hidden to shown, played forwards (in) or backwards (out).
function animateFrames(entry, direction, frames, o) {
  if (direction === 'out') frames = frames.slice().reverse()
  try {
    return entry.el.animate(frames, {
      duration: o.duration ?? 200,
      delay: o.delay ?? 0,
      easing: o.easing ?? (direction === 'in' ? 'cubic-bezier(0.2, 0, 0, 1)' : 'cubic-bezier(0.4, 0, 1, 1)'),
      fill: direction === 'out' ? 'forwards' : 'backwards',
    })
  } catch (err) {
    console.error(`Tylix: ${entry.kind}:${entry.name} could not play:`, err)
    return null
  }
}

// transition:pop: pop(element, options) gives keyframes from hidden to
// shown, or { keyframes, duration, delay, easing }, or a promise of
// either (crossfade waits for the other side), or nothing (no animation).
// Its own duration, delay and easing win over the template's options.
function playCustom(entry, direction, o) {
  let fn
  try {
    fn = entry.custom()
  } catch (err) {
    console.error(`Tylix: ${entry.kind}:${entry.name}:`, err)
    return null
  }
  if (typeof fn !== 'function') {
    console.error(`Tylix: ${entry.kind}:${entry.name} is not a transition: it should be a function (element, options) that returns keyframes, but it is ${fn === null ? 'null' : typeof fn}.`)
    return null
  }
  let result
  try {
    result = fn(entry.el, Object.assign({}, o, { direction }))
  } catch (err) {
    console.error(`Tylix: ${entry.kind}:${entry.name} failed:`, err)
    return null
  }
  const start = (spec) => {
    if (!spec) return null
    const frames = Array.isArray(spec) ? spec : spec.keyframes
    if (!Array.isArray(frames) || frames.length === 0) {
      console.error(`Tylix: ${entry.kind}:${entry.name} returned no keyframes: return an array of keyframes, or { keyframes, duration, easing }.`)
      return null
    }
    const timing = Array.isArray(spec) ? o : Object.assign({}, o, pickTiming(spec))
    return animateFrames(entry, direction, frames, timing)
  }
  if (result && typeof result.then === 'function') {
    // The element stays as it is until the keyframes are known (within
    // the same frame for crossfade, which settles in a microtask).
    const finished = Promise.resolve(result).then(
      (spec) => {
        const animation = entry.el.isConnected ? start(spec) : null
        return animation ? animation.finished : undefined
      },
      (err) => console.error(`Tylix: ${entry.kind}:${entry.name} failed:`, err),
    )
    return { finished }
  }
  return start(result)
}

function pickTiming(spec) {
  const timing = {}
  for (const key of ['duration', 'delay', 'easing']) if (spec[key] !== undefined) timing[key] = spec[key]
  return timing
}

// const [send, receive] = crossfade({ duration, easing, fallback }):
// out:send="{{ { key: todo.id } }}" on an element leaving one list and
// in:receive="{{ { key: todo.id } }}" on the one arriving in another
// pair up by key in the same update: each moves from (or to) the other's
// place and size while it fades. An element without a partner plays
// `fallback` (a transition function; a fade by default).
export function crossfade(defaults = {}) {
  const leaving = new Map()
  const arriving = new Map()
  let queued = false
  const durationFor = (distance) => {
    const d = defaults.duration
    if (typeof d === 'function') return d(distance)
    if (typeof d === 'number') return d
    return Math.max(200, Math.min(500, Math.sqrt(distance) * 30))
  }
  const alone = (el, o) => {
    if (typeof defaults.fallback === 'function') return defaults.fallback(el, o)
    const view = el.ownerDocument.defaultView
    return { keyframes: [{ opacity: 0 }, { opacity: view.getComputedStyle(el).opacity }], duration: typeof defaults.duration === 'number' ? defaults.duration : 200 }
  }
  // `el` as it is shown, and hidden: at the other element's place and size.
  const moved = (el, other) => {
    const own = el.getBoundingClientRect()
    const dx = other.left - own.left
    const dy = other.top - own.top
    const sx = own.width ? other.width / own.width : 1
    const sy = own.height ? other.height / own.height : 1
    const view = el.ownerDocument.defaultView
    const style = view.getComputedStyle(el)
    const shown = style.transform === 'none' ? '' : ' ' + style.transform
    return {
      keyframes: [
        { transformOrigin: '0 0', opacity: 0, transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})${shown}` },
        { transformOrigin: '0 0', opacity: style.opacity, transform: shown.trim() || 'none' },
      ],
      duration: durationFor(Math.sqrt(dx * dx + dy * dy)),
      easing: defaults.easing ?? 'cubic-bezier(0.2, 0, 0, 1)',
    }
  }
  const settle = () => {
    queued = false
    const sides = [...leaving.values(), ...arriving.values()]
    const rects = new Map(sides.map((side) => [side, side.el.getBoundingClientRect()]))
    for (const [key, out] of leaving) {
      const partner = arriving.get(key)
      if (!partner) continue
      out.resolve(moved(out.el, rects.get(partner)))
      partner.resolve(moved(partner.el, rects.get(out)))
      out.done = partner.done = true
    }
    for (const side of sides) if (!side.done) side.resolve(alone(side.el, side.o))
    leaving.clear()
    arriving.clear()
  }
  const side = (waiting) => (el, o = {}) => {
    if (o.key === undefined) return alone(el, o)
    return new Promise((resolve) => {
      const before = waiting.get(o.key)
      if (before) before.resolve(alone(before.el, before.o))
      waiting.set(o.key, { el, o, resolve, done: false })
      if (!queued) {
        queued = true
        queueMicrotask(settle)
      }
    })
  }
  return [side(leaving), side(arriving)]
}

function playIntros(list) {
  for (const entry of list) if (entry.kind === 'transition' || entry.kind === 'in') playTransition(entry, 'in')
}

// Plays the leave animations of `list`; calls done() once they have all
// ended, or returns false (and never calls it) when none plays.
function playOutros(list, done) {
  const running = []
  for (const entry of list) {
    if (entry.kind !== 'transition' && entry.kind !== 'out') continue
    const animation = playTransition(entry, 'out')
    if (animation) running.push(animation.finished.catch(noopFn))
  }
  if (!running.length) return false
  Promise.all(running).then(done)
  return true
}

function nodesBetween(start, end) {
  const nodes = []
  for (let n = start.nextSibling; n && n !== end; n = n.nextSibling) nodes.push(n)
  return nodes
}

function detach(nodes) {
  for (const node of nodes) if (node.parentNode) node.parentNode.removeChild(node)
}

// animate:flip: where each row's element was before a reorder, and the
// move from there to where it is now, played as a transform.
function flipFrom(entry, before) {
  const el = entry.el
  if (!before || !el.isConnected || !motionAllowed(el)) return
  const after = el.getBoundingClientRect()
  const dx = before.left - after.left
  const dy = before.top - after.top
  if (!dx && !dy) return
  const o = optionsOf(entry)
  try {
    el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'translate(0, 0)' }], {
      duration: o.duration ?? 250,
      easing: o.easing ?? 'cubic-bezier(0.2, 0, 0, 1)',
    })
  } catch (err) {
    console.error('Tylix: animate:flip could not play:', err)
  }
}

// A leaving row in a list with animate:flip is taken out of the flow
// where it stands, so the rows after it can move into its place while it
// leaves.
function fixPosition(el) {
  const parent = el.offsetParent
  if (!parent) return
  const box = el.getBoundingClientRect()
  const frame = parent.getBoundingClientRect()
  const style = el.ownerDocument.defaultView.getComputedStyle(el)
  el.style.position = 'absolute'
  el.style.top = `${box.top - frame.top + parent.scrollTop - parseFloat(style.marginTop || 0)}px`
  el.style.left = `${box.left - frame.left + parent.scrollLeft - parseFloat(style.marginLeft || 0)}px`
  el.style.width = `${box.width}px`
  el.style.height = `${box.height}px`
}

// {{#if}} / {{#else if}} / {{#else}}: choose() returns which branch shows
// (-1 for none) and render(i) builds it. The branch is rebuilt only when
// a different one is chosen, not every time something its condition
// reads changes.
export function ifBlock(fx, start, end, choose, render) {
  const holder = { i: undefined }
  let first = true
  let build = null
  let building = false
  fx(() => {
    const i = choose()
    if (first) {
      first = false
      holder.i = i
    } else if (!Object.is(i, holder.i)) {
      holder.i = i
      // Now, not queued: the effects inside the branch that is going may be
      // later in this same update, and would read what just became null.
      // (Queued when it is this block's own content that changed it.)
      if (build && !building) build()
      else trigger(holder, 'i', 'set')
    }
  })
  // The transitions of the branch on screen, and the nodes of branches
  // still playing their leave animation.
  let shown = null
  const leaving = new Set()
  let built = false
  build = effect(() => {
    track(holder, 'i')
    building = true
    if (shown && shown.length && built) {
      const nodes = nodesBetween(start, end).filter((n) => !leaving.has(n))
      for (const n of nodes) leaving.add(n)
      const gone = () => {
        detach(nodes)
        for (const n of nodes) leaving.delete(n)
      }
      if (!playOutros(shown, gone)) gone()
    } else if (leaving.size) {
      detach(nodesBetween(start, end).filter((n) => !leaving.has(n)))
    } else {
      removeBetween(start, end)
    }
    const self = activeEffect
    self.noTrack = true
    let frag
    let list
    try {
      ;[frag, list] = withTransitions(() => render(holder.i))
    } finally {
      self.noTrack = false
      building = false
    }
    if (frag && end.parentNode) end.parentNode.insertBefore(frag, end)
    if (built && list.length) playIntros(list)
    shown = list
    built = true
  })
}

// <Portal to="body">…</Portal>: the content is built where the tag is (its
// state, context and transitions are the block's) and placed at the end
// of `to` (a selector, or an element). It goes with the block, after
// any leave animation the block started on it; a new `to` moves it by
// building it again there. The server renders only the anchor, so a
// server render and its adoption never see the content: the browser
// builds it as new nodes.
export function portalBlock(fx, anchor, target, render, label) {
  if (typeof __tylixServer !== 'undefined' && __tylixServer) return
  const holder = { t: undefined }
  let first = true
  fx(() => {
    const t = target()
    if (first) {
      first = false
      holder.t = t
    } else if (!Object.is(t, holder.t)) {
      holder.t = t
      trigger(holder, 't', 'set')
    }
  })
  effect(() => {
    track(holder, 't')
    const to = holder.t
    const self = activeEffect
    self.noTrack = true
    let frag
    try {
      if (__tylixHydration) {
        __tylixHydration.paused++
        try {
          frag = render()
        } finally {
          __tylixHydration.paused--
        }
      } else frag = render()
    } finally {
      self.noTrack = false
    }
    const nodes = Array.from(frag.childNodes)
    let gone = false
    // The target may be in the page being built, which is in the document
    // once this update is over: then look again.
    const place = (last) => {
      if (gone) return true
      const doc = anchor.ownerDocument || document
      let el = null
      try {
        el = typeof to === 'string' ? doc.querySelector(to) : to
      } catch (err) {
        console.warn('Tylix: ' + label + ': "' + to + '" is not a selector; its content is not shown.')
        return true
      }
      if (el && typeof el.appendChild === 'function') {
        el.appendChild(frag)
        return true
      }
      if (last) {
        console.warn('Tylix: ' + label + ': ' + (typeof to === 'string' ? 'no element matches "' + to + '"' : '`to` is not an element') + '; its content is not shown.')
      }
      return false
    }
    if (!place(false)) queueMicrotask(() => place(true))
    onCleanup(() => {
      gone = true
      portalLeave(nodes)
    })
  })
}

// A block that removes a portal plays its leave animations in the same
// update, after its content was disposed: look once that update is over.
function portalLeave(nodes) {
  queueMicrotask(() => {
    const running = []
    for (const n of nodes) {
      if (n.nodeType !== 1 || typeof n.getAnimations !== 'function') continue
      for (const a of n.getAnimations({ subtree: true })) running.push(a.finished.catch(noopFn))
    }
    if (running.length) Promise.all(running).then(() => detach(nodes))
    else detach(nodes)
  })
}

// {{@render snippet(a, b)}}: build(call) builds the snippet once. Like a
// keyed {{#each}} row, `call` carries the arguments (call.args); when one
// of them becomes a different value, call.sync() re-reads them and the
// effects made with call.effect run again, so the snippet's DOM stays.
export function renderSnippet(fx, getArgs, build) {
  const holder = { v: 0 }
  const call = { args: undefined, sync: noopFn }
  call.track = () => track(holder, 'v')
  call.effect = (fn) =>
    fx(() => {
      track(holder, 'v')
      return fn()
    })
  let first = true
  fx(() => {
    const args = getArgs()
    if (first) {
      first = false
      call.args = args
      return
    }
    if (args.length === call.args.length && args.every((a, k) => Object.is(a, call.args[k]))) return
    call.args = args
    call.sync()
    trigger(holder, 'v', 'set')
  })
  return build(call)
}

// {{#each}}: rows are matched to items by key (the item itself, or the
// `key` expression), so a row whose item is still in the list keeps its
// DOM, its focus and its components; new items get new rows, rows whose
// item left are disposed, and moved rows are moved (as few as possible).
//
// renderRow(row) builds a row from row.item and row.index. When `track`
// is set (a `key` expression, so the item behind a key can be replaced,
// or an index variable, which shifts), the row re-renders its bindings
// when they change: its code calls row.sync() to re-read them and uses
// row.effect, which follows the row.
//
// options.virtual (`virtual 32`: a function returning the row height in
// pixels) renders only the rows in view, plus a few, between two spacers
// that stand for the rest (virtualWindow below). The rows then sit
// between the spacers instead of the markers.
export function eachBlock(fx, start, end, getList, keyOf, renderRow, options = {}) {
  const followRow = !!options.track
  const renderElse = options.renderElse || null
  const virtual = options.virtual ? virtualWindow(start, end, options.virtual, options.spacer || 'div') : null
  if (virtual) {
    start = virtual.top
    end = virtual.bottom
  }
  let rows = []
  let elseRow = null
  let built = false
  // Set once a row has a leave animation or animate:flip: removing rows
  // then goes row by row, never by emptying the range at once.
  let animated = false
  let flips = false

  const rowNodes = (row) => {
    const nodes = []
    for (let node = row.first; node; node = node.nextSibling) {
      nodes.push(node)
      if (node === row.last) break
    }
    return nodes
  }

  const removeRow = (row) => {
    const list = row.transitions
    if (list && list.length && built) {
      const nodes = rowNodes(row)
      if (flips && nodes.length === 1 && nodes[0].nodeType === 1 && list.some((e) => e.kind !== 'animate')) fixPosition(nodes[0])
      row.dispose()
      if (playOutros(list, () => detach(nodes))) return
      detach(nodes)
      return
    }
    const parent = row.first.parentNode
    if (parent) {
      if (row.first === row.last) parent.removeChild(row.first)
      else {
        let node = row.first
        while (node) {
          const next = node.nextSibling
          parent.removeChild(node)
          if (node === row.last) break
          node = next
        }
      }
    }
    row.dispose()
  }

  const moveRow = (row, parent, before) => {
    if (row.first === row.last) {
      parent.insertBefore(row.first, before)
      return
    }
    let node = row.first
    while (node) {
      const next = node.nextSibling
      parent.insertBefore(node, before)
      if (node === row.last) break
      node = next
    }
  }

  const build = (row, render) =>
    createRoot((disposeRow) => {
      row.dispose = disposeRow
      // Rows scrolled into a virtual list's window are not new: no
      // transitions there.
      const [frag, list] = virtual ? [render(row), null] : withTransitions(() => render(row))
      if (list && list.length) {
        row.transitions = list
        for (const entry of list) {
          if (entry.kind === 'animate') flips = true
          if (entry.kind !== 'in') animated = true
        }
      }
      if (!frag.firstChild) frag.appendChild(start.ownerDocument.createTextNode(''))
      row.first = frag.firstChild
      row.last = frag.lastChild
      return frag
    })

  const createRow = (item, index, key) => {
    const row = { key, item, index, first: null, last: null, dispose: null, sync: noopFn, effect: fx, track: noopFn }
    if (followRow) {
      const holder = { v: 0 }
      row.holder = holder
      row.track = () => track(holder, 'v')
      row.effect = (fn) =>
        fx(() => {
          track(holder, 'v')
          return fn()
        })
    }
    return { row, frag: build(row, renderRow) }
  }

  const updateRow = (row, item, index) => {
    if (!followRow) return
    if (Object.is(row.item, item) && row.index === index) return
    row.item = item
    row.index = index
    row.sync()
    trigger(row.holder, 'v', 'set')
  }

  onCleanup(() => {
    for (const row of rows) row.dispose()
    rows = []
    if (elseRow) elseRow.dispose()
    elseRow = null
  })

  // Index of the first row shown (above 0 only in a virtual list).
  let offset = 0

  fx(() => {
    let list
    try {
      const value = getList()
      list = value == null ? [] : Array.isArray(value) ? value.slice() : Array.from(value)
    } catch (err) {
      console.error('Tylix: error in {{#each}} list:', err)
      list = []
    }
    let anchor = null
    if (virtual) {
      anchor = virtual.hold()
      const all = list
      const [from, to] = virtual.range(all.length, keyOf ? (i) => keyOf(all[i], i) : null)
      offset = from
      list = list.slice(from, to)
    }
    const keys = keyOf ? list.map((item, i) => keyOf(item, i + offset)) : list
    const self = activeEffect
    self.noTrack = true
    try {
      // animate:flip: where the rows are before they move.
      const before = flips && built ? rows.map((row) => row.transitions && row.transitions.map((e) => (e.kind === 'animate' ? e.el.getBoundingClientRect() : null))) : null
      const kept = before ? new Map(rows.map((row, k) => [row, before[k]])) : null
      batch(() => reconcile(list, keys))
      if (virtual) virtual.rendered(rows, offset, anchor)
      if (kept) {
        for (const row of rows) {
          const rects = kept.get(row)
          if (rects) row.transitions.forEach((entry, k) => entry.kind === 'animate' && flipFrom(entry, rects[k]))
        }
      }
    } finally {
      self.noTrack = false
    }
    built = true
  })

  const removeAll = () => {
    if (animated) for (const row of rows) removeRow(row)
    else {
      removeBetween(start, end)
      for (const row of rows) row.dispose()
    }
  }

  function reconcile(list, keys) {
    const parent = end.parentNode
    const count = list.length

    if (count === 0) {
      if (rows.length) {
        removeAll()
        rows = []
      }
      if (renderElse && !elseRow) {
        elseRow = { first: null, last: null, dispose: null }
        const frag = build(elseRow, renderElse)
        if (parent) parent.insertBefore(frag, end)
      }
      return
    }
    if (elseRow) {
      removeRow(elseRow)
      elseRow = null
    }

    // Old rows by key; duplicates queue up in their old order.
    const pool = new Map()
    rows.forEach((row, at) => {
      row.at = at
      const same = pool.get(row.key)
      if (same) same.push(row)
      else pool.set(row.key, [row])
    })
    const next = new Array(count)
    let reused = 0
    for (let i = 0; i < count; i++) {
      const same = pool.get(keys[i])
      const row = same && same.shift()
      if (row) {
        if (same.length === 0) pool.delete(keys[i])
        next[i] = row
        reused++
      }
    }
    // Rows whose key is gone.
    if (reused === 0 && rows.length) removeAll()
    else {
      for (const same of pool.values()) for (const row of same) removeRow(row)
    }

    // Nothing kept: build every row into one fragment.
    if (reused === 0) {
      const frag = start.ownerDocument.createDocumentFragment()
      for (let i = 0; i < count; i++) {
        const made = createRow(list[i], i + offset, keys[i])
        next[i] = made.row
        frag.appendChild(made.frag)
      }
      rows = next
      if (parent) parent.insertBefore(frag, end)
      if (built) for (const row of next) if (row.transitions) playIntros(row.transitions)
      return
    }

    for (let i = 0; i < count; i++) if (next[i]) updateRow(next[i], list[i], i + offset)

    // Kept rows on the longest run already in order stay put; the others
    // move. New rows are built and inserted where they go.
    // `before` is always a node already in the parent; new rows wait in
    // one fragment until the next kept row (or the end) places them.
    const stay = longestIncreasing(next)
    let before = end
    let pendingFrag = null
    let pendingFirst = null
    const entering = []
    for (let i = count - 1; i >= 0; i--) {
      const row = next[i]
      if (!row) {
        const made = createRow(list[i], i + offset, keys[i])
        if (made.row.transitions) entering.push(made.row)
        next[i] = made.row
        if (!pendingFrag) pendingFrag = start.ownerDocument.createDocumentFragment()
        pendingFrag.insertBefore(made.frag, pendingFrag.firstChild)
        pendingFirst = made.row.first
        continue
      }
      if (pendingFrag) {
        parent.insertBefore(pendingFrag, before)
        before = pendingFirst
        pendingFrag = null
      }
      if (!stay.has(i)) moveRow(row, parent, before)
      before = row.first
    }
    if (pendingFrag) parent.insertBefore(pendingFrag, before)
    rows = next
    for (const row of entering) playIntros(row.transitions)
  }
}

// The window of a virtual {{#each}}: two spacers (a <tr>, <li> or <div>,
// as the list's parent needs) around the rows shown, sized for the rows
// above and below. The first build shows the first ~1,000 pixels of rows,
// the same on the server and in the browser; once the list is on screen
// the window follows the nearest scrolling ancestor (or the page).
//
// `sizeOf` is a function giving every row's height (`virtual 32`), or
// "measure" (`virtual` alone): each row's height is measured once it is on
// the page (and again when it resizes), kept by the row's key (or index),
// and rows not measured yet count as the average of those that are (40 px
// before any). When measuring changes the height of what is above the
// visitor's view, the scroll position moves with it, so what they are
// reading stays put.
const VIRTUAL_FIRST_PIXELS = 1000
const VIRTUAL_OVERSCAN = 5
const VIRTUAL_GUESS = 40

function virtualWindow(start, end, sizeOf, spacerTag) {
  const doc = start.ownerDocument
  const measured = typeof sizeOf !== 'function'
  const makeSpacer = () => {
    const el = doc.createElement(spacerTag)
    el.setAttribute('aria-hidden', 'true')
    if (spacerTag === 'tr') {
      const cell = doc.createElement('td')
      cell.setAttribute('colspan', '1000')
      cell.setAttribute('style', 'padding: 0; border: 0')
      el.appendChild(cell)
    }
    el.style.height = '0px'
    if (spacerTag === 'li') el.style.listStyle = 'none'
    return el
  }
  const top = makeSpacer()
  const bottom = makeSpacer()
  const holder = { v: 0 }
  let from = 0
  let to = -1
  let count = 0
  const size = () => {
    const s = Number(sizeOf())
    return s > 0 ? s : VIRTUAL_GUESS
  }
  if (start.parentNode) {
    start.parentNode.insertBefore(top, start.nextSibling)
    start.parentNode.insertBefore(bottom, end)
  }

  // ---- Measured rows ----
  const heights = new Map() // key -> px
  let total = 0 // sum of heights, for the average
  let keyAt = (i) => i
  let offsets = null // offsets[i]: where row i starts; rebuilt when null
  let moved = false // the window moved (the list didn't change)
  let shown = [] // the rows on the page, with the index of the first
  let shownFrom = 0
  const guess = () => (heights.size ? total / heights.size : VIRTUAL_GUESS)
  const offsetsOf = () => {
    if (offsets && offsets.length === count + 1) return offsets
    const g = guess()
    offsets = new Float64Array(count + 1)
    for (let i = 0; i < count; i++) {
      const h = heights.get(keyAt(i))
      offsets[i + 1] = offsets[i] + (h === undefined ? g : h)
    }
    return offsets
  }
  const offsetOf = (i) => (measured ? offsetsOf()[i] : i * size())
  // The row at `y` pixels from the list's top.
  const indexAt = (y) => {
    const o = offsetsOf()
    let lo = 0
    let hi = count
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (o[mid] <= y) lo = mid
      else hi = mid - 1
    }
    return lo
  }
  const sizeSpacers = (first, last) => {
    top.style.height = `${offsetOf(first)}px`
    bottom.style.height = `${offsetOf(count) - offsetOf(last)}px`
  }
  const firstElement = (row) => {
    for (let node = row.first; node; node = node.nextSibling) {
      if (node.nodeType === 1) return node
      if (node === row.last) break
    }
    return null
  }
  const viewTop = () => (scroller ? scroller.getBoundingClientRect().top : 0)
  const scrollBy = (dy) => {
    if (!dy) return
    if (scroller) scroller.scrollTop += dy
    else doc.defaultView.scrollBy(0, dy)
  }
  // The first row the visitor sees, and where it is, to keep it in place
  // when heights above it change. Only once the list's top is above the
  // view (before that, nothing above the view moves).
  const hold = () => {
    if (!measured || !top.isConnected || !shown.length) return null
    const edge = viewTop()
    if (top.getBoundingClientRect().top >= edge) return null
    for (const row of shown) {
      const el = firstElement(row)
      if (!el) continue
      const box = el.getBoundingClientRect()
      if (box.bottom > edge) return { row, el, top: box.top }
    }
    return null
  }
  const restore = (anchor) => {
    if (!anchor || !anchor.el.isConnected || !shown.includes(anchor.row)) return
    scrollBy(anchor.el.getBoundingClientRect().top - anchor.top)
  }
  // Each shown row's height: from its first element to the next row's
  // (or the bottom spacer), so margins between rows count. True when one
  // changed.
  const measureRows = () => {
    if (!measured || !shown.length || !top.isConnected) return false
    const tops = shown.map((row) => {
      const el = firstElement(row)
      return el ? el.getBoundingClientRect().top : null
    })
    let next = bottom.getBoundingClientRect().top
    let changed = false
    for (let k = shown.length - 1; k >= 0; k--) {
      if (tops[k] === null) continue
      const h = next - tops[k]
      next = tops[k]
      // 0 px: not laid out (a hidden list, a closed tab): not a height.
      if (!(h > 0)) continue
      const key = keyAt(shownFrom + k)
      const old = heights.get(key)
      if (old === h) continue
      total += h - (old === undefined ? 0 : old)
      heights.set(key, h)
      changed = true
    }
    if (changed) {
      offsets = null
      sizeSpacers(shownFrom, shownFrom + shown.length)
    }
    return changed
  }
  const resizes =
    measured && typeof ResizeObserver === 'function' ? new ResizeObserver(() => later()) : null

  let scroller = null
  let frame = 0
  const measure = () => {
    frame = 0
    if (!top.isConnected) return
    if (measured) {
      // A list that isn't laid out (display: none) keeps its window.
      if (!(scroller ? scroller.clientHeight : doc.defaultView.innerHeight) || !top.getClientRects().length) return
      const anchor = hold()
      if (measureRows()) restore(anchor)
    }
    const view = doc.defaultView
    const box = scroller ? scroller.getBoundingClientRect() : { top: 0 }
    const height = scroller ? scroller.clientHeight : view.innerHeight
    const y = box.top - top.getBoundingClientRect().top
    let nextFrom
    let nextTo
    if (measured) {
      nextFrom = Math.max(0, indexAt(y) - VIRTUAL_OVERSCAN)
      nextTo = Math.max(nextFrom, indexAt(y + height) + 1 + VIRTUAL_OVERSCAN)
    } else {
      const s = size()
      nextFrom = Math.max(0, Math.floor(y / s) - VIRTUAL_OVERSCAN)
      nextTo = Math.max(nextFrom, Math.ceil((y + height) / s) + VIRTUAL_OVERSCAN)
    }
    if (nextFrom !== from || nextTo !== to) {
      from = nextFrom
      to = nextTo
      moved = true
      trigger(holder, 'v', 'set')
    }
  }
  const later = () => {
    if (!frame) frame = requestAnimationFrame(measure)
  }
  let target = null
  const attach = () => {
    if (!top.isConnected) return
    const view = doc.defaultView
    for (let el = top.parentElement; el && el !== doc.body && el !== doc.documentElement; el = el.parentElement) {
      if (/(auto|scroll|overlay)/.test(view.getComputedStyle(el).overflowY)) {
        scroller = el
        break
      }
    }
    target = scroller || view
    target.addEventListener('scroll', later, { passive: true })
    view.addEventListener('resize', later)
    measure()
  }
  // Nothing scrolls on the server.
  if (typeof requestAnimationFrame === 'function' && !(typeof __tylixServer !== 'undefined' && __tylixServer)) requestAnimationFrame(attach)
  onCleanup(() => {
    if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
    if (resizes) resizes.disconnect()
    if (target) {
      target.removeEventListener('scroll', later)
      doc.defaultView.removeEventListener('resize', later)
    }
  })

  return {
    top,
    bottom,
    hold,
    // The rows to show of a list of n: [from, to). Reading it follows
    // the window. `keys(i)`: row i's key, for measured heights (else its
    // index).
    range(n, keys) {
      track(holder, 'v')
      // A new list (not just a moved window): where rows start changes.
      if (!moved || n !== count) offsets = null
      moved = false
      count = n
      if (measured) keyAt = keys || ((i) => i)
      let end
      if (to >= 0) end = to
      else if (measured) {
        // The first build: rows until ~1,000 pixels, by what is known.
        const o = offsetsOf()
        end = from
        while (end < n && o[end] - o[from] < VIRTUAL_FIRST_PIXELS) end++
        end += VIRTUAL_OVERSCAN
      } else end = Math.ceil(VIRTUAL_FIRST_PIXELS / size()) + VIRTUAL_OVERSCAN
      const first = Math.min(from, Math.max(0, n - (end - from)))
      const last = Math.min(n, Math.max(end, first))
      sizeSpacers(first, last)
      return [first, last]
    },
    // The rows now on the page (after the window or the list changed):
    // measured, watched for resizes, and the view kept where it was.
    rendered(rows, first, anchor) {
      shown = rows
      shownFrom = first
      if (!measured) return
      if (resizes) {
        resizes.disconnect()
        for (const row of rows) {
          const el = firstElement(row)
          if (el) resizes.observe(el)
        }
      }
      if (!top.isConnected) return
      const changed = measureRows()
      restore(anchor)
      // Rows shorter or taller than guessed: the window may need more.
      if (changed && typeof requestAnimationFrame === 'function') later()
    },
  }
}

function noopFn() {}

// Indexes (into rows) of the longest run of kept rows whose old positions
// already increase, so they need not move.
function longestIncreasing(rows) {
  const tails = []
  const tailAt = []
  const prev = new Array(rows.length)
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    if (!row) continue
    const at = row.at
    let lo = 0
    let hi = tails.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (tails[mid] < at) lo = mid + 1
      else hi = mid
    }
    tails[lo] = at
    tailAt[lo] = i
    prev[i] = lo > 0 ? tailAt[lo - 1] : -1
  }
  const stay = new Set()
  let i = tails.length ? tailAt[tails.length - 1] : -1
  while (i !== undefined && i >= 0) {
    stay.add(i)
    i = prev[i]
  }
  return stay
}
