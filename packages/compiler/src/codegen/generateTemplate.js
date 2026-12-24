import { isTrustedHtml } from '../diagnostics/rawHtml.js'
import { generateTemplateExpression } from './generateTemplateExpression.js'
import { paramNames } from './jsGlobals.js'
import { planTemplate, escapeAttr } from './staticMarkup.js'
import { parseExpressionString } from '../parser/parseExpressionString.js'
import { templateMarker } from './sourceMarkers.js'

// Any attribute named on<event> on a plain HTML element is an event
// listener: onclick, onkeydown, onblur, onmouseenter, ondblclick,
// onscroll, onsubmit, oninput, oncontextmenu, ... (case-insensitive,
// so onClick works too). Capitalized component tags handle their own
// onXxx callback props separately in compileElement.
const EVENT_ATTR_PREFIX = /^on[a-z]+$/i
// onclick.prevent.stop, onkeydown.enter, onsubmit.prevent ...
const EVENT_WITH_MODIFIERS = /^on([a-z]+)((?:\.[a-z0-9]+)*)$/i

const KEY_MODIFIERS = {
  enter: ['Enter'],
  esc: ['Escape'],
  escape: ['Escape'],
  space: [' ', 'Spacebar'],
  tab: ['Tab'],
  up: ['ArrowUp'],
  down: ['ArrowDown'],
  left: ['ArrowLeft'],
  right: ['ArrowRight'],
  delete: ['Delete', 'Backspace'],
  backspace: ['Backspace'],
}
const SYSTEM_MODIFIERS = { ctrl: 'ctrlKey', shift: 'shiftKey', alt: 'altKey', meta: 'metaKey' }
const OPTION_MODIFIERS = { once: 'once: true', capture: 'capture: true', passive: 'passive: true' }

// Turns modifiers into guard statements run before the handler, and
// addEventListener options.
function eventModifiers(modifiers, attr) {
  const checks = []
  const actions = []
  const options = []
  const keys = []
  for (const m of modifiers) {
    const lower = m.toLowerCase()
    if (lower === 'prevent') actions.push('$event.preventDefault();')
    else if (lower === 'stop') actions.push('$event.stopPropagation();')
    else if (lower === 'self') checks.push('$event.target !== $event.currentTarget')
    else if (OPTION_MODIFIERS[lower]) options.push(OPTION_MODIFIERS[lower])
    else if (SYSTEM_MODIFIERS[lower]) checks.push(`!$event.${SYSTEM_MODIFIERS[lower]}`)
    else if (KEY_MODIFIERS[lower]) keys.push(...KEY_MODIFIERS[lower])
    else {
      throw new Error(
        `Unknown event modifier ".${m}" on ${attr.name} (line ${attr.line}). Use prevent, stop, self, once, capture, passive, ctrl, shift, alt, meta, or a key: ${Object.keys(KEY_MODIFIERS).join(', ')}`,
      )
    }
  }
  if (keys.length) checks.unshift(`!${JSON.stringify(keys)}.includes($event.key)`)
  if (options.includes('passive: true') && actions.includes('$event.preventDefault();')) {
    throw new Error(`${attr.name}: .passive and .prevent cannot be combined (line ${attr.line})`)
  }
  const guards = (checks.length ? `if (${checks.join(' || ')}) return; ` : '') + actions.join(' ') + (actions.length ? ' ' : '')
  return { guards, options }
}
const COMPONENT_TAG_PATTERN = /^[A-Z]/

// A handler whose expression is one of these node types is a function
// VALUE that gets called with the event: onclick="{{ save }}",
// "{{ Auth.logout }}", "{{ e => doIt(e.target.value) }}". Anything
// else is a STATEMENT run when the event fires: "{{ count++ }}",
// "{{ save(item) }}", "{{ ok and save() }}", "{{ open ? close() : open() }}".
const FUNCTION_VALUED = new Set([
  'Identifier',
  'MemberExpression',
  'ArrowFunctionExpression',
])

const SVG_NS = 'http://www.w3.org/2000/svg'

let nodeCounter = 0
function nextVar(prefix) {
  return `${prefix}${nodeCounter++}`
}

// The {{#each}} rows being compiled whose bindings can change in place (a
// `key` expression or an index variable): component props read inside
// them must also follow the row (see compileEach).
let followedRows = []

// Wraps a render-time expression so a throw (for example
// `post.createdAt.toLocaleDateString()` while `post` is still null)
// is logged with its template line and replaced by `fallback`, instead
// of aborting the whole mount (__tylixFail in runtime/reactive.js).
// The try stays at each call site, where V8 can inline it; one shared
// function calling every expression's closure would be slower. Not used
// for event handlers, which already report errors through the browser.
function guard(exprSrc, fallback, what, line) {
  const args = [JSON.stringify(what), line ? String(line) : '0']
  if (fallback !== 'undefined') args.push(fallback)
  return `(() => { try { return ${templateMarker(line)}${exprSrc}; } catch (e) { return __tylixFail(e, ${args.join(', ')}); } })()`
}

// Constant folding: an expression made only of literals and operators
// (`{{ 48 }}`, `{{ "a" + 1 }}`, `{{ -1 }}`) reads nothing that can change,
// so it needs no effect. Anything that names state, a template local or a
// global, calls a function or assigns is not constant.
const CONSTANT_IDENTIFIERS = new Set(['undefined', 'NaN', 'Infinity'])
function isConstant(node, scope) {
  if (!node) return true
  switch (node.type) {
    case 'Literal':
      return !(node.value instanceof RegExp) && !node.regex
    case 'Identifier':
      return CONSTANT_IDENTIFIERS.has(node.name) && !scope.has(node.name)
    case 'BinaryExpression':
    case 'NullishCoalescingExpression':
      return isConstant(node.left, scope) && isConstant(node.right, scope)
    case 'TernaryExpression':
      return isConstant(node.condition, scope) && isConstant(node.consequent, scope) && isConstant(node.alternate, scope)
    case 'UnaryExpression':
      return node.operator !== 'delete' && isConstant(node.argument, scope)
    case 'AsExpression':
    case 'NonNullExpression':
      return isConstant(node.expression, scope)
    case 'TemplateLiteralExpression':
      return node.parts.every((part) => part.type === 'text' || isConstant(part.expression, scope))
    case 'ArrayExpression':
      return node.elements.every((e) => e === null || isConstant(e, scope))
    case 'ObjectExpression':
      return node.properties.every((p) => !p.method && (!p.keyExpr || isConstant(p.keyExpr, scope)) && isConstant(p.value, scope))
    case 'SpreadElement':
      return isConstant(node.argument, scope)
    default:
      return false
  }
}

// The value of a constant expression, worked out now: { value } or null
// when it isn't constant or throws (then it is left to the runtime, which
// logs the error as before). Only literals and operators get here, so
// running the source is safe.
function constantOf(node, scope) {
  if (!isConstant(node, scope)) return null
  const src = generateTemplateExpression(node, scope)
  try {
    return { value: new Function(`"use strict"; return (${src});`)() }
  } catch {
    return null
  }
}

// A constant that is a plain value (not an object or array) as the text
// the DOM would show for it, or null.
function constantText(node, scope) {
  const c = constantOf(node, scope)
  if (!c) return null
  const v = c.value
  if (v !== null && typeof v === 'object') return null
  if (typeof v === 'function' || typeof v === 'symbol') return null
  return { value: v }
}

/**
 * Compiles a template AST into the BODY of a render(instance,
 * document, components) function as a JS source string. No virtual
 * DOM: state changes update exactly the text/attribute/if-branch/
 * each-list that depends on them. `scope` tracks local names (each
 * loop variables) so they're referenced bare instead of prefixed with
 * "instance.".
 */
