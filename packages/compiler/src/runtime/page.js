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
//
// The navigation itself (links, history, prefetch) is the engine's:
// runtime/navigationClassic.js, or runtime/navigationRouter.js with
// `navigation.engine: "router"`. This file mounts and swaps pages.

let __tylixCurrent = null
let __tylixCapture = null
// Page script files loaded by a navigation, by their <script> element:
// the page registers with the load that started it, even when two
// navigations overlap.
const __tylixPageLoads = new Map()

// A page's props from its document: the JSON in
// <script type="application/json" id="tylix-props"> ({} for a page file
// whose slot was never filled).
function __tylixPropsFrom(doc) {
  const el = doc && doc.getElementById ? doc.getElementById('tylix-props') : null
  const text = el ? el.textContent.trim() : ''
  if (!text || text.startsWith('/*__TYLIX_PROPS__*/')) return {}
  try {
    const props = JSON.parse(text)
    return props && typeof props === 'object' ? props : {}
  } catch {
    return {}
  }
}

export function __tylixPage(def) {
  // Rendering on the server (ssr/environment.js).
  if (typeof window !== 'undefined' && window.__TYLIX_SERVER_CAPTURE__) {
    window.__TYLIX_SERVER_CAPTURE__(def)
    return
  }
  const script = typeof document !== 'undefined' ? document.currentScript : null
  if (script && __tylixPageLoads.has(script)) {
    __tylixPageLoads.get(script)(def)
    return
  }
  if (__tylixCapture) {
    __tylixCapture(def)
    return
  }
  def.props = __tylixPropsFrom(document)
  const start = () => {
    __tylixReportRoute(def)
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
  __tylixShowLoading(def, true)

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
  // The layouts the page renders in, outermost first (nested layouts,
  // contract/router/README.md). Those the page on screen also has, from
  // the outside in, stay mounted; the rest are mounted (their needs
  // awaited) before anything on screen changes.
  const stack = def.layout ? await __tylixMountLayout(def.layout, components, previous && previous.layout) : null
  if (stack && nav && !nav.current()) {
    stack.disposeFrom(stack.kept)
    disposePage()
    destroyInstance(instance)
    return false
  }
  const kept = stack ? stack.kept : 0

  // Everything that changes the screen, in one synchronous step (a View
  // Transition animates between before and after it).
  const commit = () => {
    if (nav) nav.swap()
    // A page with several root nodes is a fragment, and a fragment empties
    // when it is inserted: put the page in once. When every layout is kept,
    // the replaceChildren below puts it in their slot.
    const everyLayoutKept = stack && kept > 0 && kept === stack.layers.length
    if (stack && !everyLayoutKept) stack.slot.appendChild(pageRoot)
    if (kept > 0) {
      // The page, and the layouts the next page doesn't have, go; the
      // first new layout (or the page) goes where they were.
      __tylixLeave(previous, false)
      previous.layout.disposeFrom(kept)
      stack.layers[kept - 1].slot.replaceChildren(kept < stack.layers.length ? stack.layers[kept].node : pageRoot)
    } else {
      if (previous) __tylixLeave(previous, true)
      app.replaceChildren(stack ? stack.node : pageRoot)
    }
    __tylixCurrent = { instance, disposePage, layout: stack, disposeHead: __tylixMountHead(def, instance), headTags: Boolean(def.head) }
    if (nav) nav.shown(stack ? stack.slot : app)
  }
  // During a navigation the engine runs it, in a View Transition when the
  // page asks for one (runtime/navigation*.js).
  if (nav) await nav.commit(commit, def.viewTransitions)
  else commit()

  if (stack) await __tylixLayoutsMounted(stack.layers.slice(kept))
  if (def.navigation) __tylixInstallNavigation(def)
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

function __tylixComponents(def) {
  const components = {}
  if (typeof __tylixSharedComponents === 'function') __tylixSharedComponents(components)
  def.components(components)
  return components
}

// A page's layouts: one layout def ({ key, create, render }), or nested
// ones ({ key, layers: [def, ...] }, outermost first).
function __tylixLayerDefs(layoutDef) {
  return layoutDef ? layoutDef.layers || [layoutDef] : []
}

// The layouts, each inside the one before it: { key, layers, slot (the
// innermost), node (the outermost), kept, dispose(), disposeFrom(i) }.
// With `previous` (the stack on screen), its layers that match from the
// outside in are reused (`kept` of them) and only the rest are mounted.
async function __tylixMountLayout(layoutDef, components, previous) {
  const defs = __tylixLayerDefs(layoutDef)
  const old = previous ? previous.layers : []
  let kept = 0
  while (kept < defs.length && kept < old.length && old[kept].key === defs[kept].key) kept++
  const layers = old.slice(0, kept)
  for (let i = kept; i < defs.length; i++) {
    const instance = defs[i].create()
    if (typeof instance.__ready === 'function') {
      try {
        await instance.__ready()
      } catch (err) {
        console.error('layout ready failed:', err)
      }
    }
    const layer = __tylixRenderLayout(defs[i], instance, components)
    if (i > kept) layers[i - 1].slot.appendChild(layer.node)
    layers.push(layer)
  }
  return __tylixLayoutStack(layoutDef.key, layers, kept)
}

function __tylixLayoutStack(key, layers, kept) {
  return {
    key,
    layers,
    kept,
    slot: layers[layers.length - 1].slot,
    node: layers[0].node,
    dispose() {
      this.disposeFrom(0)
    },
    // The layers from `i` in, innermost first.
    disposeFrom(i) {
      for (let k = layers.length - 1; k >= i; k--) layers[k].dispose()
    },
  }
}

// After the screen changed: each new layout's onMount, outermost first.
async function __tylixLayoutsMounted(layers) {
  for (const layer of layers) {
    if (typeof layer.instance.__onMount !== 'function') continue
    try {
      keepMountCleanup(layer.instance, await layer.instance.__onMount())
    } catch (err) {
      console.error('layout onMount failed:', err)
      if (typeof devReport === 'function') devReport(err, 'layout onMount failed')
    }
  }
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
  let layout = null
  if (def.layout) {
    const layers = []
    for (const layerDef of __tylixLayerDefs(def.layout)) {
      const layer = __tylixRenderLayout(layerDef, layerDef.create(), components)
      if (layers.length) layers[layers.length - 1].slot.appendChild(layer.node)
      layers.push(layer)
    }
    layout = __tylixLayoutStack(def.layout.key, layers, 0)
  }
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
// The loading page (app/loading.tyx, or the page's nearest _loading.tyx):
// mounted on a normal load, and replaced during a navigation only when the
// next page's is another one. A server-rendered first load shows none,
// as before, but remembers which one it had.
let __tylixLoadingNow = null // { key, instance, node }
function __tylixShowLoading(def, mount) {
  const key = def.loading ? def.loading.key : null
  if (__tylixLoadingNow && __tylixLoadingNow.key === key) return
  if (__tylixLoadingNow) {
    if (__tylixLoadingNow.instance) destroyInstance(__tylixLoadingNow.instance)
    if (__tylixLoadingNow.node) __tylixLoadingNow.node.remove()
  }
  __tylixLoadingNow = { key, ...((mount && def.loading && def.loading.mount(document)) || {}) }
}

async function __tylixShowServerPage(def, ssr) {
  __tylixShowLoading(def, false)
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
  // What was typed before this script ran (@tylix/router/typed).
  const restoreTyped = __tylixTyped.keepTyped()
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
  restoreTyped()
  __tylixStartDeferredInits()

  const layers = built.layout ? built.layout.layers : []
  if (typeof instance.__ready === 'function') {
    try {
      await instance.__ready()
    } catch (err) {
      console.error('ready failed:', err)
    }
  }
  for (const layer of layers) {
    if (typeof layer.instance.__ready !== 'function') continue
    try {
      await layer.instance.__ready()
    } catch (err) {
      console.error('layout ready failed:', err)
    }
  }
  await __tylixLayoutsMounted(layers)
  if (def.navigation) __tylixInstallNavigation(def)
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

// Tells the devtools (the Navigation section of the Tylix panel).
function __tylixReport(event) {
  const hook = typeof __tylixHook === 'function' ? __tylixHook() : undefined
  if (hook && typeof hook.navigation === 'function') {
    try {
      hook.navigation(Object.assign({ at: Date.now() }, event))
    } catch (err) {}
  }
}

// The page's route on a normal load (navigations carry theirs).
function __tylixReportRoute(def) {
  const hook = typeof __tylixHook === 'function' ? __tylixHook() : undefined
  if (hook && typeof hook.current === 'function' && def.route) {
    try {
      hook.current(def.route)
    } catch (err) {}
  }
}

// ---- fetching the next page (both navigation engines) ----

function __tylixFetchPage(href, signal) {
  return fetch(href, {
    credentials: 'same-origin',
    signal,
    // The server then skips rendering the page itself (ssr): this page
    // renders here.
    headers: { Accept: 'text/html', 'X-Tylix-Navigation': '1' },
  }).then(async (res) => {
    // A 404 or an error answered as JSON (servers send pages only to
    // navigations) is not text/html: the caller then loads it normally.
    const type = res.headers.get('content-type') || ''
    const html = type.includes('text/html') ? await res.text() : null
    // A guard's answer (contract/pages/guards.md): 401 or 403 with JSON.
    let guard = null
    if (html === null && (res.status === 401 || res.status === 403) && type.includes('json')) {
      guard = await res.json().catch(() => null)
    }
    return {
      url: res.url || href,
      status: res.status,
      type,
      retryAfter: res.status === 503 ? res.headers.get('retry-after') : null,
      html,
      guard: guard && typeof guard.guard === 'string' ? guard : null,
    }
  })
}

// Reads a fetched page: its script, title and styles, or { reason } when
// it can't be shown without a reload.
function __tylixReadPage(fetched) {
  if (!fetched) return { reason: 'the request failed' }
  if (fetched.html === null) {
    return { reason: `the answer is not a page (HTTP ${fetched.status}, ${fetched.type || 'no content type'})` }
  }
  const next = new DOMParser().parseFromString(__tylixMarkup(fetched.html), 'text/html')
  const asset = (doc, name) => {
    const el = doc.querySelector(`script[data-tylix-asset="${name}"]`)
    return el ? el.getAttribute('src') : null
  }
  const pageScript = next.querySelector('script[data-tylix-page]')
  if (!pageScript) return { reason: 'the answer is not a Tylix page' }
  for (const name of ['runtime', 'app']) {
    const here = asset(document, name)
    if (!here || here !== asset(next, name)) {
      return { reason: `it loads another ${name} file (${asset(next, name) || 'none'}): the app changed since this page loaded`, update: true }
    }
  }
  const sheets = (doc) =>
    Array.from(doc.querySelectorAll('link[rel="stylesheet"]'), (l) => l.getAttribute('href')).join('\n')
  if (sheets(next) !== sheets(document)) return { reason: 'it uses other stylesheets' }
  const style = next.querySelector('style[data-tylix-style]')
  const description = next.querySelector('meta[name="description"]')
  return {
    // The page's script file (or, from a page without asset files, its
    // inline code) and its props.
    src: pageScript.getAttribute('src'),
    script: pageScript.getAttribute('src') ? null : pageScript.textContent,
    props: __tylixPropsFrom(next),
    title: next.title,
    style: style ? style.textContent : null,
    description: description ? description.getAttribute('content') : null,
  }
}

// Runs a fetched page's script (`page` from __tylixReadPage): it registers
// the page (__tylixPage) instead of mounting it. Resolves to the page's
// description, with the fetched page's props, or null.
//
// The script is loaded from its file, which a strict Content-Security-
// Policy allows ('self'), where inserting its code inline would need
// 'unsafe-inline'. The browser has the file cached (it is immutable).
function __tylixRunPageScript(page) {
  const withProps = (def) => {
    if (def) def.props = page.props || {}
    return def
  }
  if (!page.src) {
    let def = null
    __tylixCapture = (d) => {
      def = d
    }
    try {
      const script = document.createElement('script')
      script.textContent = __tylixTypes ? __tylixTypes.createScript(page.script) : page.script
      document.body.appendChild(script)
      script.remove()
    } finally {
      __tylixCapture = null
    }
    return Promise.resolve(withProps(def))
  }
  return new Promise((resolve) => {
    const script = document.createElement('script')
    let def = null
    __tylixPageLoads.set(script, (d) => {
      def = d
    })
    const done = () => {
      __tylixPageLoads.delete(script)
      script.remove()
      resolve(withProps(def))
    }
    script.onload = done
    script.onerror = done
    script.src = __tylixTypes ? __tylixTypes.createScriptURL(page.src) : page.src
    document.body.appendChild(script)
  })
}

// The next page's title, style and description, right before its DOM.
function __tylixSwapHead(page) {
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

// The forbidden screen in place of the page on screen, after a guard's
// 403 during a navigation (the router engine).
async function __tylixShowForbiddenPage(required, nav) {
  await nav.commit(() => {
    nav.swap()
    if (__tylixCurrent) __tylixLeave(__tylixCurrent, true)
    __tylixCurrent = null
    __tylixShowForbidden(required)
    nav.shown(document.getElementById('app'))
  }, false)
  return true
}
