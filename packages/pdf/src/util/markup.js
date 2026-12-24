// A small, forgiving XML / HTML parser -> { tag, attrs, children } with
// strings for text. HTML mode knows void elements and closes <p>, <li>,
// <td>, <tr>… implicitly.

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr'])
const AUTO_CLOSE = {
  __proto__: null,
  p: new Set(['p', 'div', 'ul', 'ol', 'table', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'hr', 'section', 'header', 'footer']),
  li: new Set(['li']),
  td: new Set(['td', 'th', 'tr']),
  th: new Set(['td', 'th', 'tr']),
  tr: new Set(['tr', 'tbody', 'tfoot']),
  thead: new Set(['tbody', 'tfoot']),
  tbody: new Set(['tbody', 'tfoot']),
  option: new Set(['option']),
  dt: new Set(['dt', 'dd']),
  dd: new Set(['dt', 'dd']),
}

const ENTITIES = { __proto__: null, amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–', laquo: '«', raquo: '»', bull: '•', middot: '·', euro: '€', pound: '£', yen: '¥', cent: '¢', deg: '°', times: '×', divide: '÷', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', shy: '­', zwsp: '​' }

export function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      // What isn't a character shows as one that couldn't be read, as in a browser.
      return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '\ufffd'
    }
    return ENTITIES[e.toLowerCase()] ?? m
  })
}

// Tag -> the open elements that it ends.
const ENDS = { __proto__: null }
for (const [open, tags] of Object.entries(AUTO_CLOSE)) for (const tag of tags) (ENDS[tag] ??= []).push(open)
const KEEPS_OPEN = new Set(['ul', 'ol', 'table', 'div', 'td', 'th', 'blockquote'])

// Elements in deeper ones than this are put next to them instead, as browsers
// do. Everything that walks the result can rely on it.
const MAX_LEVELS = 512

// Their text runs up to their own closing tag.
const RAW_TEXT = { __proto__: null, script: /<\/script/gi, style: /<\/style/gi, textarea: /<\/textarea/gi }

export function parseMarkup(src, { html = false } = {}) {
  const root = { tag: '#root', attrs: {}, children: [] }
  const stack = [root]
  const top = () => stack[stack.length - 1]
  // How many of each tag are open, to look for one only when it's there.
  const open = new Map()
  const closeTo = (length) => {
    while (stack.length > length) {
      const { tag } = stack.pop()
      open.set(tag, open.get(tag) - 1)
    }
  }
  let i = 0
  const n = src.length
  while (i < n) {
    const lt = src.indexOf('<', i)
    if (lt === -1) {
      pushText(src.slice(i))
      break
    }
    if (lt > i) pushText(src.slice(i, lt))
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4)
      i = end === -1 ? n : end + 3
      continue
    }
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt)
      top().children.push(src.slice(lt + 9, end === -1 ? n : end))
      i = end === -1 ? n : end + 3
      continue
    }
    if (src[lt + 1] === '!' || src[lt + 1] === '?') {
      const end = src.indexOf('>', lt)
      i = end === -1 ? n : end + 1
      continue
    }
    if (src[lt + 1] === '/') {
      const end = src.indexOf('>', lt)
      let tag = src.slice(lt + 2, end === -1 ? n : end).trim()
      if (html) tag = tag.toLowerCase()
      // Close up to the matching element (ignore stray closers).
      if (open.get(tag)) {
        let k = stack.length - 1
        while (stack[k].tag !== tag) k--
        closeTo(k)
      }
      i = end === -1 ? n : end + 1
      continue
    }
    // Opening tag.
    const m = /^<([a-zA-Z][\w:.-]*)/.exec(src.slice(lt, lt + 64))
    if (!m) {
      const { children } = top()
      if (typeof children.at(-1) === 'string') children.push(children.pop() + '<')
      else children.push('<')
      i = lt + 1
      continue
    }
    let tag = html ? m[1].toLowerCase() : m[1]
    let p = lt + m[0].length
    const attrs = {}
    const attrRe = /\s*([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/y
    for (;;) {
      attrRe.lastIndex = p
      const a = attrRe.exec(src)
      if (!a || !a[0].trim()) break
      const name = html ? a[1].toLowerCase() : a[1]
      attrs[name] = decodeEntities(a[2] ?? a[3] ?? a[4] ?? '')
      p = attrRe.lastIndex
    }
    while (p < n && /\s/.test(src[p])) p++
    let selfClose = false
    if (src[p] === '/') {
      selfClose = true
      p++
    }
    if (src[p] === '>') p++
    if (html && ENDS[tag]?.some((name) => open.get(name))) {
      // Implicit closes (a new <li> ends the previous one, etc.).
      for (let k = stack.length - 1; k > 0; k--) {
        if (AUTO_CLOSE[stack[k].tag]?.has(tag)) {
          closeTo(k)
          break
        }
        if (KEEPS_OPEN.has(stack[k].tag)) break
      }
    }
    const el = { tag, attrs, children: [] }
    top().children.push(el)
    i = p
    if (selfClose || (html && VOID.has(tag))) continue
    if (html && RAW_TEXT[tag]) {
      RAW_TEXT[tag].lastIndex = i
      const end = RAW_TEXT[tag].exec(src)?.index ?? n
      el.children.push(src.slice(i, end))
      const close = src.indexOf('>', end)
      i = close === -1 ? n : close + 1
      continue
    }
    if (stack.length < MAX_LEVELS) {
      stack.push(el)
      open.set(tag, (open.get(tag) ?? 0) + 1)
    }
  }
  return root

  function pushText(text) {
    if (text) top().children.push(decodeEntities(text))
  }
}

