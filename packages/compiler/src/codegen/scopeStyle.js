// Scoped styles (`style scoped`): the file's CSS applies only to elements
// its own template creates.
//
//   - scopeAttribute(source): the attribute, `data-t-<hash of the file>`.
//   - scopeTemplate(nodes, attribute): puts it on every HTML element of
//     the template, slot content included (a page styles what it passes
//     to a component). Not on component tags (that would be a prop), not
//     on <slot> itself (it renders nothing), not inside {{@html}}.
//   - scopeCss(css, attribute): adds `[attribute]` to the last compound
//     of every selector, before a pseudo-element: `.card h2` becomes
//     `.card h2[data-t-x]`, `a:hover::after` becomes
//     `a:hover[data-t-x]::after`. `:global(...)` opts a compound out:
//     `:global(.dark) .card` scopes `.card`, `.list :global(li)` scopes
//     `.list`, and a selector that is all global is left alone. Rules in
//     @media, @supports, @container, @layer and @scope blocks are
//     rewritten; @keyframes, @font-face, @page and the like are not.
//     Nested rules (CSS nesting) are rewritten too, except where their
//     last compound has `&`: it is the parent, already scoped.

import crypto from 'node:crypto'

export function scopeAttribute(source) {
  return `data-t-${crypto.createHash('sha256').update(source).digest('hex').slice(0, 8)}`
}

export function scopeTemplate(nodes, attribute) {
  return nodes.map((node) => scopeNode(node, attribute))
}

const COMPONENT_TAG = /^[A-Z]/

function scopeNode(node, attribute) {
  if (!node || typeof node !== 'object') return node
  const out = { ...node }
  for (const key of ['children', 'elseChildren', 'pending', 'thenChildren', 'catchChildren']) {
    if (Array.isArray(node[key])) out[key] = node[key].map((child) => scopeNode(child, attribute))
  }
  if (node.type === 'Element' && !COMPONENT_TAG.test(node.tag) && node.tag !== 'slot') {
    out.attributes = [...node.attributes, { type: 'Attribute', name: attribute, value: '', dynamic: false, line: node.line }]
  }
  return out
}

// At-rules whose block holds rules to rewrite. Any other at-rule's block
// is copied as it is.
const RULE_BLOCKS = new Set(['media', 'supports', 'container', 'layer', 'scope', 'document', 'starting-style'])

export function scopeCss(css, attribute) {
  const out = []
  const end = parseList(css, 0, false, false, attribute, out)
  if (end < css.length) out.push(css.slice(end))
  return out.join('')
}

// Rules (and, inside a style rule, declarations) up to the `}` that
// closes the block, or the end. Returns where it stopped.
function parseList(css, i, inStyleRule, inBlock, attribute, out) {
  const n = css.length
  while (i < n) {
    const gapEnd = skipSpaceAndComments(css, i)
    out.push(css.slice(i, gapEnd))
    i = gapEnd
    if (i >= n) return i
    if (css[i] === '}') {
      // A stray } at the top: keep it and go on.
      if (!inBlock) {
        out.push('}')
        i++
        continue
      }
      return i
    }
    const { stop, ch } = scanPrelude(css, i)
    const prelude = css.slice(i, stop)
    if (ch !== '{') {
      // A declaration, or a statement at-rule (@import, `@layer a, b;`).
      out.push(prelude)
      if (ch === ';') {
        out.push(';')
        i = stop + 1
      } else {
        i = stop
      }
      continue
    }
    const at = /^@([\w-]+)/.exec(prelude)
    if (at && !RULE_BLOCKS.has(at[1].toLowerCase())) {
      const close = matchingBrace(css, stop)
      out.push(css.slice(i, close + 1))
      i = close + 1
      continue
    }
    out.push(at ? prelude : scopeSelectorList(prelude, inStyleRule, attribute), '{')
    const close = parseList(css, stop + 1, at ? inStyleRule : true, true, attribute, out)
    if (close < n) out.push('}')
    i = close + 1
  }
  return i
}

function skipSpaceAndComments(css, i) {
  for (;;) {
    while (i < css.length && /\s/.test(css[i])) i++
    if (css[i] === '/' && css[i + 1] === '*') {
      const close = css.indexOf('*/', i + 2)
      i = close === -1 ? css.length : close + 2
      continue
    }
    return i
  }
}

// From i to the first `{`, `;` or `}` outside strings, comments and
// brackets.
function scanPrelude(css, i) {
  let depth = 0
  for (; i < css.length; i++) {
    const c = css[i]
    if (c === '"' || c === "'") i = skipString(css, i)
    else if (c === '/' && css[i + 1] === '*') {
      const close = css.indexOf('*/', i + 2)
      i = close === -1 ? css.length : close + 1
    } else if (c === '(' || c === '[') depth++
    else if (c === ')' || c === ']') depth = Math.max(0, depth - 1)
    else if (depth === 0 && (c === '{' || c === ';' || c === '}')) return { stop: i, ch: c }
  }
  return { stop: css.length, ch: null }
}

