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
  let depsMap = targetMap.get(obj)
  if (!depsMap) targetMap.set(obj, (depsMap = new Map()))
  let dep = depsMap.get(key)
  if (!dep) depsMap.set(key, (dep = new Set()))
  if (!dep.has(activeEffect)) {
    dep.add(activeEffect)
    activeEffect.deps.push(dep)
  }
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
  const wrapped = () => {
    if (!wrapped.active) return
    cleanup(wrapped)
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
    }
    if (!started) {
      started = true
      old = value
      return
    }
    if (Object.is(value, old)) return
    const previous = old
    old = value
    const failed = (err) => console.error(`Tylix: watch ${label} failed:`, err)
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
    t.innerHTML = html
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
  return fallback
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
      const problem = __tylixAdoptIsland(start, end, order, () => build(() => place(run())))
      if (typeof __tylixReport === 'function') __tylixReport({ type: 'island', component: name, adopted: !problem, reason: problem || undefined })
      if (!problem) return
      if (dispose) dispose()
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

// {{#if}} / {{#else if}} / {{#else}}: choose() returns which branch shows
// (-1 for none) and render(i) builds it. The branch is rebuilt only when
// a different one is chosen, not every time something its condition
// reads changes.
export function ifBlock(fx, start, end, choose, render) {
  const holder = { i: undefined }
  let first = true
  fx(() => {
    const i = choose()
    if (first) {
      first = false
      holder.i = i
    } else if (!Object.is(i, holder.i)) {
      holder.i = i
      trigger(holder, 'i', 'set')
    }
  })
  effect(() => {
    track(holder, 'i')
    removeBetween(start, end)
    const self = activeEffect
    self.noTrack = true
    let frag
    try {
      frag = render(holder.i)
    } finally {
      self.noTrack = false
    }
    if (frag && end.parentNode) end.parentNode.insertBefore(frag, end)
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
export function eachBlock(fx, start, end, getList, keyOf, renderRow, options = {}) {
  const followRow = !!options.track
  const renderElse = options.renderElse || null
  let rows = []
  let elseRow = null

  const removeRow = (row) => {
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
      const frag = render(row)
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

  fx(() => {
    let list
    try {
      const value = getList()
      list = value == null ? [] : Array.isArray(value) ? value.slice() : Array.from(value)
    } catch (err) {
      console.error('Tylix: error in {{#each}} list:', err)
      list = []
    }
    const keys = keyOf ? list.map(keyOf) : list
    const self = activeEffect
    self.noTrack = true
    try {
      batch(() => reconcile(list, keys))
    } finally {
      self.noTrack = false
    }
  })

  function reconcile(list, keys) {
    const parent = end.parentNode
    const count = list.length

    if (count === 0) {
      if (rows.length) {
        removeBetween(start, end)
        for (const row of rows) row.dispose()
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
    if (reused === 0 && rows.length) {
      removeBetween(start, end)
      for (const row of rows) row.dispose()
    } else {
      for (const same of pool.values()) for (const row of same) removeRow(row)
    }

    // Nothing kept: build every row into one fragment.
    if (reused === 0) {
      const frag = start.ownerDocument.createDocumentFragment()
      for (let i = 0; i < count; i++) {
        const made = createRow(list[i], i, keys[i])
        next[i] = made.row
        frag.appendChild(made.frag)
      }
      rows = next
      if (parent) parent.insertBefore(frag, end)
      return
    }

    for (let i = 0; i < count; i++) if (next[i]) updateRow(next[i], list[i], i)

    // Kept rows on the longest run already in order stay put; the others
    // move. New rows are built and inserted where they go.
    // `before` is always a node already in the parent; new rows wait in
    // one fragment until the next kept row (or the end) places them.
    const stay = longestIncreasing(next)
    let before = end
    let pendingFrag = null
    let pendingFirst = null
    for (let i = count - 1; i >= 0; i--) {
      const row = next[i]
      if (!row) {
        const made = createRow(list[i], i, keys[i])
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
