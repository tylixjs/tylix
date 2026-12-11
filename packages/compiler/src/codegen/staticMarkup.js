// Template cloning (T4): the static part of an element and what's below it,
// as HTML the runtime parses once and clones (__tylixClone in
// runtime/reactive.js), instead of one document.create* call per node.
//
// The browser parses that HTML with the HTML parser, which moves things
// around in some places: a <div> inside a <p> closes the <p>, a <tr>
// right inside a <table> gets a <tbody>, a <select> drops elements other
// than options, an <a> inside an <a> closes the outer one, and so on. The
// nodes the parser makes must be exactly the ones the compiler planned
// (the render code picks them by position, and hydration counts them), so
// anywhere the parser could do something of its own, the node is left out
// of the markup: it becomes a "hole", compiled the usual way and inserted
// with insertBefore. Holes are also what can't be static: {{#if}},
// {{#each}}, {{#await}}, {{@html}}, components and <slot>.
//
// Text: a run of text and {{ }} between two elements is one text node.
// A run with {{ }} in it is a single space in the markup, and the render
// code sets it. A run that would touch another in the markup (only holes
// between them) is made by the render code, or the parser would merge the
// two.

const SVG_NS = 'http://www.w3.org/2000/svg'

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])

// Never in the markup: raw text and RCDATA elements, document-level
// elements, ones the parser renames, and ones whose contents it treats
// specially.
const NEVER = new Set([
  'script', 'style', 'textarea', 'title', 'template', 'noscript', 'iframe', 'noembed', 'noframes',
  'xmp', 'plaintext', 'listing', 'html', 'head', 'body', 'frameset', 'frame', 'image', 'isindex',
  'math', 'slot', 'keygen', 'menuitem',
])

// Start tags that close an open <p>.
const CLOSES_P = new Set([
  'address', 'article', 'aside', 'blockquote', 'center', 'details', 'dialog', 'dir', 'div', 'dl',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header',
  'hgroup', 'hr', 'main', 'menu', 'nav', 'ol', 'p', 'pre', 'section', 'summary', 'table', 'ul', 'li',
  'dd', 'dt', 'search', 'plaintext', 'xmp', 'listing',
])
const HEADINGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

// The only elements the parser keeps as children of these.
const ONLY_CHILDREN = {
  table: new Set(['caption', 'colgroup', 'thead', 'tbody', 'tfoot']),
  thead: new Set(['tr']),
  tbody: new Set(['tr']),
  tfoot: new Set(['tr']),
  tr: new Set(['td', 'th']),
  colgroup: new Set(['col']),
  select: new Set(['option', 'optgroup', 'hr']),
  optgroup: new Set(['option']),
  option: new Set(),
}
// The parent these need (or to be the root of the markup).
const NEEDS_PARENT = {
  td: new Set(['tr']),
  th: new Set(['tr']),
  tr: new Set(['thead', 'tbody', 'tfoot']),
  thead: new Set(['table']),
  tbody: new Set(['table']),
  tfoot: new Set(['table']),
  caption: new Set(['table']),
  colgroup: new Set(['table']),
  col: new Set(['colgroup']),
  optgroup: new Set(['select']),
}
// No text inside these: the parser moves it out of tables and drops
// nothing but whitespace elsewhere.
const NO_TEXT = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr', 'colgroup', 'select', 'optgroup'])

// Inside <svg>, these start tags leave SVG for HTML; foreignObject, desc
// and title hold HTML.
const SVG_BREAKOUT = new Set([
  'b', 'big', 'blockquote', 'body', 'br', 'center', 'code', 'dd', 'div', 'dl', 'dt', 'em', 'embed',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'hr', 'i', 'img', 'li', 'listing', 'menu', 'meta',
  'nobr', 'ol', 'p', 'pre', 'ruby', 's', 'small', 'span', 'strong', 'strike', 'sub', 'sup', 'table',
  'tt', 'u', 'ul', 'var', 'font', 'foreignobject', 'desc', 'title', 'math', 'script', 'style',
])