export function textContent(node) {
  if (typeof node === 'string') return node
  return node.children.map(textContent).join('')
}

// Inline style attribute -> { prop: value }.
export function parseStyle(text) {
  const out = {}
  if (!text) return out
  for (const decl of text.split(';')) {
    const c = decl.indexOf(':')
    if (c < 0) continue
    const value = decl.slice(c + 1).trim()
    out[decl.slice(0, c).trim().toLowerCase()] = value.endsWith('!important') ? value.slice(0, -10).trimEnd() : value
  }
  return out
}

// Minimal CSS: rules with type / .class / #id compound selectors and
// descendant combinators. Pseudo-classes and other combinators make a
// rule not apply (it's for interactive states that don't exist on paper).
export function parseCss(text) {
  const rules = []
  let order = 0
  for (const [selectors, body] of ruleTexts(withoutComments(text))) {
    const decls = parseStyle(body)
    const size = Object.keys(decls).length
    for (const sel of selectors.split(',')) {
      const s = sel.trim()
      if (!s || /[:>+~[\]*]/.test(s) || s.startsWith('@')) continue
      const parts = s.split(/\s+/).map(parseCompound)
      const spec = parts.reduce((acc, p) => acc + (p.id ? 100 : 0) + p.classes.length * 10 + (p.tag ? 1 : 0), 0)
      rules.push({ parts, decls, size, spec, order: order++ })
    }
  }
  return rules.sort((a, b) => a.spec - b.spec || a.order - b.order)
}

function withoutComments(text) {
  let out = ''
  let from = 0
  for (;;) {
    const start = text.indexOf('/*', from)
    const end = start < 0 ? -1 : text.indexOf('*/', start + 2)
    if (end < 0) return out + text.slice(from)
    out += text.slice(from, start)
    from = end + 2
  }
}

// "a { b }" -> [['a ', ' b ']], for braces that aren't in others.
function ruleTexts(css) {
  const out = []
  let from = 0
  let open = -1
  for (const { 0: brace, index } of css.matchAll(/[{}]/g)) {
    if (brace === '{') {
      if (open >= 0) from = open + 1
      open = index
    } else {
      if (open > from) out.push([css.slice(from, open), css.slice(open + 1, index)])
      from = index + 1
      open = -1
    }
  }
  return out
}

function parseCompound(text) {
  const tag = /^[a-zA-Z][\w-]*/.exec(text)?.[0]?.toLowerCase()
  const id = /#([\w-]+)/.exec(text)?.[1]
  const classes = [...text.matchAll(/\.([\w-]+)/g)].map((x) => x[1])
  return { tag, id, classes }
}

const classLists = new WeakMap()

function classesOf(el) {
  let list = classLists.get(el)
  if (!list) classLists.set(el, (list = new Set((el.attrs.class || '').split(/\s+/))))
  return list
}

function matchCompound(el, c) {
  if (c.tag && el.tag.toLowerCase() !== c.tag) return false
  if (c.id && el.attrs.id !== c.id) return false
  if (c.classes.length) {
    const list = classesOf(el)
    if (!c.classes.every((k) => list.has(k))) return false
  }
  return true
}

// Declarations that apply to el (ancestors: nearest last). spend(n) is told
// how much work it was: every rule can be tried on every element.
export function matchCss(rules, el, ancestors, spend = () => {}) {
  const out = {}
  let work = rules.length
  for (const { parts, decls, size } of rules) {
    let k = parts.length - 1
    work += parts[k].classes.length
    if (!matchCompound(el, parts[k])) continue
    k--
    for (let a = ancestors.length - 1; a >= 0 && k >= 0; a--) {
      work += 1 + parts[k].classes.length
      if (matchCompound(ancestors[a], parts[k])) k--
    }
    if (k >= 0) continue
    work += size
    Object.assign(out, decls)
  }
  spend(work)
  return out
}