export function generateTemplate(nodes, options = {}) {
  nodeCounter = 0
  actionNames = new Set(options.actions ?? [])
  followedRows = []
  snippetScopes = []
  cloning = options.clone !== false
  blockKinds = []
  markEachParents(nodes, null)
  const lines = []
  const rootScope = new Set()
  const rest = declareSnippets(nodes, lines, rootScope, false)
  const rootVars = rest.map((node) => compileNode(node, lines, rootScope, false))
  snippetScopes.pop()

  if (rootVars.length === 1) {
    return { code: lines.join('\n'), rootVar: rootVars[0] }
  }

  const fragmentVar = nextVar('fragment')
  lines.push(`const ${fragmentVar} = document.createDocumentFragment();`)
  rootVars.forEach((v) => lines.push(`${fragmentVar}.appendChild(${v});`))
  return { code: lines.join('\n'), rootVar: fragmentVar }
}

// A virtual {{#each}} needs spacers its parent element accepts: each one
// learns the tag of the element around it (through other blocks).
const BLOCK_CHILD_KEYS = ['children', 'elseChildren', 'pending', 'thenChildren', 'catchChildren']
function markEachParents(nodes, parentTag) {
  for (const node of nodes ?? []) {
    if (node.type === 'Each') node.parentTag = parentTag
    const inner = node.type === 'Element' ? (isComponentTag(node.tag) || node.tag === 'slot' ? null : node.tag) : parentTag
    for (const key of BLOCK_CHILD_KEYS) if (Array.isArray(node[key])) markEachParents(node[key], inner)
  }
}

const SPACER_TAGS = { table: 'tr', tbody: 'tr', thead: 'tr', tfoot: 'tr', ul: 'li', ol: 'li', menu: 'li' }

// The kinds of the blocks around the code being compiled ('if', 'each',
// ...), innermost last: animate:flip must sit in an {{#each}} row.
let blockKinds = []

function compileNode(node, lines, scope, inSvg = false) {
  if (node.type === 'Text') {
    const varName = nextVar('text')
    lines.push(
      `const ${varName} = document.createTextNode(${JSON.stringify(node.value)});`,
    )
    return varName
  }

  if (node.type === 'Interpolation') {
    const varName = nextVar('text')
    const folded = constantText(node.expression, scope)
    if (folded) {
      const v = folded.value
      lines.push(`const ${varName} = document.createTextNode(${JSON.stringify(v == null ? '' : String(v))});`)
      return varName
    }
    const expr = generateTemplateExpression(node.expression, scope)
    lines.push(`const ${varName} = document.createTextNode("");`)
    lines.push(
      `effect(() => { const __v = ${guard(expr, '""', '{{ }} interpolation', node.line)}; ${varName}.nodeValue = __v == null ? "" : __v; });`,
    )
    return varName
  }

  if (node.type === 'If') {
    return inBlock('if', () => compileIf(node, lines, scope, inSvg))
  }

  if (node.type === 'Each') {
    return inBlock('each', () => compileEach(node, lines, scope, inSvg))
  }

  if (node.type === 'Element') {
    return compileElement(node, lines, scope, inSvg)
  }

  if (node.type === 'Await') {
    return inBlock('await', () => compileAwait(node, lines, scope, inSvg))
  }

  if (node.type === 'Render') {
    return compileRender(node, lines, scope)
  }

  if (node.type === 'Try') {
    return inBlock('try', () => compileTry(node, lines, scope, inSvg))
  }

  if (node.type === 'Key') {
    return inBlock('key', () => compileKey(node, lines, scope, inSvg))
  }

  if (node.type === 'RawHtml') {
    const startVar = nextVar('htmlStart')
    const endVar = nextVar('htmlEnd')
    const containerVar = nextVar('htmlContainer')
    const expr = guard(generateTemplateExpression(node.expression, scope), '""', '{{@html}}', node.line)
    emitRangeOpen(lines, startVar, endVar, containerVar, 'html')
    // <template> parses the markup without running any <script> in it.
    lines.push(`  const __v = ${expr};`)
    lines.push(`  const __t = document.createElement("template");`)
    // Wrapped in sanitizeHtml() or trusted(), it passes the `tylix` Trusted
    // Types policy (runtime/reactive.js); anything else is left to the
    // browser, which refuses it when CSP_TRUSTED_TYPES is on.
    const markup = '__v == null ? "" : String(__v)'
    lines.push(`  __t.innerHTML = ${isTrustedHtml(node.expression) ? `__tylixMarkup(${markup})` : markup};`)
    lines.push(`  __frag.appendChild(__t.content);`)
    emitRangeClose(lines, endVar)
    return containerVar
  }

  throw new Error(`generateTemplate: unknown node type "${node.type}"`)
}

function inBlock(kind, compile) {
  blockKinds.push(kind)
  try {
    return compile()
  } finally {
    blockKinds.pop()
  }
}

// Renders node.children into a local fragment and returns the lines
// needed to build it, without touching the caller's `lines` array
// directly (used inside effect callbacks below, which need their own
// nested block of statements).
function compileChildrenIntoFragment(children, scope, fragVar, inSvg = false) {
  const childLines = []
  const rest = declareSnippets(children, childLines, scope, inSvg)
  try {
    const childVars = rest.map((child) =>
      compileNode(child, childLines, scope, inSvg),
    )
    childLines.push(...childVars.map((v) => `${fragVar}.appendChild(${v});`))
  } finally {
    snippetScopes.pop()
  }
  return childLines
}

// ---- snippets ----
//
// {{#snippet row(user)}}…{{/snippet}} is a local function that builds a
// fragment. It is declared at the start of the block it sits in (the
// template, an {{#if}} branch, an {{#each}} row, slot content, another
// snippet): through plain elements, so `<ul>{{#snippet}}` counts as the
// enclosing block's. It can be rendered anywhere in that block, below it
// and from inside itself, and it sees what the block sees ({{#each}}
// variables included). The nodes it builds are made where it is rendered,
// in the same order on the server and in the browser.

// The snippets visible at the point being compiled: one Map (name ->
// function name) per enclosing block.
let snippetScopes = []

// Declares the snippets of a block into `lines` and pushes their scope
// (the caller pops it). Returns the block's nodes without them.
function declareSnippets(nodes, lines, scope, inSvg) {
  const found = []
  const rest = liftSnippets(nodes, found)
  const names = new Map()
  for (const snippet of found) {
    if (names.has(snippet.name)) {
      throw new Error(`{{#snippet ${snippet.name}}} is declared twice in the same block (line ${snippet.line})`)
    }
    names.set(snippet.name, `__snippet_${snippet.name}`)
  }
  snippetScopes.push(names)
  // A snippet is a function of its call (renderSnippet in the runtime):
  // its parameters are `let`s that call.sync() re-reads, and `effect` in
  // it is the call's, which runs again when they change.
  for (const snippet of found) {
    const inner = new Set([...scope, ...paramNames(snippet.params)])
    const pattern = `[${snippet.params.join(', ')}]`
    followedRows.push('__call')
    let body
    try {
      body = compileChildrenIntoFragment(snippet.children, inner, '__frag', inSvg)
    } finally {
      followedRows.pop()
    }
    lines.push(`const ${names.get(snippet.name)} = (document, __call) => {`)
    if (snippet.params.length) {
      lines.push(`  let ${pattern} = __call.args;`)
      lines.push(`  __call.sync = () => { (${pattern} = __call.args); };`)
    }
    lines.push(`  const effect = __call.effect;`)
    lines.push(`  const __frag = document.createDocumentFragment();`)
    for (const l of body) lines.push(`  ${l}`)
    lines.push(`  return __frag;`)
    lines.push(`};`)
  }
  return rest
}

// The nodes without their snippets (collected into `found`), looking
// through HTML elements but not into components or <slot> (their
// children are blocks of their own).
function liftSnippets(nodes, found) {
  let changed = false
  const out = []
  for (const node of nodes) {
    if (node.type === 'Snippet') {
      found.push(node)
      changed = true
      continue
    }
    if (node.type === 'Element' && !isComponentTag(node.tag) && node.tag !== 'slot' && node.children.length) {
      const children = liftSnippets(node.children, found)
      if (children !== node.children) {
        out.push({ ...node, children })
        changed = true
        continue
      }
    }
    out.push(node)
  }
  return changed ? out : nodes
}

