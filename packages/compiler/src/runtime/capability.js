// Capability registry: singleton, framework-managed state/action
// bundles that pages access via `uses` (see generatePage.js's
// usesAccessors, which call resolveCapability(name) as a getter).
// One instance per capability name, shared across every page in the
// app -- resolveCapability memoizes on first resolution rather than
// re-running the def.
//
// A capability def has the shape:
//   {
//     state: { ... },              // plain object, becomes reactive()
//     actions: { name(...) {} },   // methods; `this` bound to the
//                                  // reactive instance so they can
//                                  // read/write state like a page
//                                  // action can
//     async init() { ... },        // optional, runs once; `this`
//                                  // bound the same way
//   }
//
// `reactive` and `untracked` come from runtime/reactive.js, which is
// concatenated ahead of this file in the inline script.

const registry = new Map()

export function defineCapability(name, def) {
  registry.set(name, {
    def,
    instance: null,
    initStarted: false,
    initPromise: null,
  })
}

export function bindActions(actions, instance) {
  const bound = {}
  for (const key of Object.keys(actions ?? {})) {
    bound[key] = actions[key].bind(instance)
  }
  return bound
}

export function resolveCapability(name) {
  const entry = registry.get(name)
  if (!entry) {
    throw new Error(
      `Unknown capability "${name}". Did you forget to register it with defineCapability()?`,
    )
  }

  if (!entry.instance) createCapabilityInstance(name, entry, null)

  // init() runs exactly once, whether it is async or not. A capability
  // restored from the server's state runs it after the page is adopted
  // (__tylixStartDeferredInits).
  if (!entry.initStarted && !entry.deferInit) startCapabilityInit(name, entry)

  return entry.instance
}

function createCapabilityInstance(name, entry, state) {
  const instance = reactive({ ...entry.def.state, ...(state || {}) })
  Object.assign(instance, bindActions(entry.def.actions, instance))
  // Exposed so pages can `await Auth.ready()` before making a
  // redirect decision. Defined once, here, so resolving does not
  // keep writing to reactive state.
  instance.ready = () => entry.initPromise ?? Promise.resolve()
  entry.instance = instance
  const hook =
    typeof window !== 'undefined' ? window.__TYLIX_DEVTOOLS_HOOK__ : undefined
  if (hook && hook.capability) {
    try {
      hook.capability(name, instance)
    } catch {}
  }
}

function startCapabilityInit(name, entry) {
  entry.initStarted = true
  if (!entry.def.init) return
  try {
    // Resolution usually happens inside a template effect (a
    // `uses` getter read during render). Run init untracked, so
    // the state it reads before its first `await` does not
    // subscribe that unrelated effect.
    entry.initPromise = Promise.resolve(
      untracked(() => entry.def.init.call(entry.instance)),
    )
  } catch (err) {
    entry.initPromise = Promise.reject(err)
  }
  // Log here so a failed init is never an unhandled rejection;
  // ready() still rejects for anyone awaiting it.
  entry.initPromise.catch((err) => {
    console.error(`Capability "${name}" init failed:`, err)
  })
}

// The state of every capability in use, for the server to send with a
// page it rendered (runtime/hydrate.js). Actions and ready() are left out.
export function __tylixCapabilityStates() {
  const out = {}
  for (const [name, entry] of registry) {
    if (!entry.instance) continue
    const raw = toRaw(entry.instance)
    const state = {}
    for (const key of Object.keys(raw)) {
      if (typeof raw[key] !== 'function') state[key] = raw[key]
    }
    out[name] = state
  }
  return out
}

// Capabilities as the server left them. Their init() waits until the page
// is on screen, so the first render in the browser sees exactly the
// server's state.
export function __tylixRestoreCapabilities(states) {
  for (const name of Object.keys(states || {})) {
    const entry = registry.get(name)
    if (!entry || entry.instance) continue
    createCapabilityInstance(name, entry, states[name])
    entry.deferInit = true
  }
}

export function __tylixStartDeferredInits() {
  for (const [name, entry] of registry) {
    if (!entry.deferInit) continue
    entry.deferInit = false
    if (!entry.initStarted) startCapabilityInit(name, entry)
  }
}
