// Route IDs written as literals in an app's source, checked against its
// pages (a hosted frontend's, or a native app's .tyx pages): `tylix check` reports an unknown route ID, a page's params left
// out, and search values its rules don't allow. TypeScript apps get the
// same from router.generated.ts; this also covers JavaScript, .vue and
// .svelte files, and runs without a type check.
//
// What is found (anything not a literal is taken as fine):
//   navigate('posts.index')          router.navigate / replace / href / prefetch,
//   href('posts.$id', { id })        useHref, injectNavigate()'s function, ...
//   navigate({ to: 'posts.$id', params: {...}, search: {...} })
//   <Link to="posts.$id" params={{ id }} search={{ page: 2 }}>   (React, Svelte)
//   <Link to="posts.$id" :params="{ id }">                        (Vue)
//   navigateTo('posts.index'), {{ href('posts.$id', { id }) }}   (.tyx pages)
// A string starting with "/", "?", "#" or "." or holding "://" is a path,
// not a route ID. Code that doesn't run is not looked at: in a string, a
// comment, or the text of a page (see liveCode).
import { mustacheEnd, regionsOf, stringEnd } from '@tylix/compiler/src/diagnostics/regions.js'
import { parseSearch } from '@tylix/router'

const DYNAMIC = Symbol('dynamic')

const CALL = /(?:\b(?:router|this\.router)\??\.(navigate|replace|href|prefetch)|(?<![\w$.])(navigateTo|navigate|useHref|href))\(\s*/g
const TAG = /<(Link|NavLink|Navigate)\b/g

const isPath = (text) => /^[/?#.]/.test(text) || text.includes('://') || text === ''

function lineCol(source, offset) {
  const before = source.slice(0, offset)
  const line = before.split('\n').length
  return { line, column: offset - before.lastIndexOf('\n') }
}

// A small reader for JavaScript values at `at`: literals come back as
// values, objects as { key: value }, anything else (a variable, a call,
// a template string) as DYNAMIC. Returns { value, end }.
function readValue(source, at) {
  let i = skip(source, at)
  const ch = source[i]
  if (ch === '"' || ch === "'") {
    const str = readString(source, i)
    if (str) return str
  }
  if (ch === '{') return readObject(source, i)
  if (ch === '[') {
    const items = []
    let dynamic = false
    i++
    for (;;) {
      i = skip(source, i)
      if (source[i] === ']') return { value: dynamic ? DYNAMIC : items, end: i + 1 }
      if (i >= source.length) return { value: DYNAMIC, end: i }
      const item = readValue(source, i)
      if (item.value === DYNAMIC) dynamic = true
      items.push(item.value)
      i = skip(source, item.end)
      if (source[i] === ',') i++
      else if (source[i] !== ']') return { value: DYNAMIC, end: skipExpression(source, i) }
    }
  }
  const word = /^(?:true|false|null|-?\d+(?:\.\d+)?)(?![\w$.])/.exec(source.slice(i, i + 32))
  if (word) {
    const end = skip(source, i + word[0].length)
    // `1 + x`, `true && y`: not a plain literal.
    if (/[,)}\]]/.test(source[end] ?? ')')) {
      const text = word[0]
      return { value: text === 'true' ? true : text === 'false' ? false : text === 'null' ? null : Number(text), end: i + text.length }
    }
  }
  return { value: DYNAMIC, end: skipExpression(source, i) }
}

function readString(source, i) {
  const quote = source[i]
  let out = ''
  let j = i + 1
  while (j < source.length && source[j] !== quote) {
    if (source[j] === '\n') return null
    if (source[j] === '\\') {
      out += source[j + 1]
      j += 2
    } else out += source[j++]
  }
  if (source[j] !== quote) return null
  return { value: out, end: j + 1 }
}