// {{@render row(user)}}: the snippet's fragment, built once; when an
// argument becomes a different value its bindings follow (renderSnippet).
function compileRender(node, lines, scope) {
  let fn = null
  for (let k = snippetScopes.length - 1; k >= 0 && !fn; k--) fn = snippetScopes[k].get(node.name) ?? null
  if (!fn) {
    throw new Error(`{{@render ${node.name}(…)}} (line ${node.line}): there is no {{#snippet ${node.name}}} in this block or around it`)
  }
  const varName = nextVar('render')
  // Arguments that can't change: a plain call.
  if (node.args.every((a) => constantOf(a, scope))) {
    const args = node.args.map((a) => generateTemplateExpression(a, scope)).join(', ')
    lines.push(`const ${varName} = ${fn}(document, { args: [${args}], effect, sync() {}, track() {} });`)
    return varName
  }
  const args = node.args.map((a, k) => guard(generateTemplateExpression(a, scope), 'undefined', `{{@render ${node.name}}} argument ${k + 1}`, node.line))
  lines.push(`const ${varName} = renderSnippet(effect, () => [${args.join(', ')}], (__call) => ${fn}(document, __call));`)
  return varName
}

function emitBranch(lines, children, scope, inSvg, indent) {
  compileChildrenIntoFragment(children, scope, '__frag', inSvg).forEach((l) =>
    lines.push(`${indent}${l}`),
  )
}

// Every block owns the DOM range BETWEEN two comment markers (start,
// end). {{#await}} and {{@html}} use this simple form: on every run the
// whole range is cleared and the new content is inserted before the end
// marker. Because nested blocks live inside the parent's range, a parent
// re-run also removes whatever its children inserted later. {{#if}} and
// {{#each}} use ifBlock / eachBlock in the runtime instead, which keep
// what did not change.
function emitRangeOpen(lines, startVar, endVar, containerVar, label) {
  lines.push(`const ${startVar} = document.createComment(${JSON.stringify(label)});`)
  lines.push(`const ${endVar} = document.createComment(${JSON.stringify('/' + label)});`)
  lines.push(`const ${containerVar} = document.createDocumentFragment();`)
  lines.push(`${containerVar}.appendChild(${startVar});`)
  lines.push(`${containerVar}.appendChild(${endVar});`)
  lines.push(`effect(() => {`)
  lines.push(`  clearRange(${startVar}, ${endVar});`)
  lines.push(`  const __frag = document.createDocumentFragment();`)
}

// The start and end markers of a block, in a fragment the caller inserts.
function emitMarkers(lines, startVar, endVar, containerVar, label) {
  lines.push(`const ${startVar} = document.createComment(${JSON.stringify(label)});`)
  lines.push(`const ${endVar} = document.createComment(${JSON.stringify('/' + label)});`)
  lines.push(`const ${containerVar} = document.createDocumentFragment();`)
  lines.push(`${containerVar}.appendChild(${startVar});`)
  lines.push(`${containerVar}.appendChild(${endVar});`)
}

function emitRangeClose(lines, endVar) {
  lines.push(
    `  if (${endVar}.parentNode) { ${endVar}.parentNode.insertBefore(__frag, ${endVar}); }`,
  )
  lines.push(`});`)
}

// Conditional rendering with no VDOM. `{{#else}}` / `{{#else if}}`
// branches render into the same slot when the condition is false.
function compileIf(node, lines, scope, inSvg = false) {
  const startVar = nextVar('ifStart')
  const endVar = nextVar('ifEnd')
  const containerVar = nextVar('ifContainer')

  // `{{#else if}}` chains (and an {{#else}} holding nothing but one
  // {{#if}}, which means the same thing) are flattened into a single
  // if / else if / else so the whole chain is ONE effect.
  const branches = []
  let current = node
  let finalElse = null
  while (true) {
    branches.push({
      cond: guard(
        generateTemplateExpression(current.condition, scope),
        'false',
        '{{#if}} condition',
        current.line,
      ),
      children: current.children,
    })
    const rest = current.elseChildren
    if (rest && rest.length === 1 && rest[0].type === 'If') {
      current = rest[0]
      continue
    }
    finalElse = rest
    break
  }

  // One effect picks the branch (ifBlock); the branch is rebuilt only
  // when a different one is picked.
  emitMarkers(lines, startVar, endVar, containerVar, 'if')
  const choices = branches.map((b, i) => `${b.cond} ? ${i}`)
  const otherwise = finalElse ? branches.length : -1
  lines.push(`ifBlock(effect, ${startVar}, ${endVar}, () => (${[...choices, otherwise].join(' : ')}), (__i) => {`)
  lines.push(`  const __frag = document.createDocumentFragment();`)
  branches.forEach((b, i) => {
    lines.push(i === 0 ? `  if (__i === ${i}) {` : `  } else if (__i === ${i}) {`)
    emitBranch(lines, b.children, scope, inSvg, '    ')
  })
  if (finalElse) {
    lines.push(`  } else if (__i === ${otherwise}) {`)
    emitBranch(lines, finalElse, scope, inSvg, '    ')
  }
  lines.push(`  }`)
  lines.push(`  return __frag;`)
  lines.push(`});`)

  return containerVar
}

// {{#key expr}}…{{/key}}: an ifBlock whose "branch" is the key's value,
// so the content is built again (intros play again) when it changes.
function compileKey(node, lines, scope, inSvg = false) {
  const startVar = nextVar('keyStart')
  const endVar = nextVar('keyEnd')
  const containerVar = nextVar('keyContainer')
  const key = guard(generateTemplateExpression(node.key, scope), 'undefined', '{{#key}} expression', node.line)
  emitMarkers(lines, startVar, endVar, containerVar, 'key')
  lines.push(`ifBlock(effect, ${startVar}, ${endVar}, () => (${key}), () => {`)
  lines.push(`  const __frag = document.createDocumentFragment();`)
  emitBranch(lines, node.children, scope, inSvg, '  ')
  lines.push(`  return __frag;`)
  lines.push(`});`)
  return containerVar
}

