import { generateMethod } from './generateMethod.js'
import { generateExpression, generateParams } from './generateExpression.js'
import { generateStatement } from './generateStatement.js'
import { generateForms } from './generateForms.js'
import { scriptMarker } from './sourceMarkers.js'
import { pageSearchRules } from './searchRules.js'

function statementSource(stmt) {
  return generateStatement(stmt)
}

// A prop, state field, computed, action or capability that share a
// name all become members of the same class, so the later definition
// silently wins (or the constructor throws). Catch it at compile time.
function assertUniqueMembers(pageNode, className, capabilityNames) {
  const seen = new Map()
  const claim = (name, kind) => {
    if (seen.has(name)) {
      throw new Error(
        `${className}: "${name}" is declared as both ${seen.get(name)} and ${kind}; names must be unique within a page`,
      )
    }
    seen.set(name, kind)
  }
  for (const p of pageNode.props ?? []) claim(p.name, 'a prop')
  for (const s of pageNode.state ?? []) claim(s.name, 'a state field')
  for (const c of pageNode.computed ?? []) claim(c.name, 'a computed')
  for (const i of pageNode.inject ?? []) claim(i.name, 'an injected value')
  for (const f of pageNode.forms ?? []) claim(f.name, 'a form')
  for (const l of pageNode.load ?? []) claim(l.name, 'loaded data')
  for (const a of pageNode.actions ?? []) claim(a.name, 'an action')
  for (const n of capabilityNames) claim(n, 'a capability')
  if ((pageNode.search ?? []).length) {
    for (const name of ['search', 'searchErrors', 'setSearch']) claim(name, 'part of the search section')
  }
}

/**
 * Compiles a full PageNode into JS source defining a component class.
 * - props are lazy getters over `this.__props`, so a parent that
 *   passes `{ get value() { return count } }` stays live. Assigning
 *   to a prop stores a local (reactive) override.
 * - state entries become reactive-backed getter/setter pairs, so
 *   `this.count` reads/writes go through the reactive() proxy and
 *   correctly trigger dependent effects (template re-renders, computed
 *   re-evaluation) without any special-casing in the method codegen.
 * - uses entries become read-only getters that resolve a named
 *   capability from the shared runtime registry -- unlike state,
 *   there's no matching setter, since capabilities are singletons
 *   owned by the registry, not per-page instance data.
 * - computed entries become getters over a cached value (computedOf in
 *   the runtime): computed on first read, kept until something it read
 *   changes. Their body already contains a `return` statement from the
 *   parser.
 * - action entries become plain instance methods.
 *
 * The generated class expects `reactive`, `computedOf` and
 * `resolveCapability` to be in scope where the module is evaluated
 * (imported from @tylix/compiler's runtime).
 */