// Scope boundaries: an element below one of these doesn't close an open
// <p>, <a>, <li>, ... above it.
const SCOPE = new Set(['applet', 'caption', 'html', 'table', 'td', 'th', 'marquee', 'object', 'template', 'svg'])

const ATTR_NAME = /^[^\s"'>/=\u0000-\u001f\u007f-\u009f]+$/

export function escapeText(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#13;')
}

function escapeAttr(value) {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/\r/g, '&#13;')
}

const isComponent = (node) => /^[A-Z]/.test(node.tag)
const isText = (node) => node.type === 'Text' || node.type === 'Interpolation'

/**
 * The markup for `root` and the nodes the render code needs, or null when
 * the element can't be cloned (then it is built the usual way).
 *
 *   attrMarkup(attr, tag)   ' name="value"', '' (nothing to write: an
 *                           attribute folded to null or false), or null
 *                           when the render code has to set it
 *   constantText(expr)      the text of a constant {{ }}, or null
 *
 * Returns { html, size, elements, texts, holes }: `size` nodes in
 * document order, numbered from 0 (the root); `elements` the elements
 * with attributes left to the render code ({ index, node, codeAttrs });
 * `texts` the runs with {{ }} ({ index, parts: [string | expression] });
 * `holes` what is inserted into the clone ({ parent, anchor, node, inSvg },
 * `anchor` the index of the node it goes before, or null for the end;
 * `node` is a template node, or { type: 'TextRun', parts } for text).
 */
export function planTemplate(root, inSvg, { attrMarkup, constantText }) {
  if (root.type !== 'Element' || isComponent(root)) return null
  if (inSvg && root.tag !== 'svg') return null
  const plan = { html: '', size: 0, elements: [], texts: [], holes: [] }
  const rootCtx = { parent: null, inP: false, inA: false, inForm: false, inButton: false, inLi: false, inDdDt: false, inSvg: false, inSelect: false }
  if (!elementFits(root, rootCtx, attrMarkup)) return null
  writeElement(root, rootCtx, plan, attrMarkup, constantText)
  // A lone element without attributes is as quick to create as to clone.
  if (plan.size === 1 && !/^<[^ >]+ /.test(plan.html)) return null
  return plan
}

function lower(tag) {
  return String(tag).toLowerCase()
}

// Whether the parser builds `node` as written at this place. Holes are
// fine anywhere: they never go through the parser.
function elementFits(node, ctx, attrMarkup) {
  if (node.type !== 'Element' || isComponent(node)) return false
  const tag = lower(node.tag)
  if (ctx.inSvg) {
    if (SVG_BREAKOUT.has(tag) || tag === 'slot') return false
  } else {
    if (NEVER.has(tag)) return false
    const parent = ctx.parent
    if (parent && ONLY_CHILDREN[parent] && !ONLY_CHILDREN[parent].has(tag)) return false
    if (NEEDS_PARENT[tag] && parent && !NEEDS_PARENT[tag].has(parent)) return false
    if (ctx.inP && CLOSES_P.has(tag)) return false
    if (tag === 'a' && ctx.inA) return false
    if (tag === 'form' && ctx.inForm) return false
    if (tag === 'button' && ctx.inButton) return false
    if (tag === 'li' && ctx.inLi) return false
    if ((tag === 'dd' || tag === 'dt') && ctx.inDdDt) return false
    if (HEADINGS.has(tag) && parent && HEADINGS.has(parent)) return false
    if ((tag === 'select' || tag === 'option' || tag === 'optgroup') && parent === 'option') return false
    if (tag === 'select' && ctx.inSelect) return false
    if (tag === 'nobr' && parent === 'nobr') return false
    if (VOID.has(tag) && node.children.length) return false
    if (NO_TEXT.has(tag) && node.children.some(isText)) return false
  }
  // Attributes the markup carries: valid names, no name twice.
  const seen = new Set()
  for (const attr of node.attributes) {
    const markup = attrMarkup(attr, node.tag)
    if (markup === null) continue
    if (!ATTR_NAME.test(attr.name)) return false
    const name = ctx.inSvg || tag === 'svg' ? attr.name : lower(attr.name)
    if (seen.has(name)) return false
    seen.add(name)
  }
  for (const child of node.children) {
    if (child.type === 'Text' && child.value.includes('\u0000')) return false
  }
  return true
}