// {{#try}}…{{#catch error, retry}}…{{/try}}: tryBlock in the runtime.
function compileTry(node, lines, scope, inSvg = false) {
  const startVar = nextVar('tryStart')
  const endVar = nextVar('tryEnd')
  const containerVar = nextVar('tryContainer')
  emitMarkers(lines, startVar, endVar, containerVar, 'try')
  lines.push(`tryBlock(${startVar}, ${endVar}, () => {`)
  lines.push(`  const __frag = document.createDocumentFragment();`)
  emitBranch(lines, node.children, scope, inSvg, '  ')
  lines.push(`  return __frag;`)
  if (node.catchChildren) {
    const names = [node.errorName ?? '__error', node.retryName ?? '__retry']
    lines.push(`}, (${names.join(', ')}) => {`)
    lines.push(`  const __frag = document.createDocumentFragment();`)
    emitBranch(lines, node.catchChildren, new Set([...scope, ...names]), inSvg, '  ')
    lines.push(`  return __frag;`)
    lines.push(`}, ${JSON.stringify(`{{#try}} at line ${node.line}`)});`)
  } else {
    lines.push(`}, null, ${JSON.stringify(`{{#try}} at line ${node.line}`)});`)
  }
  return containerVar
}

// {{#await}}: awaitBlock in the runtime follows the promise and renders
// the branch for where it is (pending / then / catch); see there for how
// server rendering streams it.
function compileAwait(node, lines, scope, inSvg = false) {
  const startVar = nextVar('awaitStart')
  const endVar = nextVar('awaitEnd')
  const containerVar = nextVar('awaitContainer')
  const expr = guard(generateTemplateExpression(node.promise, scope), 'undefined', '{{#await}} promise', node.line)
  const where = node.catchChildren !== null ? 'null' : JSON.stringify(`Tylix: {{#await}} at line ${node.line} rejected:`)

  emitMarkers(lines, startVar, endVar, containerVar, 'await')
  lines.push(`awaitBlock(effect, ${startVar}, ${endVar}, () => (${expr}), (__phase, __value) => {`)
  lines.push(`  const __frag = document.createDocumentFragment();`)
  lines.push(`  if (__phase === "pending") {`)
  if (node.pending) emitBranch(lines, node.pending, scope, inSvg, '    ')
  lines.push(`  } else if (__phase === "then") {`)
  if (node.thenChildren) {
    if (node.thenName) lines.push(`    const ${node.thenName} = __value;`)
    const inner = new Set([...scope, ...(node.thenName ? paramNames([node.thenName]) : [])])
    emitBranch(lines, node.thenChildren, inner, inSvg, '    ')
  }
  lines.push(`  } else {`)
  if (node.catchChildren) {
    if (node.catchName) lines.push(`    const ${node.catchName} = __value;`)
    const inner = new Set([...scope, ...(node.catchName ? paramNames([node.catchName]) : [])])
    emitBranch(lines, node.catchChildren, inner, inSvg, '    ')
  }
  lines.push(`  }`)
  lines.push(`  return __frag;`)
  lines.push(`}, ${where});`)
  return containerVar
}

// {{#each item in items}}, {{#each item, i in items}},
// {{#each [k, v] in Object.entries(o)}}, {{#each { id } in rows}},
// {{#each post in posts key post.id}}.
// `{{#else}}` renders when the list is empty. A null/undefined list
// (or one whose expression throws) renders as empty.
//
// Rows are matched to items by key (eachBlock in the runtime): the item
// itself, or the `key` expression. A row is a function of its row object;
// with a `key` (the item behind a key can be a new object) or an index
// variable (it shifts) the row's bindings can change in place, so its
// variables are `let`, row.sync() re-reads them, and `effect` inside the
// row is the row's own, which re-runs when they change.
function compileEach(node, lines, scope, inSvg = false) {
  const startVar = nextVar('eachStart')
  const endVar = nextVar('eachEnd')
  const containerVar = nextVar('eachContainer')
  const rowVar = nextVar('row')
  const iterableExpr = generateTemplateExpression(node.iterable, scope)
  const innerScope = new Set([
    ...scope,
    ...paramNames([node.itemName]),
    ...(node.indexName ? [node.indexName] : []),
  ])
  const follow = Boolean(node.key || node.indexName)

  let keyFn = 'null'
  if (node.key) {
    const keyExpr = guard(generateTemplateExpression(node.key, innerScope), 'undefined', '{{#each}} key', node.line)
    keyFn = `(${node.itemName}, ${node.indexName ?? '__index'}) => ${keyExpr}`
  }

  emitMarkers(lines, startVar, endVar, containerVar, 'each')
  lines.push(`eachBlock(effect, ${startVar}, ${endVar}, () => ${guard(iterableExpr, '[]', '{{#each}} list', node.line)}, ${keyFn}, (${rowVar}) => {`)
  lines.push(`  let ${node.itemName} = ${rowVar}.item;`)
  if (node.indexName) lines.push(`  let ${node.indexName} = ${rowVar}.index;`)
  if (follow) {
    const resync = node.indexName ? ` ${node.indexName} = ${rowVar}.index;` : ''
    lines.push(`  ${rowVar}.sync = () => { (${node.itemName} = ${rowVar}.item);${resync} };`)
    lines.push(`  const effect = ${rowVar}.effect;`)
    followedRows.push(rowVar)
  }
  lines.push(`  const __frag = document.createDocumentFragment();`)
  try {
    emitBranch(lines, node.children, innerScope, inSvg, '  ')
  } finally {
    if (follow) followedRows.pop()
  }
  lines.push(`  return __frag;`)
  let extra = ''
  if (node.virtual) {
    const size = guard(generateTemplateExpression(node.virtual, scope), '40', '{{#each}} virtual row height', node.line)
    extra = `, virtual: () => ${size}, spacer: ${JSON.stringify(SPACER_TAGS[node.parentTag] ?? 'div')}`
  } else if (node.measured) {
    // `virtual` alone: each row's height is measured as it renders.
    extra = `, virtual: "measure", spacer: ${JSON.stringify(SPACER_TAGS[node.parentTag] ?? 'div')}`
  }
  if (node.elseChildren) {
    lines.push(`}, { track: ${follow}${extra}, renderElse: () => {`)
    lines.push(`  const __frag = document.createDocumentFragment();`)
    emitBranch(lines, node.elseChildren, scope, inSvg, '  ')
    lines.push(`  return __frag;`)
    lines.push(`} });`)
  } else {
    lines.push(`}, { track: ${follow}${extra} });`)
  }

  return containerVar
}

// The page's or component's own actions (generateTemplate's `actions`).
let actionNames = new Set()
const CALLBACK_VALUES = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'CallExpression'])

const isActionName = (node, scope) => node?.type === 'Identifier' && actionNames.has(node.name) && !scope.has(node.name)

// Whether a component's prop may be one of the actions itself, by name:
// {{ save }}, {{ editing ? save : create }}, {{ onSave ?? save }}.
function namesAction(node, scope) {
  if (!node) return false
  if (isActionName(node, scope)) return true
  if (node.type === 'TernaryExpression') return namesAction(node.consequent, scope) || namesAction(node.alternate, scope)
  if (node.type === 'NullishCoalescingExpression' || isLogical(node)) return namesAction(node.left, scope) || namesAction(node.right, scope)
  return false
}

const isLogical = (node) => node.type === 'BinaryExpression' && (node.operator === '&&' || node.operator === '||')

// The same expression with those actions bound to this component.
function boundActions(node, scope) {
  const expr = generateTemplateExpression(node, scope)
  if (!namesAction(node, scope)) return expr
  if (node.type === 'Identifier') return `(${expr}).bind(instance)`
  if (node.type === 'TernaryExpression') {
    return `(${generateTemplateExpression(node.condition, scope)} ? ${boundActions(node.consequent, scope)} : ${boundActions(node.alternate, scope)})`
  }
  const operator = node.type === 'NullishCoalescingExpression' ? '??' : node.operator
  return `(${boundActions(node.left, scope)} ${operator} ${boundActions(node.right, scope)})`
}

function isComponentTag(tag) {
  return COMPONENT_TAG_PATTERN.test(tag)
}

// <Portal to="body">…</Portal> (portalBlock in the runtime): an anchor
// comment where the tag is; the content goes to the end of `to`.
function compilePortal(node, lines, scope) {
  const to = node.attributes.find((attr) => attr.name === 'to')
  for (const attr of node.attributes) {
    if (attr !== to) {
      throw new Error(`<Portal> takes only "to", the element its content goes into: <Portal to="body"> (line ${attr.line ?? node.line})`)
    }
  }
  if (!to || (!to.dynamic && !String(to.value ?? '').trim())) {
    throw new Error(`<Portal> needs "to", a selector or an element: <Portal to="body"> (line ${node.line})`)
  }
  const target = to.dynamic
    ? guard(generateTemplateExpression(to.value, scope), 'null', '<Portal> to', to.line ?? node.line)
    : JSON.stringify(String(to.value).trim())
  const anchorVar = nextVar('portal')
  lines.push(`const ${anchorVar} = document.createComment("portal");`)
  lines.push(`portalBlock(effect, ${anchorVar}, () => (${target}), () => {`)
  lines.push(`  const __frag = document.createDocumentFragment();`)
  emitBranch(lines, node.children, scope, false, '  ')
  lines.push(`  return __frag;`)
  lines.push(`}, ${JSON.stringify(`<Portal> at line ${node.line}`)});`)
  return anchorVar
}

function compileElement(node, lines, scope, inSvg = false) {
  if (node.tag === 'Portal') return inBlock('portal', () => compilePortal(node, lines, scope))
  if (isComponentTag(node.tag)) {
    const varName = nextVar('component')
    const tagLiteral = JSON.stringify(node.tag)

    // `lazy`: mounted when it comes into view (lazyBlock in the runtime).
    const lazyAttr = node.attributes.find((attr) => attr.name === 'lazy')
    if (lazyAttr && lazyAttr.dynamic) {
      throw new Error(`<${node.tag}> lazy takes no value: write <${node.tag} lazy> (line ${lazyAttr.line})`)
    }
    const refAttr = node.attributes.find((attr) => attr.name === 'bind:this')
    for (const attr of node.attributes) {
      if (attr === refAttr) continue
      if (/^(bind|class|style|transition|in|out|animate|use):/.test(attr.name) || /^on[A-Za-z]+\./.test(attr.name)) {
        throw new Error(
          `<${node.tag}> ${attr.name}: bind:, class:, style:, use:, transitions and event modifiers only work on HTML elements, not components (bind:this is the exception); put it on an element inside the component (line ${attr.line})`,
        )
      }
    }
    const ref = refAttr ? refSetter(node, refAttr, scope) : null
    const propEntries = node.attributes.filter((attr) => attr !== lazyAttr && attr !== refAttr).map((attr) => {
      const key = JSON.stringify(attr.name)
      if (!attr.dynamic) return `${key}: ${JSON.stringify(attr.value)}`

      let expr = generateTemplateExpression(attr.value, scope)

      // An action given by name (onSave="{{ save }}") loses its `this` the
      // moment the child calls it: bound here, where `instance` is in
      // scope. Bound once, so the child always gets the same function.
      if (isActionName(attr.value, scope)) return `${key}: (${expr}).bind(instance)`
      if (namesAction(attr.value, scope)) expr = boundActions(attr.value, scope)

      if (/^on[A-Z]/.test(attr.name)) {
        // A handler written in place, or made by a call, is a plain value.
        if (CALLBACK_VALUES.has(attr.value.type)) return `${key}: ${expr}`
        // A function in a field of this component is called on it.
        if (attr.value.type === 'Identifier') expr = `((v) => (typeof v === "function" ? v.bind(instance) : v))(${expr})`
      }

      // A constant is passed as it is: nothing can change it.
      if (constantOf(attr.value, scope)) return `${key}: ${expr}`

      // Everything else is a lazy getter: the child reads it inside its
      // own effects, so `<Child value="{{ count }}">` stays live instead
      // of being a snapshot taken at mount().
      const follow = followedRows.map((row) => `${row}.track(); `).join('')
      return `get ${key}() { ${follow}return ${guard(expr, 'undefined', `<${node.tag}> prop "${attr.name}"`, attr.line)}; }`
    })
    // Children become render functions the component calls from its
    // <slot> elements. They are compiled HERE, in the parent's scope,
    // so they see the parent's state and any {{#each}} variables.
    // Snippets in the content are declared here, so every slot's content
    // can render them.
    const content = declareSnippets(node.children, lines, scope, inSvg)
    let slotFns
    try {
      slotFns = compileSlotFunctions({ ...node, children: content }, scope, inSvg)
    } finally {
      snippetScopes.pop()
    }
    if (slotFns) propEntries.push(`"__slots": ${slotFns}`)
    const propsExpr = `{ ${propEntries.join(', ')} }`

    if (lazyAttr) {
      const startVar = nextVar('lazyStart')
      const endVar = nextVar('lazyEnd')
      const containerVar = nextVar('lazyContainer')
      emitMarkers(lines, startVar, endVar, containerVar, 'lazy')
      lines.push(`lazyBlock(${startVar}, ${endVar}, () => {`)
      if (ref) lines.push(`  if (components[${tagLiteral}]) { const __m = components[${tagLiteral}].mount(document, ${propsExpr}); __tylixRef(__m.instance, ${ref}); return __m.node; }`)
      else lines.push(`  if (components[${tagLiteral}]) return components[${tagLiteral}].mount(document, ${propsExpr}).node;`)
      lines.push(`  console.warn('Component "' + ${tagLiteral} + '" not found. Did you forget to restart tylix dev after creating it?');`)
      lines.push(`  return document.createComment(${tagLiteral} + ' not found');`)
      lines.push(`}, ${tagLiteral});`)
      return containerVar
    }

    lines.push(`let ${varName};`)
    lines.push(`if (components[${tagLiteral}]) {`)
    if (ref) {
      lines.push(`  const __m = components[${tagLiteral}].mount(document, ${propsExpr});`)
      lines.push(`  ${varName} = __m.node;`)
      lines.push(`  __tylixRef(__m.instance, ${ref});`)
    } else {
      lines.push(
        `  ${varName} = components[${tagLiteral}].mount(document, ${propsExpr}).node;`,
      )
    }
    lines.push(`} else {`)
    lines.push(
      `  console.warn('Component "' + ${tagLiteral} + '" not found. Did you forget to restart tylix dev after creating it?');`,
    )
    lines.push(
      `  ${varName} = document.createComment(${tagLiteral} + ' not found');`,
    )
    lines.push(`}`)
    return varName
  }

  // Once we're inside an <svg>, every descendant (path, circle, g,
  // etc.) needs the SVG namespace too -- createElement() without a
  // namespace produces a non-rendering element that still LOOKS
  // correct in the DOM inspector.
  const isSvgRoot = node.tag === 'svg'
  const nsForThisNode = inSvg || isSvgRoot
  const childInSvg = isSvgRoot ? true : inSvg

  if (node.tag === 'slot' && !inSvg) {
    return compileSlot(node, lines, scope)
  }

  const cloned = compileCloned(node, lines, scope, inSvg)
  if (cloned) return cloned

  const varName = nextVar('el')
  if (nsForThisNode) {
    lines.push(
      `const ${varName} = document.createElementNS(${JSON.stringify(SVG_NS)}, ${JSON.stringify(node.tag)});`,
    )
  } else {
    lines.push(
      `const ${varName} = document.createElement(${JSON.stringify(node.tag)});`,
    )
  }

  const binds = compileAttributes(varName, node, node.attributes, lines, scope)

  for (const child of node.children) {
    const childVar = compileNode(child, lines, scope, childInSvg)
    lines.push(`${varName}.appendChild(${childVar});`)
  }

  // After the children, so a <select>'s options exist before its value
  // is set.
  for (const attr of binds) compileBind(varName, node, attr, lines, scope)

  return varName
}

// An element's attributes (those in `attrs`): static ones, effects for
// the dynamic ones, class:/style: directives and listeners. Returns its
// bind: attributes, which the caller compiles once the children exist.
function compileAttributes(varName, node, attrs, lines, scope) {
  const directives = { classes: [], styles: [], binds: [] }
  let classAttr = null
  let styleAttr = null
  for (const attr of attrs) {
    if (attr.name.startsWith('class:')) directives.classes.push(attr)
    else if (attr.name.startsWith('style:')) directives.styles.push(attr)
    else if (attr.name.startsWith('bind:')) directives.binds.push(attr)
    else if (TRANSITION_ATTR.test(attr.name)) compileTransition(varName, node, attr, lines, scope)
    else if (attr.name.startsWith('use:')) compileAction(varName, node, attr, lines, scope)
    else if (attr.name === 'class' && attr.dynamic) classAttr = attr
    else if (attr.name === 'style' && attr.dynamic) styleAttr = attr
    else compileAttribute(varName, node.tag, attr, lines, scope)
  }
  compileClassAndStyle(varName, classAttr, styleAttr, directives, lines, scope)
  return directives.binds
}

// transition:fade, in:fly, out:slide (with options: transition:fade="{{
// { duration: 150 } }}") and animate:flip: registered with the block the
// element belongs to, which plays them (runtime/reactive.js).
const TRANSITION_ATTR = /^(transition|in|out|animate):/
const TRANSITION_NAMES = ['fade', 'fly', 'scale', 'slide']
function compileTransition(elVar, node, attr, lines, scope) {
  const [kind, name] = attr.name.split(':')
  const where = `${attr.name} on <${node.tag}> (line ${attr.line})`
  if (kind === 'animate') {
    if (name !== 'flip') throw new Error(`${where}: the only animation is animate:flip`)
    const inner = blockKinds.at(-1)
    if (inner !== undefined && inner !== 'each') {
      throw new Error(`${where}: animate:flip moves the rows of an {{#each}}, so it goes on an element of the row itself, not inside an {{#${inner}}}`)
    }
  } else if (!TRANSITION_NAMES.includes(name) && !/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(name)) {
    throw new Error(`${where}: a transition is ${TRANSITION_NAMES.join(', ')}, or the name of your own transition function, like ${kind}:pop`)
  }
  let options = 'null'
  if (attr.dynamic) options = `() => (${generateTemplateExpression(attr.value, scope)})`
  else if (attr.value !== true && attr.value !== '' && attr.value != null) {
    throw new Error(`${where} takes its options as {{ }}, like ${attr.name}="{{ { duration: 150 } }}"`)
  }
  // Any other name is a function in scope (an action, a helper, a
  // capability's member): (element, options) => keyframes.
  const custom = kind !== 'animate' && !TRANSITION_NAMES.includes(name)
    ? `, () => (${generateTemplateExpression(parseExpressionString(name), scope)})`
    : ''
  lines.push(`__tylixTransition(${elVar}, ${JSON.stringify(kind)}, ${JSON.stringify(name)}, ${options}${custom});`)
}

// use:tooltip, use:tooltip="{{ text }}", use:Charts.draw="{{ data }}":
// an action, a function called as (element, value) once the element is
// on the page (__tylixUse in the runtime). It may return a cleanup,
// which runs when the element goes away or before it is called again
// with a new value.
function compileAction(elVar, node, attr, lines, scope) {
  const name = attr.name.slice('use:'.length)
  const where = `${attr.name} on <${node.tag}> (line ${attr.line})`
  if (!/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(name)) {
    throw new Error(`${where}: use: names an action, a function, like use:tooltip or use:Charts.draw`)
  }
  const fn = generateTemplateExpression(parseExpressionString(name), scope)
  let read = 'null'
  if (attr.dynamic) read = `() => ${guard(generateTemplateExpression(attr.value, scope), 'undefined', `${attr.name} value`, attr.line)}`
  else if (attr.value !== true && attr.value !== '' && attr.value != null) {
    throw new Error(`${where} takes its value as {{ }}, like ${attr.name}="{{ text }}"`)
  }
  // Called as a method (instance.tooltip(el, v)), so `this` stays the page.
  lines.push(`__tylixUse(${elVar}, () => ${fn}, (__el, __v) => ${templateMarker(attr.line)}${fn}(__el, __v), ${read}, ${JSON.stringify(`${attr.name} (line ${attr.line})`)});`)
}

// bind:this="{{ input }}": the element (or a component's instance) is
// written to `input` when it is built, and back to null when it goes
// away (if `input` still holds it). Returns "get, set" for __tylixRef.
function refSetter(node, attr, scope) {
  const where = `bind:this on <${node.tag}> (line ${attr.line})`
  if (!attr.dynamic) throw new Error(`${where} needs a {{ }} value, like bind:this="{{ input }}"`)
  const target = attr.value
  const assignable =
    (target.type === 'Identifier' && !scope.has(target.name)) ||
    (target.type === 'MemberExpression' && !hasOptionalLink(target))
  if (!assignable) {
    throw new Error(`${where} must name a state field or a property (like {{ input }} or {{ refs.name }}), not a computed value, loop variable or call`)
  }
  const lhs = generateTemplateExpression(target, scope)
  return `() => ${lhs}, (__v) => { ${lhs} = __v; }`
}

// Template cloning (codegen/staticMarkup.js): the element and what's
// below it come from one clone of their static markup; the render code
// then sets the text with {{ }} in it, inserts the holes (blocks,
// components, what the parser would move) and wires the attributes left
// to code. Null when the element can't be cloned.
// Off only in tests, to compare against building every node.
let cloning = true

function compileCloned(node, lines, scope, inSvg) {
  if (!cloning) return null
  const directive = (prefix) => node.attributes.some((a) => a.name.startsWith(prefix))
  const attrMarkup = (attr, tag) => {
    if (/^(class|style|bind|transition|in|out|animate|use):/.test(attr.name)) return null
    const event = EVENT_WITH_MODIFIERS.exec(attr.name)
    if (event && (event[2] || EVENT_ATTR_PREFIX.test(attr.name))) return null
    if (!attr.dynamic) return ` ${attr.name}="${escapeAttr(String(attr.value))}"`
    const lowerTag = String(tag).toLowerCase()
    if (LIVE_PROPERTY_ATTRS.has(attr.name) && LIVE_PROPERTY_TAGS.has(lowerTag)) return null
    if ((attr.name === 'class' || attr.name === 'style') && directive(`${attr.name}:`)) return null
    const folded = constantText(attr.value, scope)
    if (!folded) return null
    const v = folded.value
    if (BOOLEAN_ATTRS.has(attr.name)) return v ? ` ${attr.name}=""` : ''
    return v == null ? '' : ` ${attr.name}="${escapeAttr(String(v))}"`
  }
  const textOf = (expression) => {
    const folded = constantText(expression, scope)
    return folded ? (folded.value == null ? '' : String(folded.value)) : null
  }
  const plan = planTemplate(node, inSvg, { attrMarkup, constantText: textOf })
  if (!plan) return null

  const wanted = new Set([0])
  for (const e of plan.elements) wanted.add(e.index)
  for (const t of plan.texts) wanted.add(t.index)
  for (const h of plan.holes) {
    wanted.add(h.parent)
    if (h.anchor !== null) wanted.add(h.anchor)
  }
  const picks = [...wanted].sort((a, b) => a - b)
  const refs = new Map(picks.map((i) => [i, nextVar(i === 0 ? 'el' : 'node')]))
  lines.push(
    `const [${picks.map((i) => refs.get(i)).join(', ')}] = __tylixClone(document, ${JSON.stringify(plan.html)}, ${plan.size}, [${picks.join(', ')}]);`,
  )

  for (const t of plan.texts) compileTextRun(refs.get(t.index), t.parts, lines, scope)
  for (const h of plan.holes) {
    const holeVar = h.node.type === 'TextRun' ? compileTextHole(h.node.parts, lines, scope) : compileNode(h.node, lines, scope, h.inSvg)
    const parentVar = refs.get(h.parent)
    lines.push(h.anchor === null ? `${parentVar}.appendChild(${holeVar});` : `${parentVar}.insertBefore(${holeVar}, ${refs.get(h.anchor)});`)
  }
  const binds = []
  for (const e of plan.elements) {
    for (const attr of compileAttributes(refs.get(e.index), e.node, e.codeAttrs, lines, scope)) binds.push([e, attr])
  }
  // After the holes, so a <select>'s options exist before its value is set.
  for (const [e, attr] of binds) compileBind(refs.get(e.index), e.node, attr, lines, scope)
  return refs.get(0)
}

// A run of text the markup can't hold (staticMarkup.js): its own node.
function compileTextHole(parts, lines, scope) {
  const varName = nextVar('text')
  if (parts.length === 1 && typeof parts[0] === 'string') {
    lines.push(`const ${varName} = document.createTextNode(${JSON.stringify(parts[0])});`)
    return varName
  }
  lines.push(`const ${varName} = document.createTextNode("");`)
  compileTextRun(varName, parts, lines, scope)
  return varName
}

// A text node showing a run of text and {{ }}: one effect sets it all.
function compileTextRun(textVar, parts, lines, scope) {
  const read = (part) => guard(generateTemplateExpression(part.expression, scope), '""', '{{ }} interpolation', part.line)
  if (parts.length === 1) {
    lines.push(`effect(() => { const __v = ${read(parts[0])}; ${textVar}.nodeValue = __v == null ? "" : __v; });`)
    return
  }
  const steps = parts.map((part) =>
    typeof part === 'string' ? `__s += ${JSON.stringify(part)};` : `{ const __v = ${read(part)}; if (__v != null) __s += __v; }`,
  )
  lines.push(`effect(() => { let __s = ""; ${steps.join(' ')} ${textVar}.nodeValue = __s; });`)
}

// Attributes that reflect live user-editable DOM state -- setting
// them via setAttribute() only seeds the *initial* value; once the
// user interacts with the control, the live property diverges from
// the attribute and further setAttribute() calls stop being visible.
// These need the property set directly instead.
const LIVE_PROPERTY_ATTRS = new Set(['value', 'checked'])
const LIVE_PROPERTY_TAGS = new Set(['input', 'textarea', 'select'])

// Attributes where HTML only cares whether they're *present*, not
// their string value. These need add/removeAttribute based on the JS
// value's truthiness, not a literal setAttribute call.
const BOOLEAN_ATTRS = new Set([
  'disabled',
  'checked',
  'readonly',
  'required',
  'selected',
  'multiple',
  'hidden',
  'autofocus',
  'open',
])

function compileAttribute(elVar, tag, attr, lines, scope) {
  const eventMatch = EVENT_WITH_MODIFIERS.exec(attr.name)
  if (eventMatch && (eventMatch[2] || EVENT_ATTR_PREFIX.test(attr.name))) {
    const eventName = eventMatch[1].toLowerCase()
    const modifiers = eventMatch[2] ? eventMatch[2].slice(1).split('.') : []
    const { guards, options } = eventModifiers(modifiers, attr)
    if (!attr.dynamic) {
      throw new Error(
        `Event attribute "${attr.name}" must use {{ }} binding, got a static string.`,
      )
    }

    // Templates reference the DOM event as either "$event" or the
    // bare "event" -- both are treated as the same local so neither
    // gets mistakenly prefixed with "instance.".
    const scopeWithEvent = new Set([...scope, '$event', 'event'])
    const expr = generateTemplateExpression(attr.value, scopeWithEvent)

    const opts = options.length ? `, { ${options.join(', ')} }` : ''
    if (FUNCTION_VALUED.has(attr.value.type)) {
      // Function value: call it with the event.
      lines.push(
        `${templateMarker(attr.line)}${elVar}.addEventListener(${JSON.stringify(eventName)}, ($event) => { const event = $event; ${guards}return batch(() => ${templateMarker(attr.line)}${expr}($event)); }${opts});`,
      )
      return
    }

    // Statement: run it when the event fires. Handlers that contain
    // `await` become async arrows. Either way the handler is one batch:
    // the DOM catches up once, when it returns (or reaches an await).
    const asyncPrefix = /\bawait\b/.test(expr) ? 'async ' : ''
    lines.push(
      `${templateMarker(attr.line)}${elVar}.addEventListener(${JSON.stringify(eventName)}, ($event) => { const event = $event; ${guards}return batch(${asyncPrefix}() => { ${templateMarker(attr.line)}${expr}; }); }${opts});`,
    )
    return
  }

  if (attr.dynamic) {
    const nameLit = JSON.stringify(attr.name)
    const useProperty =
      LIVE_PROPERTY_ATTRS.has(attr.name) && LIVE_PROPERTY_TAGS.has(tag)
    const useBoolean = BOOLEAN_ATTRS.has(attr.name) && !useProperty

    // A constant is set once, the way the effect below would set it.
    const folded = constantText(attr.value, scope)
    if (folded) {
      const v = folded.value
      if (useProperty) {
        lines.push(attr.name === 'value'
          ? `${elVar}.value = ${JSON.stringify(v == null ? '' : String(v))};`
          : `${elVar}.${attr.name} = ${!!v};`)
      } else if (useBoolean) {
        if (v) lines.push(`${elVar}.setAttribute(${nameLit}, "");`)
      } else if (v != null) {
        lines.push(`${elVar}.setAttribute(${nameLit}, ${JSON.stringify(String(v))});`)
      }
      return
    }

    const raw = generateTemplateExpression(attr.value, scope)
    const expr = guard(raw, 'undefined', `attribute "${attr.name}"`, attr.line)

    if (useProperty) {
      // Set the live DOM property, not the attribute, so re-renders
      // after the user has typed actually update what's on screen.
      // `value` shows null/undefined as empty, `checked` is coerced.
      if (attr.name === 'value') {
        lines.push(
          `effect(() => { const __v = ${expr}; ${elVar}.value = __v == null ? "" : __v; });`,
        )
      } else {
        lines.push(`effect(() => { ${elVar}.${attr.name} = !!(${expr}); });`)
      }
    } else if (useBoolean) {
      // Boolean attribute: presence, not string value, is what
      // matters to the browser.
      lines.push(
        `effect(() => { if (${expr}) { ${elVar}.setAttribute(${nameLit}, ""); } else { ${elVar}.removeAttribute(${nameLit}); } });`,
      )
    } else {
      // null/undefined remove the attribute instead of writing the
      // string "undefined". false/0/"" are real values and are kept
      // (aria-expanded="false" must stay).
      lines.push(
        `effect(() => { const __v = ${expr}; if (__v == null) { ${elVar}.removeAttribute(${nameLit}); } else { ${elVar}.setAttribute(${nameLit}, __v); } });`,
      )
    }
    return
  }

  lines.push(
    `${elVar}.setAttribute(${JSON.stringify(attr.name)}, ${JSON.stringify(attr.value)});`,
  )
}

// <Card>children</Card>: children grouped by their slot="" attribute
// (default slot otherwise), each compiled into
// (document) => DocumentFragment, in the parent's scope.
function compileSlotFunctions(node, scope, inSvg) {
  const groups = new Map()
  for (const child of node.children) {
    let name = 'default'
    let target = child
    if (child.type === 'Element') {
      const slotAttr = child.attributes.find((a) => a.name === 'slot')
      if (slotAttr) {
        if (slotAttr.dynamic) {
          throw new Error(`slot="" must be a fixed name, not {{ }} (line ${slotAttr.line})`)
        }
        name = String(slotAttr.value)
        target = { ...child, attributes: child.attributes.filter((a) => a !== slotAttr) }
      }
    }
    if (!groups.has(name)) groups.set(name, [])
    groups.get(name).push(target)
  }
  if (groups.size === 0) return null
  const entries = [...groups].map(([name, children]) => {
    const body = compileChildrenIntoFragment(children, scope, '__frag', inSvg)
    return `${JSON.stringify(name)}: (document) => { const __frag = document.createDocumentFragment(); ${body.join(' ')} return __frag; }`
  })
  return `{ ${entries.join(', ')} }`
}

// <slot /> or <slot name="footer">fallback</slot> inside a component:
// what the parent passed for that slot, else the fallback children.
function compileSlot(node, lines, scope) {
  const nameAttr = node.attributes.find((a) => a.name === 'name')
  if (nameAttr && nameAttr.dynamic) {
    throw new Error(`<slot name=""> must be a fixed name, not {{ }} (line ${nameAttr.line})`)
  }
  const name = JSON.stringify(nameAttr ? String(nameAttr.value) : 'default')
  const varName = nextVar('slot')
  const fallback = compileChildrenIntoFragment(node.children, scope, '__frag', false)
  lines.push(
    `const ${varName} = (() => { const __slots = instance.__props && instance.__props.__slots; if (__slots && typeof __slots[${name}] === "function") return __slots[${name}](document); const __frag = document.createDocumentFragment(); ${fallback.join(' ')} return __frag; })();`,
  )
  return varName
}

// class:name="{{ cond }}", style:prop="{{ value }}", plus a dynamic
// class="" / style="". When both kinds are present they share ONE
// effect: rewriting the class attribute would otherwise drop classes
// a class: directive had added.
function compileClassAndStyle(elVar, classAttr, styleAttr, directives, lines, scope) {
  const valueOf = (attr, what) => {
    // class:active with no value is short for class:active="{{ active }}"
    if (!attr.dynamic) {
      const short = attr.name.split(':')[1]
      if (attr.value !== true || !/^[A-Za-z_$][\w$]*$/.test(short)) {
        throw new Error(`${attr.name} needs a {{ }} value (line ${attr.line})`)
      }
      return generateTemplateExpression({ type: 'Identifier', name: short }, scope)
    }
    return generateTemplateExpression(attr.value, scope)
  }

  // A class: directive with a constant value is a plain statement; it
  // still goes after class="" is set, which would otherwise undo it.
  const classToggles = directives.classes.map((attr) => {
    const name = attr.name.slice('class:'.length)
    if (!name) throw new Error(`class: needs a class name, like class:active (line ${attr.line})`)
    const cond = guard(valueOf(attr), 'false', `attribute "${attr.name}"`, attr.line)
    const folded = attr.dynamic && constantText(attr.value, scope)
    if (folded) return { constant: true, code: folded.value ? `${elVar}.classList.add(${JSON.stringify(name)});` : '' }
    return { constant: false, code: `${elVar}.classList.toggle(${JSON.stringify(name)}, !!(${cond}));` }
  }).filter((t) => t.code)
  const styleSets = directives.styles.map((attr) => {
    let prop = attr.name.slice('style:'.length)
    if (!prop) throw new Error(`style: needs a property, like style:color (line ${attr.line})`)
    if (!prop.startsWith('--')) prop = prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)
    const value = guard(valueOf(attr), 'undefined', `attribute "${attr.name}"`, attr.line)
    return `{ const __v = ${value}; if (__v == null || __v === false) { ${elVar}.style.removeProperty(${JSON.stringify(prop)}); } else { ${elVar}.style.setProperty(${JSON.stringify(prop)}, String(__v)); } }`
  })

  const setAttr = (attr) => {
    const v = guard(generateTemplateExpression(attr.value, scope), 'undefined', `attribute "${attr.name}"`, attr.line)
    return `{ const __v = ${v}; if (__v == null) { ${elVar}.removeAttribute(${JSON.stringify(attr.name)}); } else { ${elVar}.setAttribute(${JSON.stringify(attr.name)}, __v); } }`
  }

  // A constant class="" / style="" is set once, before the directives:
  // they only add and remove their own class or property, so they don't
  // need it set again each time.
  const setOnce = (attr) => {
    const folded = attr && constantText(attr.value, scope)
    if (!folded) return false
    if (folded.value != null) lines.push(`${elVar}.setAttribute(${JSON.stringify(attr.name)}, ${JSON.stringify(String(folded.value))});`)
    return true
  }
  if (setOnce(classAttr)) classAttr = null
  if (setOnce(styleAttr)) styleAttr = null

  if (classAttr) lines.push(`effect(() => { ${setAttr(classAttr)} ${classToggles.map((t) => t.code).join(' ')} });`)
  else for (const t of classToggles) lines.push(t.constant ? t.code : `effect(() => { ${t.code} });`)
  if (styleAttr) lines.push(`effect(() => { ${setAttr(styleAttr)} ${styleSets.join(' ')} });`)
  else for (const t of styleSets) lines.push(`effect(() => { ${t} });`)
}

const BINDABLE = {
  value: new Set(['input', 'textarea', 'select']),
  checked: new Set(['input']),
  group: new Set(['input']),
}

// bind:value / bind:checked / bind:group: the element shows the value,
// and user input writes it back.
function compileBind(elVar, node, attr, lines, scope) {
  const prop = attr.name.slice('bind:'.length)
  if (prop === 'this') {
    lines.push(`__tylixRef(${elVar}, ${refSetter(node, attr, scope)});`)
    return
  }
  const where = `${attr.name} on <${node.tag}> (line ${attr.line})`
  if (!BINDABLE[prop]) {
    throw new Error(`Unsupported ${where}: use bind:value, bind:checked, bind:group or bind:this`)
  }
  if (!BINDABLE[prop].has(node.tag)) {
    throw new Error(`${where}: ${prop} can only be bound on ${[...BINDABLE[prop]].map((t) => `<${t}>`).join(', ')}`)
  }
  if (!attr.dynamic) throw new Error(`${where} needs a {{ }} value, like bind:value="{{ query }}"`)
  const target = attr.value
  const assignable =
    (target.type === 'Identifier' && !scope.has(target.name)) ||
    (target.type === 'MemberExpression' && !hasOptionalLink(target))
  if (!assignable) {
    throw new Error(`${where} must name a state field or a property (like {{ query }} or {{ item.done }}), not a computed value, loop variable or call`)
  }
  const lhs = generateTemplateExpression(target, scope)
  const read = guard(lhs, 'undefined', `attribute "${attr.name}"`, attr.line)
  const staticAttr = (name) => {
    const a = node.attributes.find((x) => x.name === name && !x.dynamic)
    return a ? String(a.value).toLowerCase() : null
  }
  const type = staticAttr('type')
  const multiple = node.attributes.some((a) => a.name === 'multiple')
  // A field of a `form` (bind:value="{{ signup.email }}"): leaving the
  // input marks it touched, which shows its message (formOf).
  if (target.type === 'MemberExpression' && !target.computed && target.object.type === 'Identifier' && !scope.has(target.object.name)) {
    const owner = generateTemplateExpression(target.object, scope)
    const field = typeof target.property === 'string' ? target.property : target.property.name
    lines.push(`${elVar}.addEventListener("focusout", () => { const __f = ${owner}; if (__f && typeof __f.__touch === "function") __f.__touch(${JSON.stringify(field)}); });`)
  }

  if (prop === 'checked') {
    lines.push(`effect(() => { ${elVar}.checked = !!(${read}); });`)
    lines.push(`${elVar}.addEventListener("change", () => { ${lhs} = ${elVar}.checked; });`)
    return
  }
  if (prop === 'group') {
    if (type !== 'radio' && type !== 'checkbox') throw new Error(`${where}: bind:group needs type="radio" or type="checkbox"`)
    if (type === 'radio') {
      lines.push(`effect(() => { ${elVar}.checked = ${read} === ${elVar}.value; });`)
      lines.push(`${elVar}.addEventListener("change", () => { if (${elVar}.checked) ${lhs} = ${elVar}.value; });`)
    } else {
      // checkbox group: the bound value is an array of checked values
      lines.push(`effect(() => { const __v = ${read}; ${elVar}.checked = Array.isArray(__v) && __v.includes(${elVar}.value); });`)
      lines.push(`${elVar}.addEventListener("change", () => { const __cur = Array.isArray(${lhs}) ? ${lhs}.filter((x) => x !== ${elVar}.value) : []; ${lhs} = ${elVar}.checked ? [...__cur, ${elVar}.value] : __cur; });`)
    }
    return
  }
  // value
  if (node.tag === 'select' && multiple) {
    lines.push(`effect(() => { const __v = ${read}; const __list = Array.isArray(__v) ? __v.map(String) : []; for (const o of ${elVar}.options) o.selected = __list.includes(o.value); });`)
    lines.push(`${elVar}.addEventListener("change", () => { ${lhs} = Array.from(${elVar}.selectedOptions, (o) => o.value); });`)
    return
  }
  if (type === 'checkbox' || type === 'radio') {
    throw new Error(`${where}: use bind:checked for a checkbox, or bind:group for radios`)
  }
  const numeric = type === 'number' || type === 'range'
  const event = node.tag === 'select' ? 'change' : 'input'
  const fromInput = numeric ? `(${elVar}.value === "" ? null : Number(${elVar}.value))` : `${elVar}.value`
  // Only write when the field shows something else, so typing is never
  // interrupted (for numbers, "1." and "1.0" already mean 1).
  const same = numeric
    ? `(${elVar}.value === "" ? __v == null : Number(${elVar}.value) === __v)`
    : `(${elVar}.value === __s)`
  lines.push(`effect(() => { const __v = ${read}; const __s = __v == null ? "" : String(__v); if (!${same}) ${elVar}.value = __s; });`)
  lines.push(`${elVar}.addEventListener(${JSON.stringify(event)}, () => { ${lhs} = ${fromInput}; });`)
}

// a?.b.c is not assignable either.
function hasOptionalLink(node) {
  for (let n = node; n && n.type === 'MemberExpression'; n = n.object) {
    if (n.optional) return true
  }
  return false
}