// The `}` matching the `{` at i (or the last index).
function matchingBrace(css, i) {
  let depth = 0
  for (; i < css.length; i++) {
    const c = css[i]
    if (c === '"' || c === "'") i = skipString(css, i)
    else if (c === '/' && css[i + 1] === '*') {
      const close = css.indexOf('*/', i + 2)
      i = close === -1 ? css.length : close + 1
    } else if (c === '{') depth++
    else if (c === '}' && --depth === 0) return i
  }
  return css.length - 1
}

// Index of the closing quote of the string starting at i.
function skipString(css, i) {
  const quote = css[i]
  for (i++; i < css.length && css[i] !== quote && css[i] !== '\n'; i++) {
    if (css[i] === '\\') i++
  }
  return i
}

// `a, b` -> each selector scoped. Whitespace around the list is kept.
export function scopeSelectorList(prelude, nested, attribute) {
  const lead = /^\s*/.exec(prelude)[0]
  const trail = /\s*$/.exec(prelude.slice(lead.length))[0]
  const body = prelude.slice(lead.length, prelude.length - trail.length).replace(/\/\*[\s\S]*?\*\//g, '')
  const selectors = splitTopLevel(body, ',')
  return lead + selectors.map((s) => scopeSelector(s, nested, attribute)).join(',') + trail
}

function scopeSelector(selector, nested, attribute) {
  const lead = /^\s*/.exec(selector)[0]
  const trail = /\s*$/.exec(selector.slice(lead.length))[0]
  const parts = splitCompounds(selector.slice(lead.length, selector.length - trail.length))
  let target = -1
  for (let k = 0; k < parts.length; k++) {
    const part = parts[k]
    if (part.combinator) continue
    const whole = wholeGlobal(part.text)
    if (whole !== null) {
      part.text = whole
      continue
    }
    part.text = unwrapGlobals(part.text)
    target = k
  }
  if (target !== -1 && !(nested && parts[target].text.includes('&'))) {
    const text = parts[target].text
    const at = pseudoElementAt(text)
    parts[target].text = `${text.slice(0, at)}[${attribute}]${text.slice(at)}`
  }
  return lead + parts.map((p) => p.text).join('') + trail
}

// Splits on `sep` outside strings and brackets.
function splitTopLevel(text, sep) {
  const pieces = []
  let depth = 0
  let from = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '"' || c === "'") i = skipString(text, i)
    else if (c === '(' || c === '[') depth++
    else if (c === ')' || c === ']') depth--
    else if (depth === 0 && c === sep) {
      pieces.push(text.slice(from, i))
      from = i + 1
    }
  }
  pieces.push(text.slice(from))
  return pieces
}

// `.a > .b c` -> [{text: '.a'}, {combinator, text: ' > '}, {text: '.b'},
// {combinator, text: ' '}, {text: 'c'}].
function splitCompounds(selector) {
  const parts = []
  let depth = 0
  let current = ''
  for (let i = 0; i < selector.length; i++) {
    const c = selector[i]
    if (c === '"' || c === "'") {
      const close = skipString(selector, i)
      current += selector.slice(i, close + 1)
      i = close
      continue
    }
    if (c === '\\') {
      current += selector.slice(i, i + 2)
      i++
      continue
    }
    if (c === '(' || c === '[') depth++
    else if (c === ')' || c === ']') depth--
    if (depth === 0 && (/\s/.test(c) || c === '>' || c === '+' || c === '~')) {
      let j = i
      while (j < selector.length && (/\s/.test(selector[j]) || '>+~'.includes(selector[j]))) j++
      if (current) parts.push({ text: current })
      parts.push({ combinator: true, text: selector.slice(i, j) })
      current = ''
      i = j - 1
      continue
    }
    current += c
  }
  if (current) parts.push({ text: current })
  return parts
}

// `:global(x)` as the whole compound: x. Otherwise null.
function wholeGlobal(text) {
  if (!text.startsWith(':global(')) return null
  const close = closingParen(text, ':global('.length - 1)
  return close === text.length - 1 ? text.slice(':global('.length, close) : null
}

// `a:global(.dark)` -> `a.dark`.
function unwrapGlobals(text) {
  let at = text.indexOf(':global(')
  while (at !== -1) {
    const open = at + ':global('.length - 1
    const close = closingParen(text, open)
    text = text.slice(0, at) + text.slice(open + 1, close) + text.slice(close + 1)
    at = text.indexOf(':global(', at)
  }
  return text
}

function closingParen(text, open) {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    const c = text[i]
    if (c === '"' || c === "'") i = skipString(text, i)
    else if (c === '(') depth++
    else if (c === ')' && --depth === 0) return i
  }
  return text.length
}

const LEGACY_PSEUDO_ELEMENTS = /^:(before|after|first-line|first-letter)(?![\w-])/i

// Where a pseudo-element starts in a compound (outside brackets), else
// its length.
function pseudoElementAt(text) {
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '"' || c === "'") i = skipString(text, i)
    else if (c === '\\') i++
    else if (c === '(' || c === '[') depth++
    else if (c === ')' || c === ']') depth--
    else if (depth === 0 && c === ':' && (text[i + 1] === ':' || LEGACY_PSEUDO_ELEMENTS.test(text.slice(i)))) return i
  }
  return text.length
}