function childContext(node, ctx) {
  const tag = lower(node.tag)
  const scoped = SCOPE.has(tag)
  return {
    parent: tag,
    inSvg: ctx.inSvg || tag === 'svg',
    inP: scoped || tag === 'button' ? false : ctx.inP || tag === 'p',
    inA: scoped ? false : ctx.inA || tag === 'a',
    inForm: ctx.inForm || tag === 'form',
    inButton: scoped ? false : ctx.inButton || tag === 'button',
    inLi: scoped || tag === 'ol' || tag === 'ul' ? false : ctx.inLi || tag === 'li',
    inDdDt: scoped ? false : ctx.inDdDt || tag === 'dd' || tag === 'dt',
    inSelect: ctx.inSelect || tag === 'select',
  }
}

function writeElement(node, ctx, plan, attrMarkup, constantText) {
  const index = plan.size++
  const svg = ctx.inSvg || node.tag === 'svg'
  const tag = svg ? node.tag : lower(node.tag)
  let open = `<${tag}`
  const codeAttrs = []
  for (const attr of node.attributes) {
    const markup = attrMarkup(attr, node.tag)
    if (markup === null) codeAttrs.push(attr)
    else open += markup
  }
  plan.html += open + '>'
  if (codeAttrs.length) plan.elements.push({ index, node, codeAttrs })
  if (VOID.has(lower(node.tag)) && !svg) return

  const inner = childContext(node, ctx)
  // Children: runs of text, elements in the markup, and holes.
  const items = []
  for (const child of node.children) {
    if (isText(child)) {
      const last = items[items.length - 1]
      if (last && last.kind === 'run') last.nodes.push(child)
      else items.push({ kind: 'run', nodes: [child] })
    } else if (child.type === 'Element' && elementFits(child, inner, attrMarkup)) {
      items.push({ kind: 'element', node: child })
    } else {
      items.push({ kind: 'hole', node: child })
    }
  }

  const pendingHoles = []
  const placeHoles = (anchor) => {
    for (const hole of pendingHoles) plan.holes.push({ parent: index, anchor, node: hole, inSvg: inner.inSvg })
    pendingHoles.length = 0
  }
  let lastWasText = false
  let first = true
  for (const item of items) {
    if (item.kind === 'hole') {
      pendingHoles.push(item.node)
      continue
    }
    if (item.kind === 'run') {
      const parts = runParts(item.nodes, constantText)
      if (parts.length === 0) continue
      if (lastWasText) {
        // It would touch the text before it in the markup (only holes
        // between them), and the parser would make them one: it is made by
        // the render code instead, like a hole.
        pendingHoles.push({ type: 'TextRun', parts })
        continue
      }
      const nodeIndex = plan.size++
      placeHoles(nodeIndex)
      if (parts.length === 1 && typeof parts[0] === 'string') {
        let text = escapeText(parts[0])
        // The parser drops a newline right after <pre>.
        if (first && tag === 'pre' && text.startsWith('\n')) text = '\n' + text
        plan.html += text
      } else {
        plan.html += ' '
        plan.texts.push({ index: nodeIndex, parts })
      }
      lastWasText = true
    } else {
      placeHoles(plan.size)
      writeElement(item.node, inner, plan, attrMarkup, constantText)
      lastWasText = false
    }
    first = false
  }
  placeHoles(null)
  plan.html += `</${tag}>`
}

// A run's parts: strings for its text and constant {{ }}, merged, and the
// Interpolation nodes for the rest. Empty when it is all empty text.
function runParts(nodes, constantText) {
  const parts = []
  const add = (text) => {
    if (text === '') return
    if (typeof parts[parts.length - 1] === 'string') parts[parts.length - 1] += text
    else parts.push(text)
  }
  for (const node of nodes) {
    if (node.type === 'Text') add(node.value)
    else {
      const constant = constantText(node.expression)
      if (constant !== null) add(constant)
      else parts.push(node)
    }
  }
  return parts
}

export { SVG_NS, escapeAttr }