// `unit`: the page's or component's own name (a component's class name is
// made unique, `__C0_Name`), for what is keyed by it, like persisted state.
export function generatePage(pageNode, className = 'Page', target = 'client', unit = className) {
  // pageNode.uses/needs/background may each name capabilities the page
  // reads from directly (Auth.user, Theme.mode, etc.) --
  // substituteCapabilityRefs already treats all three as the same
  // "capability name" pool when rewriting bare references to
  // `this.<Name>`, so the getters generated here must cover the same
  // pool, not just `uses` alone.
  const capabilityRefs = [
    ...(pageNode.uses ?? []),
    ...(pageNode.needs ?? []),
    ...(pageNode.background ?? []),
  ]
  const seenCapabilities = new Set()
  const uniqueCapabilityRefs = capabilityRefs.filter((c) => {
    if (seenCapabilities.has(c.name)) return false
    seenCapabilities.add(c.name)
    return true
  })

  assertUniqueMembers(pageNode, className, seenCapabilities)

  const hasProps = pageNode.props.length > 0
  // __props also without declared props: it carries the slot content a
  // parent passes (`__slots`), which <slot /> reads.
  const propInit = hasProps
    ? `    this.__props = props;\n    this.__propOverrides = reactive({});\n`
    : `    this.__props = props;\n`

  const propAccessors = pageNode.props
    .map(
      (p) => `  get ${p.name}() {
    const overrides = this.__propOverrides;
    const local = overrides.${p.name};
    return Object.prototype.hasOwnProperty.call(overrides, ${JSON.stringify(p.name)}) ? local : this.__props.${p.name};
  }
  set ${p.name}(value) {
    this.__propOverrides.${p.name} = value;
  }`,
    )
    .join('\n\n')

  const stateInit = pageNode.state
    .map((s) => `      ${s.name}: ${generateExpression(s.value)},`)
    .join('\n')

  const stateAccessors = pageNode.state
    .map(
      (s) => `  get ${s.name}() {
    return this.__state.${s.name};
  }
  set ${s.name}(value) {
    this.__state.${s.name} = value;
  }`,
    )
    .join('\n\n')

  const usesAccessors = uniqueCapabilityRefs
    .map(
      (u) => `  get ${u.name}() {
    return resolveCapability(${JSON.stringify(u.name)});
  }`,
    )
    .join('\n\n')

  const computedGetters = pageNode.computed
    .map((c) => {
      const body = c.body
        .map((stmt) => `    ${statementSource(stmt)}`)
        .join('\n')
      return `  get ${c.name}() {\n    return computedOf(this, ${JSON.stringify(c.name)}, () => {\n${body}\n    });\n  }`
    })
    .join('\n\n')

  // inject: getters that read the nearest ancestor's provide (injectOf in
  // runtime/reactive.js). provide: __provides(name) gives a reader of
  // the value, run on every read so it stays reactive.
  const label = className.replace(/^__[SC]\d+_/, '')
  const injectGetters = (pageNode.inject ?? [])
    .map((i) => {
      const fallback = i.fallback ? `() => (${generateExpression(i.fallback)})` : 'undefined'
      return `  get ${i.name}() {\n    return injectOf(this, ${JSON.stringify(i.name)}, ${fallback}, ${JSON.stringify(label)});\n  }`
    })
    .join('\n\n')
  const provideMethod = (pageNode.provide ?? []).length
    ? `  __provides(name) {\n    switch (name) {\n${pageNode.provide
        .map((p) => `      case ${JSON.stringify(p.name)}: return () => (${generateExpression(p.value)});`)
        .join('\n')}\n    }\n    return null;\n  }`
    : ''
  const seenProvides = new Set()
  for (const p of pageNode.provide ?? []) {
    if (seenProvides.has(p.name)) throw new Error(`${className}: "${p.name}" is provided twice`)
    seenProvides.add(p.name)
  }

  const forms = generateForms(pageNode, className)

  // `load` entries (loadOf in runtime/reactive.js): made in the
  // constructor, after state, so the URL can read props and state.
  const loads = pageNode.load ?? []
  const loadInit = loads
    .map((l) => {
      const options = {}
      if (l.required) options.required = true
      if (l.stream) options.stream = true
      if (l.every) options.every = l.every
      const extra = Object.keys(options).length ? ', ' + JSON.stringify(options) : ''
      return `    loadOf(this, ${JSON.stringify(l.name)}, () => (${scriptMarker(l.line)}${generateExpression(l.url)}), useApi${extra});\n`
    })
    .join('')
  const loadGetters = loads
    .map((l) => `  get ${l.name}() {\n    return this.__loads.${l.name};\n  }`)
    .join('\n\n')

  // `persist` state (persistOf in runtime/reactive.js): read back in the
  // constructor, before loads make their first URL.
  const persisted = (pageNode.state ?? []).filter((st) => st.persist)
  const persistInit = persisted.length
    ? `    persistOf(this, ${JSON.stringify(unit)}, ${JSON.stringify(persisted.map((st) => [st.name, st.persist]))});\n`
    : ''

  // The `search` section: typed values from the query string, read from
  // the address (runtime/routes.js), and setSearch() to change them.
  const searchRules = pageSearchRules(pageNode, className)
  const searchMembers = searchRules
    ? `  static __searchRules = ${JSON.stringify(searchRules)};

  get search() {
    return __tylixSearchOf(this, this.constructor.__searchRules).values;
  }

  get searchErrors() {
    return __tylixSearchOf(this, this.constructor.__searchRules).errors;
  }

  setSearch(next, options) {
    return __tylixSetSearch(this, this.constructor.__searchRules, next, options);
  }`
    : ''

  const actionMethods = pageNode.actions
    .map((a) => generateMethod(a))
    .join('\n\n')

  const needsResolution = (pageNode.needs ?? [])
    .map(
      (n) => `    await resolveCapability(${JSON.stringify(n.name)}).ready();`,
    )
    .join('\n')

  const prefetchResolution = (pageNode.prefetch ?? [])
    .map((p) => {
      const argsSrc = p.args
        ? p.args.map((a) => generateExpression(a)).join(', ')
        : ''
      return `    await resolveCapability(${JSON.stringify(p.capability)}).${p.member}(${argsSrc});`
    })
    .join('\n')

  const backgroundResolution = (pageNode.background ?? [])
    .map((b) => `    resolveCapability(${JSON.stringify(b.name)});`) // fire-and-forget, no await
    .join('\n')

  const readyBody = [needsResolution, prefetchResolution, loads.length ? '    await loadsReady(this);' : '']
    .filter(Boolean)
    .join('\n')

  const readyMethod = readyBody ? `  async __ready() {\n${readyBody}\n  }` : ''

  // onMount is only ever emitted into the class at all when
  // generating for the client bundle. Server-side (SSR) output never
  // contains the onMount call OR its method body -- there's no
  // runtime guard to rely on, because the code simply isn't there.
  //
  // onMount is not invoked from inside the constructor: pages that
  // declare `needs` capabilities must have those capabilities' async
  // init() fully resolved (via __ready()) before onMount runs. The
  // caller (renderPageDocument.js) awaits __ready() and then calls
  // __onMount() explicitly, in that order -- for pages, layouts and
  // child components alike.
  //
  // `watch` entries start at the top of __onMount: in the browser only,
  // once needs are in and the page is on screen (or taken over from the
  // server render), so neither loading nor hydration fires them.
  const watchLines = generateWatches(pageNode, className, uniqueCapabilityRefs)
  // Saved state read back after adoption starts after the loads' watches,
  // so loads that read it load again, and before `watch` entries.
  if (persisted.length) watchLines.unshift('    persistWatch(this);')
  if (loads.length) watchLines.unshift('    loadsWatch(this);')
  const onMountMethod =
    (pageNode.onMount || watchLines.length) && target === 'client'
      ? (() => {
          const body = [...watchLines, ...(pageNode.onMount?.body ?? []).map((stmt) => `    ${statementSource(stmt)}`)]
            .join('\n')
          const asyncPrefix = pageNode.onMount?.isAsync ? 'async ' : ''
          return `  ${asyncPrefix}__onMount() {\n${body}\n  }`
        })()
      : ''

  // onDestroy runs when the block that rendered the component removes it
  // (destroyInstance in the runtime). Client only, like onMount.
  const onDestroyMethod =
    pageNode.onDestroy && target === 'client'
      ? (() => {
          const body = pageNode.onDestroy.body
            .map((stmt) => `    ${statementSource(stmt)}`)
            .join('\n')
          const asyncPrefix = pageNode.onDestroy.isAsync ? 'async ' : ''
          return `  ${asyncPrefix}__onDestroy() {\n${body}\n  }`
        })()
      : ''

  return `class ${className} {
  constructor(props = {}) {
${propInit}    this.__state = reactive({
${stateInit}
    });
${persistInit}${forms.init}${loadInit}${backgroundResolution ? backgroundResolution + '\n' : ''}  }

${[searchMembers, propAccessors, stateAccessors, usesAccessors, injectGetters, forms.getters, loadGetters, computedGetters, provideMethod, actionMethods, readyMethod, onMountMethod, onDestroyMethod].filter(Boolean).join('\n\n')}
}`
}