function readObject(source, at) {
  const out = {}
  let dynamic = false
  let i = at + 1
  for (;;) {
    i = skip(source, i)
    if (source[i] === '}') return { value: dynamic ? withDynamic(out) : out, end: i + 1 }
    if (i >= source.length) return { value: DYNAMIC, end: i }
    if (source.startsWith('...', i)) {
      dynamic = true
      i = skipExpression(source, i + 3)
    } else {
      let key = null
      if (source[i] === '"' || source[i] === "'") {
        const str = readString(source, i)
        if (str) {
          key = str.value
          i = str.end
        }
      } else {
        const m = /^[A-Za-z_$][\w$]*/.exec(source.slice(i, i + 200))
        if (m) {
          key = m[0]
          i += key.length
        }
      }
      if (key === null) return { value: DYNAMIC, end: skipExpression(source, at) }
      i = skip(source, i)
      if (source[i] === ':') {
        const item = readValue(source, i + 1)
        out[key] = item.value
        i = item.end
      } else if (source[i] === '(') {
        // a method: not data
        dynamic = true
        i = skipExpression(source, i)
      } else out[key] = DYNAMIC // shorthand { id }
    }
    i = skip(source, i)
    if (source[i] === ',') i++
    else if (source[i] !== '}') return { value: DYNAMIC, end: skipExpression(source, i) }
  }
}

// An object with a spread: its known keys stay, but more may come.
function withDynamic(obj) {
  Object.defineProperty(obj, DYNAMIC, { value: true })
  return obj
}

function skip(source, i) {
  for (;;) {
    while (i < source.length && /\s/.test(source[i])) i++
    if (source.startsWith('//', i)) {
      while (i < source.length && source[i] !== '\n') i++
    } else if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2)
      i = end === -1 ? source.length : end + 2
    } else return i
  }
}

// To the end of an expression: the next "," or closing bracket at depth 0.
function skipExpression(source, i) {
  let depth = 0
  while (i < source.length) {
    const ch = source[i]
    if (ch === '"' || ch === "'" || ch === '`') {
      const close = source.indexOf(ch, i + 1)
      i = close === -1 ? source.length : close + 1
      continue
    }
    if ('([{'.includes(ch)) depth++
    else if (')]}'.includes(ch)) {
      if (depth === 0) return i
      depth--
    } else if (ch === ',' && depth === 0) return i
    i++
  }
  return i
}

// Bare names (href, navigateTo, navigate) the file defines itself: a
// .tyx action, state field or prop (`href(provider) {`, `href: ''`), or a
// JavaScript function declaration. Calls to those are the file's own,
// not route IDs. When unsure, a name counts as the file's own (nothing is
// reported rather than a wrong error). A variable is not: `const navigate
// = useNavigate()` is the router's.
function ownNames(source) {
  const own = new Set()
  for (const name of ['href', 'navigateTo', 'navigate']) {
    const tyx = new RegExp(`^[ \\t]*(?:async[ \\t]+)?${name}[ \\t]*(?:\\([^)\\n]*\\)[^\\n]*\\{[ \\t]*$|:)`, 'm')
    const js = new RegExp(`\\bfunction\\s*\\*?\\s*${name}\\s*\\(`)
    if (tyx.test(source) || js.test(source)) own.add(name)
  }
  return own
}