// watchOf(this, read, handler, label) for each `watch` entry (runtime/
// reactive.js). The path starts at a prop, state field, computed or
// capability; a missing step on the way reads as undefined.
function generateWatches(pageNode, className, capabilityRefs) {
  const watches = pageNode.watch ?? []
  if (watches.length === 0) return []
  const watchable = new Set([
    ...(pageNode.props ?? []).map((p) => p.name),
    ...(pageNode.state ?? []).map((s) => s.name),
    ...(pageNode.computed ?? []).map((c) => c.name),
    ...(pageNode.inject ?? []).map((i) => i.name),
    ...(pageNode.forms ?? []).map((f) => f.name),
    ...capabilityRefs.map((c) => c.name),
  ])
  const actions = new Set((pageNode.actions ?? []).map((a) => a.name))
  return watches.map((w) => {
    const label = w.path.join('.')
    const [head] = w.path
    if (!watchable.has(head)) {
      const why = actions.has(head)
        ? `"${head}" is an action; watch a prop, state field, computed or capability`
        : `"${head}" is not a prop, state field, computed, injected value or capability this file uses`
      throw new Error(`${className}: watch ${label} (line ${w.line}): ${why}`)
    }
    const read = `this.${w.path.join('?.')}`
    const body = w.body.map((stmt) => `      ${statementSource(stmt)}`).join('\n')
    return `    watchOf(this, () => ${read}, async (${generateParams(w.params)}) => {\n${body}\n    }, ${JSON.stringify(label)});`
  })
}