const REGEX = /\/(?:[^/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/y
// The words a value follows, so a "/" there starts a regular expression.
const BEFORE_VALUE = new Set(['return', 'default', 'yield', 'typeof', 'case', 'await', 'and', 'or', 'not', 'is', 'in', 'of'])
// Whether a value comes next, not an operator, after this character (the
// ">" is an arrow's) or word.
const startsValue = (prev, word) => prev === '' || '(,=:[!&|?{;>'.includes(prev) || BEFORE_VALUE.has(word)

// Marks the JavaScript between `from` and `end` in `live`, without its
// strings, comments and regular expressions. ${...} in a template literal
// is code. `jsx`: elements are read as such. `brace`: stops at the "}"
// that closes what `from` is in. Returns where it stopped.
function markCode(source, from, end, live, { jsx = false, brace = false } = {}) {
  let i = from
  let depth = 0
  let prev = '' // the last character that isn't a space
  let word = '' // the word that ends there, if one does
  while (i < end) {
    const c = source[i]
    if (/\s/.test(c)) {
      i++
      continue
    }
    if (c === '/' && source[i + 1] === '/') {
      while (i < end && source[i] !== '\n') i++
      continue
    }
    if (c === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2)
      i = close === -1 ? end : close + 2
      continue
    }
    if (c === '/' && (startsValue(prev, word) || '+*%~^'.includes(prev))) {
      REGEX.lastIndex = i
      const m = REGEX.exec(source)
      if (m) {
        i += m[0].length
        prev = '/'
        word = ''
        continue
      }
    }
    if (c === '"' || c === "'" || c === '`') {
      const close = c === '`' ? markTemplateLiteral(source, i, end, live, jsx) : stringEnd(source, i, end)
      if (close !== -1) {
        i = close
        prev = c
        word = ''
        continue
      }
    }
    if (jsx && c === '<' && startsValue(prev, word)) {
      const close = markJsx(source, i, end, live)
      if (close !== -1) {
        i = close
        prev = ')'
        word = ''
        continue
      }
    }
    if (/[\w$]/.test(c)) {
      const start = i
      while (i < end && /[\w$]/.test(source[i])) live[i++] = 1
      word = source.slice(start, i)
      prev = 'a'
      continue
    }
    if (c === '{') depth++
    else if (c === '}' && --depth < 0 && brace) return i
    live[i++] = 1
    prev = c
    word = ''
  }
  return i
}

// The same for the template literal at `i`; returns its end, or -1 when it
// isn't closed.
function markTemplateLiteral(source, i, end, live, jsx) {
  for (i++; i < end; i++) {
    if (source[i] === '\\') i++
    else if (source[i] === '`') return i + 1
    else if (source[i] === '$' && source[i + 1] === '{') i = markCode(source, i + 2, end, live, { jsx, brace: true })
  }
  return -1
}

const JSX_NAME = /[A-Za-z_$][\w$.:-]*/y

// Marks the JSX element at `i`: its tag and what is in {...}, not its text
// and quoted attributes. Returns its end, or -1 when it isn't an element (a
// type parameter: <T,>(x: T) => x).
function markJsx(source, i, end, live) {
  JSX_NAME.lastIndex = i + 1
  const name = JSX_NAME.exec(source)?.[0] ?? ''
  if (!name && !/^<\s*>/.test(source.slice(i, i + 20))) return -1
  const start = i
  i += 1 + name.length
  if (/^\s*(?:,|extends\s)/.test(source.slice(i, i + 20))) return -1
  // <Select<Option> ...>
  if (source[i] === '<') i = source.indexOf('>', i) + 1 || end
  for (;;) {
    if (i >= end) return -1
    const c = source[i]
    if (c === '{') i = markCode(source, i + 1, end, live, { jsx: true, brace: true }) + 1
    else if (c === '"' || c === "'") i = source.indexOf(c, i + 1) + 1 || end
    else if (source.startsWith('/*', i)) i = source.indexOf('*/', i + 2) + 2
    else if (source.startsWith('//', i)) i = source.indexOf('\n', i) + 1 || end
    else if (source.startsWith('/>', i)) {
      live[start] = 1
      return i + 2
    } else if (c === '>') break
    else i++
  }
  i++
  while (i < end) {
    if (source[i] === '{') i = markCode(source, i + 1, end, live, { jsx: true, brace: true }) + 1
    else if (source.startsWith('</', i)) {
      const close = /^<\/\s*([\w$.:-]*)\s*>/.exec(source.slice(i, i + name.length + 40))
      if (close?.[1] !== name) return -1
      live[start] = 1
      return i + close[0].length
    } else if (source[i] === '<') {
      i = markJsx(source, i, end, live)
      if (i === -1) return -1
    } else i++
  }
  return -1
}

// How the markup of each kind of file holds code: what opens an
// expression in it, and the attributes whose quoted value is code.
const MARKUP = {
  tyx: { open: '{{', code: /^on\w+$/i },
  vue: { open: '{{', code: /^(?:[:@#]|v-|on\w+$)/i },
  svelte: { open: '{', code: /^on\w+$/i },
}

// Marks the tags and the code of markup. Its text, plain attributes and
// comments are what the page shows, not what it runs; so are <pre> in .tyx
// and v-pre in Vue.
function markMarkup(source, from, end, live, kind) {
  const { open, code } = MARKUP[kind]
  // The expression at `i`; returns its end.
  const expression = (i) => {
    if (kind === 'svelte') {
      // {#if ...}, {:else if ...}, {@html ...}, {/if}
      const lead = /^\{\s*(?:[#:@/]\w+)?/.exec(source.slice(i, i + 40))[0].length
      return markCode(source, i + lead, end, live, { brace: true }) + 1
    }
    const close = mustacheEnd(source, i, end)
    if (close === -1) {
      const line = source.indexOf('\n', i)
      return line === -1 ? end : Math.min(line, end)
    }
    markCode(source, i + 2, close - 2, live)
    return close
  }
  let i = from
  while (i < end) {
    if (source.startsWith('<!--', i)) i = after(source, '-->', i, end)
    else if (source.startsWith(open, i)) i = expression(i)
    else if (source[i] !== '<' || !/[A-Za-z]/.test(source[i + 1] ?? '')) i++
    else {
      const name = /^<([\w:.-]+)/.exec(source.slice(i, i + 80))[1]
      const tag = i
      if (kind === 'tyx' && name === 'pre') {
        i = after(source, '</pre>', i, end)
        continue
      }
      live[i] = 1
      i += 1 + name.length
      while (i < end && source[i] !== '>') {
        const quote = source[i]
        if (source.startsWith(open, i)) i = expression(i)
        else if (quote !== '"' && quote !== "'") i++
        else {
          const attribute = /([^\s"'<>/=]+)\s*=\s*$/.exec(source.slice(Math.max(tag, i - 80), i))?.[1] ?? ''
          const start = ++i
          let plain = true
          while (i < end && source[i] !== quote) {
            if (kind !== 'vue' && source.startsWith(open, i)) {
              i = expression(i)
              plain = false
            } else i++
          }
          if (plain && code.test(attribute)) markCode(source, start, i, live)
          i++
        }
      }
      const opening = source.slice(tag, i)
      i++
      if (kind === 'tyx' || opening.endsWith('/')) continue
      if (name === 'script' || name === 'style') {
        const close = source.indexOf(`</${name}`, i)
        const stop = close === -1 ? end : close
        if (name === 'script') markCode(source, i, stop, live, { jsx: /\blang=["'][jt]sx["']/.test(opening) })
        i = stop
      } else if (kind === 'vue' && /\sv-pre(?=[\s=]|$)/.test(opening)) i = elementEnd(source, name, i, end)
    }
  }
}

const after = (source, text, from, end) => {
  const at = source.indexOf(text, from)
  return at === -1 ? end : at + text.length
}

// The end of the element `name` whose content starts at `from`.
function elementEnd(source, name, from, end) {
  const tags = new RegExp(`<(/?)${name}(?![\\w-])[^>]*>`, 'g')
  tags.lastIndex = from
  let depth = 1
  for (let m = tags.exec(source); m; m = tags.exec(source)) {
    if (m[1]) depth--
    else if (!m[0].endsWith('/>')) depth++
    if (depth === 0) return m.index
  }
  return end
}

// Where `source` has code or tags: live[offset] is 1.
function liveCode(source, file) {
  const live = new Uint8Array(source.length)
  const kind = /\.(tyx|vue|svelte)$/.exec(file)?.[1]
  if (kind === 'tyx') {
    for (const r of regionsOf(source)) {
      if (r.kind === 'script') markCode(source, r.start, r.end, live)
      else if (r.kind !== 'style') markMarkup(source, r.start, r.end, live, kind)
    }
  } else if (kind === 'vue' && /^<template\b[^>]*\slang=["'](?!html["'])/m.test(source)) {
    live.fill(1) // Pug and the like: not markup we can read
  } else if (kind) markMarkup(source, 0, source.length, live, kind)
  // <T>x is a type assertion in .ts, an element anywhere else.
  else markCode(source, 0, source.length, live, { jsx: !/\.[mc]?ts$/.test(file) })
  return live
}

// Every literal route ID reference in one file (its name says how to read
// it: .tyx, .vue, .svelte, else JavaScript with JSX):
//   [{ id, offset, line, column, params, search }]
// params / search: null (none given), DYNAMIC, or { key: value | DYNAMIC }.
export function findRouteRefs(source, file = '') {
  const refs = []
  const live = liveCode(source, file)
  const own = ownNames(source)
  const add = (id, offset, params, search) => {
    if (typeof id !== 'string' || isPath(id)) return
    refs.push({ id, offset, ...lineCol(source, offset), params, search })
  }
  for (const m of source.matchAll(CALL)) {
    if (!live[m.index]) continue
    const method = m[1] ?? m[2]
    if (m[2] && own.has(m[2])) continue
    const at = m.index + m[0].length
    const first = readValue(source, at)
    if (first.value && typeof first.value === 'object' && first.value !== DYNAMIC) {
      // navigate({ to, params, search })
      const obj = first.value
      if (typeof obj.to === 'string') add(obj.to, at, obj.params ?? (obj[DYNAMIC] ? DYNAMIC : null), obj.search ?? (obj[DYNAMIC] ? DYNAMIC : null))
      continue
    }
    if (typeof first.value !== 'string') continue
    let i = skip(source, first.end)
    let params = null
    let search = null
    // href / prefetch / useHref take (id, params, search); navigate and
    // replace take (target, options).
    const takesParams = method === 'href' || method === 'prefetch' || method === 'useHref'
    if (takesParams && source[i] === ',') {
      const second = readValue(source, i + 1)
      params = second.value
      i = skip(source, second.end)
      if (source[i] === ',') search = readValue(source, i + 1).value
    }
    add(first.value, at, params, search)
  }
  for (const m of source.matchAll(TAG)) {
    if (!live[m.index]) continue
    const start = m.index
    const end = tagEnd(source, start + m[0].length)
    const tag = source.slice(start, end)
    const to = /\sto=(["'])([^"'\n]*)\1/.exec(tag)
    if (!to) continue
    add(to[2], start + to.index + 1, attrValue(tag, 'params'), attrValue(tag, 'search'))
  }
  return refs
}

// The end of a tag that started at `i`: its ">", outside {...} and quotes.
function tagEnd(source, i) {
  let depth = 0
  while (i < source.length) {
    const ch = source[i]
    if (ch === '"' || ch === "'") {
      const close = source.indexOf(ch, i + 1)
      i = close === -1 ? source.length : close + 1
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}') depth--
    else if (ch === '>' && depth === 0) return i + 1
    i++
  }
  return i
}

// params={{ ... }} (React, Svelte) or :params="{ ... }" (Vue): the value,
// DYNAMIC, or null when the attribute isn't there.
function attrValue(tag, name) {
  const m = new RegExp(`\\s:?${name}=`).exec(tag)
  if (!m) return null
  let i = m.index + m[0].length
  if (tag[i] === '{') {
    // {{ ... }} or {expr}
    const inner = readValue(tag, i + 1)
    return inner.value
  }
  if (tag[i] === '"' || tag[i] === "'") {
    const close = tag.indexOf(tag[i], i + 1)
    return readValue(tag.slice(i + 1, close === -1 ? tag.length : close), 0).value
  }
  return DYNAMIC
}

// One file's references against the pages ([{ id, path, search }],
// search normalized) -> [{ line, column, message }].
export function checkRouteRefs(refs, pages) {
  const byId = new Map()
  for (const page of pages ?? []) if (!page.alias) byId.set(page.id, page)
  const problems = []
  for (const ref of refs) {
    const page = byId.get(ref.id)
    const at = { line: ref.line, column: ref.column }
    if (!page) {
      problems.push({ ...at, message: `No page has the route ID "${ref.id}"${suggest(ref.id, byId)}` })
      continue
    }
    const needed = page.path
      .split('/')
      .filter((s) => s.startsWith(':'))
      .map((s) => s.slice(1))
    if (needed.length && ref.params !== DYNAMIC) {
      const given = ref.params && typeof ref.params === 'object' ? ref.params : {}
      const missing = given[DYNAMIC] ? [] : needed.filter((n) => !(n in given))
      if (missing.length) problems.push({ ...at, message: `"${ref.id}" (${page.path}) needs params: ${missing.join(', ')}` })
    }
    if (page.search && ref.search && typeof ref.search === 'object' && ref.search !== DYNAMIC) {
      // The literal values, through the page's rules, as the router would.
      const query = {}
      for (const [key, value] of Object.entries(ref.search)) {
        if (!(key in page.search) || value === DYNAMIC || value === null) continue
        if (Array.isArray(value)) {
          if (!value.includes(DYNAMIC)) query[key] = value.map(String)
        } else query[key] = String(value)
      }
      const { errors } = parseSearch(query, page.search)
      for (const [key, message] of Object.entries(errors)) problems.push({ ...at, message: `"${ref.id}" search.${key}: ${message}` })
    }
  }
  return problems
}

// " (did you mean ...?)" for a close route ID.
function suggest(id, byId) {
  let best = null
  let bestScore = Infinity
  for (const other of byId.keys()) {
    const score = distance(id, other)
    if (score < bestScore) {
      best = other
      bestScore = score
    }
  }
  return best && bestScore <= Math.max(2, Math.floor(id.length / 4)) ? ` (did you mean "${best}"?)` : ''
}

function distance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j]
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = tmp
    }
  }
  return row[b.length]
}
