// A small DOM for rendering .tyx pages on the server.
//
// The compiled render code only creates nodes, appends them, sets
// attributes, properties (value, checked), classes and styles, and adds
// listeners. This implements that much, plus what a page's code commonly
// reads (querySelector with simple selectors, textContent, innerHTML).
//
// Every node a document creates gets the next number (`__i`), in creation
// order. The browser runs the same render code against the server's HTML
// and claims the nodes back by those numbers (runtime/hydrate.js), so the
// numbers go out with the HTML (serializeChildren's `order`).

export const SVG_NS = 'http://www.w3.org/2000/svg'
export const HTML_NS = 'http://www.w3.org/1999/xhtml'
const MATHML_NS = 'http://www.w3.org/1998/Math/MathML'

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])
// Their text is written as it is: the parser decodes no entities there.
// <noscript> isn't one of them: a visitor without JavaScript gets it parsed
// as HTML.
const RAW_TEXT = new Set(['script', 'style', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext'])
// Elements the parser reads up to the first "</name", whatever is around it.
const UNTIL_END_TAG = new Set([...RAW_TEXT, 'noscript', 'textarea', 'title'])
// A newline right after these start tags is dropped by the HTML parser.
const LEADING_NEWLINE = new Set(['pre', 'textarea', 'listing'])

// Markers the serializer writes and the browser removes before it claims
// nodes (runtime/hydrate.js): an empty text node, the boundary between two
// text nodes (the parser would merge them), and the two ends of markup
// that came from innerHTML ({{@html}}), which the browser renders itself.
export const MARK_EMPTY = '$e'
export const MARK_SPLIT = '$s'
export const MARK_RAW = '$r'
export const MARK_RAW_END = '$/r'
// The two ends of a lazy component's nodes, numbered on their own.
export const MARK_ISLAND = '$i'
export const MARK_ISLAND_END = '$/i'
// In `order`: a node the DOM made itself (textContent, append("text")).
// The render makes it again its own way, so the browser claims nothing
// for it; it only checks the server's copy is gone afterwards.
export const FREE = -2147483648
const numberOf = (n) => (n.__i === -1 ? FREE : n.__i)

// Nodes the DOM makes for itself (a <template>'s content, the text node
// textContent writes) have no number: the browser makes those without
// calling document.create*, so it can't count them either.
let uncounted = 0
function quietly(make) {
  uncounted++
  try {
    return make()
  } finally {
    uncounted--
  }
}

export class Node {
  constructor(document, type) {
    this.ownerDocument = document
    this.nodeType = type
    this.parentNode = null
    this.firstChild = null
    this.lastChild = null
    this.previousSibling = null
    this.nextSibling = null
    this.__i = document && !uncounted ? document.__count++ : -1
  }

  get childNodes() {
    const list = []
    for (let n = this.firstChild; n; n = n.nextSibling) list.push(n)
    return list
  }

  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1)
  }

  get firstElementChild() {
    for (let n = this.firstChild; n; n = n.nextSibling) if (n.nodeType === 1) return n
    return null
  }

  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null
  }

  get isConnected() {
    let n = this
    while (n.parentNode) n = n.parentNode
    return n.nodeType === 9
  }

  hasChildNodes() {
    return this.firstChild !== null
  }

  // Each copy gets the next number, parent before children: document
  // order, as the browser counts a clone (__tylixClone).
  cloneNode(deep = false, document = this.ownerDocument) {
    let copy
    if (this.nodeType === 1) {
      copy = new Element(document, this.localName, this.namespaceURI)
      // Shared until one of them changes (ownAttrs).
      copy.attrs = this.attrs
      this._ownsAttrs = false
    } else if (this.nodeType === 3) copy = new Text(document, this.data)
    else if (this.nodeType === 8) copy = new Comment(document, this.data)
    else if (this.nodeType === 11) copy = new DocumentFragment(document)
    else throw new Error('cloneNode: cannot copy this node on the server')
    if (deep) for (let n = this.firstChild; n; n = n.nextSibling) copy.appendChild(n.cloneNode(true, document))
    return copy
  }

  contains(other) {
    for (let n = other; n; n = n.parentNode) if (n === this) return true
    return false
  }

  appendChild(child) {
    return this.insertBefore(child, null)
  }

  insertBefore(child, ref) {
    if (child === ref) return child
    if (ref && ref.parentNode !== this) throw new Error('insertBefore: the reference node is not a child of this node')
    if (child.nodeType === 11) {
      // A fragment moves its children and is left empty.
      for (let n = child.firstChild; n; ) {
        const next = n.nextSibling
        this.insertBefore(n, ref)
        n = next
      }
      return child
    }
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    if (ref) {
      child.nextSibling = ref
      child.previousSibling = ref.previousSibling
      if (ref.previousSibling) ref.previousSibling.nextSibling = child
      else this.firstChild = child
      ref.previousSibling = child
    } else {
      child.previousSibling = this.lastChild
      child.nextSibling = null
      if (this.lastChild) this.lastChild.nextSibling = child
      else this.firstChild = child
      this.lastChild = child
    }
    return child
  }

  removeChild(child) {
    if (child.parentNode !== this) throw new Error('removeChild: not a child of this node')
    if (child.previousSibling) child.previousSibling.nextSibling = child.nextSibling
    else this.firstChild = child.nextSibling
    if (child.nextSibling) child.nextSibling.previousSibling = child.previousSibling
    else this.lastChild = child.previousSibling
    child.parentNode = null
    child.previousSibling = null
    child.nextSibling = null
    return child
  }

  replaceChild(child, old) {
    this.insertBefore(child, old)
    this.removeChild(old)
    return old
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this)
  }

  replaceChildren(...nodes) {
    while (this.firstChild) this.removeChild(this.firstChild)
    this.append(...nodes)
  }

  append(...nodes) {
    for (const n of nodes) this.appendChild(this.nodeFor(n))
  }

  prepend(...nodes) {
    const first = this.firstChild
    for (const n of nodes) this.insertBefore(this.nodeFor(n), first)
  }

  before(...nodes) {
    if (!this.parentNode) return
    for (const n of nodes) this.parentNode.insertBefore(this.nodeFor(n), this)
  }

  after(...nodes) {
    if (!this.parentNode) return
    const next = this.nextSibling
    for (const n of nodes) this.parentNode.insertBefore(this.nodeFor(n), next)
  }

  nodeFor(value) {
    return typeof value === 'string' ? quietly(() => new Text(this.ownerDocument ?? this, value)) : value
  }

  get textContent() {
    if (this.nodeType === 3 || this.nodeType === 8) return this.data
    let text = ''
    for (let n = this.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 1 || n.nodeType === 11) text += n.textContent
      else if (n.nodeType === 3) text += n.data
    }
    return text
  }

  set textContent(value) {
    if (this.nodeType === 3 || this.nodeType === 8) {
      this.data = value == null ? '' : String(value)
      return
    }
    while (this.firstChild) this.removeChild(this.firstChild)
    const text = value == null ? '' : String(value)
    if (text) this.appendChild(this.nodeFor(text))
  }

  // Events never fire on the server.
  addEventListener() {}
  removeEventListener() {}
  dispatchEvent() {
    return true
  }

  querySelector(selector) {
    const match = compileSelector(selector)
    let found = null
    walkElements(this, (el) => {
      if (match(el)) {
        found = el
        return true
      }
      return false
    })
    return found
  }

  querySelectorAll(selector) {
    const match = compileSelector(selector)
    const found = []
    walkElements(this, (el) => {
      if (match(el)) found.push(el)
      return false
    })
    return found
  }

  getElementById(id) {
    return this.querySelector(`#${id}`)
  }

  getElementsByTagName(tag) {
    return this.querySelectorAll(tag)
  }

  getElementsByClassName(name) {
    return this.querySelectorAll(String(name).trim().split(/\s+/).map((c) => `.${c}`).join(''))
  }
}

function walkElements(root, visit) {
  for (let n = root.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 1) {
      if (visit(n)) return true
      if (walkElements(n, visit)) return true
    } else if (n.nodeType === 11 && walkElements(n, visit)) return true
  }
  return false
}

// Simple selectors only: tag, #id, .class, [attr], [attr=value], combined
// (div.card[data-x]), and lists separated by commas. Anything else matches
// nothing rather than failing the render.
function compileSelector(selector) {
  const alternatives = String(selector)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((part) => {
      if (/[\s>+~:]/.test(part.replace(/\[[^\]]*\]/g, ''))) return () => false
      const checks = []
      const re = /([#.]?)([\w-]+|\*)|\[\s*([\w:-]+)\s*(?:([~^$*|]?=)\s*("([^"]*)"|'([^']*)'|[^\]\s]+))?\s*\]/g
      let m
      while ((m = re.exec(part))) {
        if (m[3]) {
          const name = m[3]
          const op = m[4]
          const value = m[6] ?? m[7] ?? m[5]
          checks.push((el) => {
            if (!el.hasAttribute(name)) return false
            if (!op) return true
            const actual = el.getAttribute(name)
            if (op === '=') return actual === value
            if (op === '~=') return actual.split(/\s+/).includes(value)
            if (op === '^=') return actual.startsWith(value)
            if (op === '$=') return actual.endsWith(value)
            if (op === '*=') return actual.includes(value)
            if (op === '|=') return actual === value || actual.startsWith(value + '-')
            return false
          })
        } else if (m[1] === '#') {
          const id = m[2]
          checks.push((el) => el.getAttribute('id') === id)
        } else if (m[1] === '.') {
          const cls = m[2]
          checks.push((el) => el.classList.contains(cls))
        } else if (m[2] !== '*') {
          const tag = m[2].toLowerCase()
          checks.push((el) => el.localName.toLowerCase() === tag)
        }
      }
      return (el) => checks.every((check) => check(el))
    })
  return (el) => alternatives.some((match) => match(el))
}

export class CharacterData extends Node {
  constructor(document, type, data) {
    super(document, type)
    this.data = data == null ? '' : String(data)
  }

  get nodeValue() {
    return this.data
  }

  set nodeValue(value) {
    this.data = value == null ? '' : String(value)
  }

  get length() {
    return this.data.length
  }
}

export class Text extends CharacterData {
  constructor(document, data) {
    super(document, 3, data)
  }

  get nodeName() {
    return '#text'
  }
}

export class Comment extends CharacterData {
  constructor(document, data) {
    super(document, 8, data)
  }

  get nodeName() {
    return '#comment'
  }
}

export class DocumentFragment extends Node {
  constructor(document) {
    super(document, 11)
  }

  get nodeName() {
    return '#document-fragment'
  }

  get innerHTML() {
    return serializeChildren(this).html
  }
}

// Markup from innerHTML, kept as text: the server never needs its nodes,
// and the browser parses it again.
class RawHtml {
  constructor(html) {
    this.nodeType = -1
    this.html = html
    this.parentNode = null
    this.previousSibling = null
    this.nextSibling = null
    this.firstChild = null
    this.lastChild = null
    this.__i = -1
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this)
  }

  get textContent() {
    let text = ''
    let i = 0
    for (;;) {
      const open = this.html.indexOf('<', i)
      const close = open < 0 ? -1 : this.html.indexOf('>', open)
      if (close < 0) return text + this.html.slice(i)
      text += this.html.slice(i, open)
      i = close + 1
    }
  }
}

class ClassList {
  constructor(el) {
    this.el = el
  }

  get list() {
    const value = this.el.getAttribute('class')
    return value ? value.split(/\s+/).filter(Boolean) : []
  }

  write(list) {
    this.el.setAttribute('class', list.join(' '))
  }

  get length() {
    return this.list.length
  }

  get value() {
    return this.el.getAttribute('class') ?? ''
  }

  contains(name) {
    return this.list.includes(name)
  }

  add(...names) {
    const list = this.list
    for (const n of names) if (!list.includes(n)) list.push(n)
    this.write(list)
  }

  remove(...names) {
    if (!this.el.hasAttribute('class')) return
    this.write(this.list.filter((c) => !names.includes(c)))
  }

  toggle(name, force) {
    const has = this.contains(name)
    const want = force === undefined ? !has : !!force
    if (want && !has) this.add(name)
    else if (!want && has) this.remove(name)
    return want
  }

  replace(from, to) {
    if (!this.contains(from)) return false
    this.write(this.list.map((c) => (c === from ? to : c)))
    return true
  }

  item(i) {
    return this.list[i] ?? null
  }

  toString() {
    return this.value
  }

  [Symbol.iterator]() {
    return this.list[Symbol.iterator]()
  }
}

// Where the CSS value that starts at `i` ends: at the next ";" outside
// quotes, brackets and comments, or at the end of the text. -1 when
// something in it is left open or closed twice, or can't be told.
function valueEnd(text, i) {
  const open = []
  const lastParen = text.lastIndexOf('(')
  while (i < text.length) {
    const c = text[i]
    if (c === ';' && open.length === 0) return i
    if (c === '\0') return -1
    if (c === '\\') {
      // An escape may spell url( below another way: u\72l(.
      if (lastParen > i || /[\n\r\f]/.test(text[i + 1])) return -1
      i += 2
    } else if (c === '"' || c === "'") {
      i = stringEnd(text, i)
      if (i < 0) return -1
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      if (end < 0) return -1
      i = end + 2
    } else if (c === '(' && isUrl(text, i)) {
      // url(…) without quotes ends at the next ")": quotes and comments
      // mean nothing in it.
      const url = /\(\s*(?:[^\s"'()\\\0-\x1f\x7f]|\\[^\n\r\f\0])*\s*\)/y
      url.lastIndex = i
      if (!url.test(text)) return -1
      i = url.lastIndex
    } else {
      if (c === '(' || c === '[' || c === '{') open.push(c === '(' ? ')' : c === '[' ? ']' : '}')
      else if ((c === ')' || c === ']' || c === '}') && open.pop() !== c) return -1
      i++
    }
  }
  return open.length || i > text.length ? -1 : i
}

function stringEnd(text, i) {
  const quote = text[i++]
  for (; i < text.length; i++) {
    const c = text[i]
    if (c === quote) return i + 1
    if (c === '\n' || c === '\r' || c === '\f') return -1
    if (c === '\\') i++
  }
  return -1
}

// Whether the "(" at `i` opens a url() without quotes.
function isUrl(text, i) {
  if (!/(?:^|[^-\w#@\u0080-\uffff])url$/i.test(text.slice(Math.max(0, i - 4), i))) return false
  const next = /\s*/y
  next.lastIndex = i + 1
  next.test(text)
  return text[next.lastIndex] !== '"' && text[next.lastIndex] !== "'"
}

// What a browser's setProperty takes: one value, not the start of the next
// declaration. "red; position: fixed" sets nothing.
function isValue(text) {
  if (!/[;!"'()[\]{}\\/\0]/.test(text)) return true
  // A "!" only stands in quotes and url(); "red !important" isn't a value.
  return valueEnd(text, 0) === text.length && !/!\s*important\s*$/i.test(text.slice(-64))
}

function parseStyle(text) {
  text = String(text ?? '')
  const map = new Map()
  let broken = false
  for (let i = 0; i < text.length; ) {
    let end = broken ? -1 : valueEnd(text, i)
    // Once something is wrong, the rest is cut at every ";".
    if (end < 0) {
      broken = true
      end = text.indexOf(';', i)
    }
    if (end < 0) end = text.length
    const part = text.slice(i, end)
    i = end + 1
    const at = part.indexOf(':')
    if (at === -1) continue
    const name = part.slice(0, at).trim()
    let value = part.slice(at + 1).trim()
    if (!name) continue
    let priority = ''
    if (/!important$/i.test(value)) {
      priority = 'important'
      value = value.slice(0, -'!important'.length).trimEnd()
    }
    map.set(name.startsWith('--') ? name : name.toLowerCase(), { value, priority })
  }
  return map
}

function styleText(map) {
  return [...map].map(([name, { value, priority }]) => `${name}: ${value}${priority ? ' !important' : ''};`).join(' ')
}

const kebab = (name) => (name.startsWith('--') ? name : name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`))

// el.style: setProperty/removeProperty/getPropertyValue/cssText, and
// camelCase properties (style.marginTop = "4px"), all kept in the style
// attribute.
function createStyle(el) {
  const read = () => parseStyle(el.getAttribute('style'))
  const write = (map) => {
    if (map.size === 0) el.removeAttribute('style')
    else el.setAttribute('style', styleText(map))
  }
  const api = {
    setProperty(name, value, priority = '') {
      const key = kebab(String(name))
      const text = value == null ? '' : String(value)
      // As in a browser, what isn't a property or a value changes nothing.
      if (!/^[-\w\u0080-\uffff]+$/.test(key) || !isValue(text)) return
      const map = read()
      if (text === '') map.delete(key)
      else map.set(key, { value: text, priority: priority ? 'important' : '' })
      write(map)
    },
    removeProperty(name) {
      const map = read()
      const old = map.get(kebab(name))
      map.delete(kebab(name))
      write(map)
      return old ? old.value : ''
    },
    getPropertyValue(name) {
      return read().get(kebab(name))?.value ?? ''
    },
    getPropertyPriority(name) {
      return read().get(kebab(name))?.priority ?? ''
    },
    get cssText() {
      return el.getAttribute('style') ?? ''
    },
    set cssText(value) {
      write(parseStyle(value))
    },
    get length() {
      return read().size
    },
  }
  return new Proxy(api, {
    get(target, key) {
      if (typeof key !== 'string' || key in target) return Reflect.get(target, key)
      return target.getPropertyValue(key)
    },
    set(target, key, value) {
      if (typeof key !== 'string' || key in target) return Reflect.set(target, key, value)
      target.setProperty(key, value)
      return true
    },
  })
}

function createDataset(el) {
  const attr = (key) => 'data-' + String(key).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)
  return new Proxy(
    {},
    {
      get: (_, key) => (typeof key === 'string' ? el.getAttribute(attr(key)) ?? undefined : undefined),
      set: (_, key, value) => {
        el.setAttribute(attr(key), String(value))
        return true
      },
      deleteProperty: (_, key) => {
        el.removeAttribute(attr(key))
        return true
      },
      has: (_, key) => el.hasAttribute(attr(key)),
      ownKeys: () =>
        el
          .getAttributeNames()
          .filter((n) => n.startsWith('data-'))
          .map((n) => n.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())),
      getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
    },
  )
}

const NO_ATTRS = new Map()
// Names a browser's setAttribute and createElement take. Others would end
// the tag in the HTML.
const ATTRIBUTE_NAME = /^[^\s\0/=>]+$/
const TAG_NAME = /^[a-z][^\s\0/>]*$/i
function tagName(tag) {
  if (!TAG_NAME.test(tag)) throw new Error(`Tylix: "${tag}" can't be the name of an element.`)
  return String(tag)
}

export class Element extends Node {
  constructor(document, localName, namespaceURI = HTML_NS) {
    super(document, 1)
    this.localName = localName
    this.namespaceURI = namespaceURI
    this.attrs = NO_ATTRS
    this._ownsAttrs = false
    this._classList = null
    this._style = null
    this._dataset = null
    this._content = null
    // Live properties the render code sets instead of attributes.
    this._value = undefined
    this._checked = undefined
    this._selected = undefined
  }

  get tagName() {
    return this.namespaceURI === HTML_NS ? this.localName.toUpperCase() : this.localName
  }

  get nodeName() {
    return this.tagName
  }

  getAttribute(name) {
    const v = this.attrs.get(this.attrName(name))
    return v === undefined ? null : v
  }

  setAttribute(name, value) {
    if (!ATTRIBUTE_NAME.test(name)) throw new Error(`Tylix: "${name}" can't be the name of an attribute.`)
    this.ownAttrs().set(this.attrName(name), String(value))
  }

  removeAttribute(name) {
    if (this.hasAttribute(name)) this.ownAttrs().delete(this.attrName(name))
  }

  ownAttrs() {
    if (!this._ownsAttrs) {
      this.attrs = new Map(this.attrs)
      this._ownsAttrs = true
    }
    return this.attrs
  }

  hasAttribute(name) {
    return this.attrs.has(this.attrName(name))
  }

  toggleAttribute(name, force) {
    const has = this.hasAttribute(name)
    const want = force === undefined ? !has : !!force
    if (want && !has) this.setAttribute(name, '')
    else if (!want && has) this.removeAttribute(name)
    return want
  }

  getAttributeNames() {
    return [...this.attrs.keys()]
  }

  attrName(name) {
    return this.namespaceURI === HTML_NS ? String(name).toLowerCase() : String(name)
  }

  get attributes() {
    return [...this.attrs].map(([name, value]) => ({ name, value }))
  }

  get id() {
    return this.getAttribute('id') ?? ''
  }

  set id(value) {
    this.setAttribute('id', value)
  }

  get className() {
    return this.getAttribute('class') ?? ''
  }

  set className(value) {
    this.setAttribute('class', value)
  }

  get classList() {
    return (this._classList ??= new ClassList(this))
  }

  get style() {
    return (this._style ??= createStyle(this))
  }

  get dataset() {
    return (this._dataset ??= createDataset(this))
  }

  // <template>: its markup lives in .content.
  get content() {
    if (this.localName !== 'template') return undefined
    return (this._content ??= quietly(() => new DocumentFragment(this.ownerDocument)))
  }

  get innerHTML() {
    return serializeChildren(this.localName === 'template' ? this.content : this).html
  }

  set innerHTML(html) {
    const target = this.localName === 'template' ? this.content : this
    while (target.firstChild) target.removeChild(target.firstChild)
    const text = html == null ? '' : String(html)
    if (text) target.insertBefore(new RawHtml(text), null)
  }

  get outerHTML() {
    const out = { html: '', order: null }
    writeNode(this, out)
    return out.html
  }

  get innerText() {
    return this.textContent
  }

  set innerText(value) {
    this.textContent = value
  }

  // input / textarea / select / option values.
  get value() {
    if (this._value !== undefined) return this._value
    if (this.localName === 'textarea') return this.textContent
    if (this.localName === 'select') {
      const options = this.options
      const chosen = options.find((o) => o.selected) ?? options[0]
      return chosen ? chosen.value : ''
    }
    if (this.localName === 'option') return this.getAttribute('value') ?? this.textContent.trim()
    return this.getAttribute('value') ?? ''
  }

  set value(v) {
    const text = v == null ? '' : String(v)
    if (this.localName === 'select') {
      for (const o of this.options) o._selected = o.value === text
      return
    }
    this._value = text
  }

  get defaultValue() {
    return this.getAttribute('value') ?? ''
  }

  get checked() {
    return this._checked !== undefined ? this._checked : this.hasAttribute('checked')
  }

  set checked(v) {
    this._checked = !!v
  }

  get selected() {
    return this._selected !== undefined ? this._selected : this.hasAttribute('selected')
  }

  set selected(v) {
    this._selected = !!v
  }

  get options() {
    return this.querySelectorAll('option')
  }

  get selectedOptions() {
    return this.options.filter((o) => o.selected)
  }

  get disabled() {
    return this.hasAttribute('disabled')
  }

  set disabled(v) {
    this.toggleAttribute('disabled', !!v)
  }

  get hidden() {
    return this.hasAttribute('hidden')
  }

  set hidden(v) {
    this.toggleAttribute('hidden', !!v)
  }

  get href() {
    return this.getAttribute('href') ?? ''
  }

  set href(v) {
    this.setAttribute('href', v)
  }

  get src() {
    return this.getAttribute('src') ?? ''
  }

  set src(v) {
    this.setAttribute('src', v)
  }

  matches(selector) {
    return compileSelector(selector)(this)
  }

  closest(selector) {
    const match = compileSelector(selector)
    for (let n = this; n && n.nodeType === 1; n = n.parentNode) if (match(n)) return n
    return null
  }

  // Layout and focus don't exist on the server.
  focus() {}
  blur() {}
  click() {}
  scrollIntoView() {}
  getBoundingClientRect() {
    return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }
  }
  getClientRects() {
    return []
  }
  get offsetWidth() {
    return 0
  }
  get offsetHeight() {
    return 0
  }
  get clientWidth() {
    return 0
  }
  get clientHeight() {
    return 0
  }
  get scrollTop() {
    return 0
  }
  set scrollTop(_) {}
  get scrollLeft() {
    return 0
  }
  set scrollLeft(_) {}
  get scrollHeight() {
    return 0
  }
  get scrollWidth() {
    return 0
  }
  scrollTo() {}
  animate() {
    return { finished: Promise.resolve(), cancel() {}, finish() {}, play() {}, pause() {}, addEventListener() {} }
  }
}

export class Document extends Node {
  constructor() {
    super(null, 9)
    this.__count = 0
    this.ownerDocument = null
    this.documentElement = quietly(() => new Element(this, 'html'))
    this.head = quietly(() => new Element(this, 'head'))
    this.body = quietly(() => new Element(this, 'body'))
    this.documentElement.appendChild(this.head)
    this.documentElement.appendChild(this.body)
    this.appendChild(this.documentElement)
    this.title = ''
    this.cookie = ''
    this.readyState = 'complete'
    this.visibilityState = 'visible'
    this.hidden = false
    this.referrer = ''
    this.defaultView = null
    // Numbering starts with the page's own nodes.
    this.__count = 0
  }

  get nodeName() {
    return '#document'
  }

  get activeElement() {
    return this.body
  }

  createElement(tag) {
    return new Element(this, tagName(tag).toLowerCase())
  }

  createElementNS(ns, tag) {
    return new Element(this, tagName(tag), ns ?? HTML_NS)
  }

  createTextNode(data) {
    return new Text(this, data)
  }

  createComment(data) {
    return new Comment(this, data)
  }

  createDocumentFragment() {
    return new DocumentFragment(this)
  }

  importNode(node, deep = false) {
    return node.cloneNode(deep, this)
  }

  // Template cloning (__tylixClone in runtime/reactive.js): the compiler's
  // static markup, parsed without numbers; importNode numbers the copies.
  __tylixTemplate(html) {
    return quietly(() => parseStaticMarkup(this, html))
  }

  createEvent() {
    return { initEvent() {}, initCustomEvent() {} }
  }

  hasFocus() {
    return false
  }

  execCommand() {
    return false
  }

  // No transitions on the server: run the update at once.
  startViewTransition(update) {
    const done = Promise.resolve().then(() => update && update())
    return { updateCallbackDone: done, finished: done, ready: done, skipTransition() {} }
  }
}

// ---- static markup ----
//
// Only what codegen/staticMarkup.js writes: elements with double-quoted
// attributes, text with &amp; &lt; &gt; &quot; &#13;, and empty comments.
// It writes nothing the HTML parser would move, so this follows the markup
// as it is, besides what the parser itself does: lowercase HTML names,
// SVG below <svg>, no end tag for void elements, and no newline right
// after <pre>.
const STATIC_ENTITY = /&(amp|lt|gt|quot|#13);/g
const STATIC_CHARS = { amp: '&', lt: '<', gt: '>', quot: '"', '#13': '\r' }
const decodeStatic = (s) => s.replace(STATIC_ENTITY, (_, name) => STATIC_CHARS[name])

function parseStaticMarkup(document, html) {
  const top = new DocumentFragment(document)
  let parent = top
  let i = 0
  const fail = () => {
    throw new Error('Tylix: cannot read this template on the server: ' + html)
  }
  while (i < html.length) {
    if (html.startsWith('<!--', i)) {
      const end = html.indexOf('-->', i + 4)
      if (end < 0) fail()
      parent.appendChild(new Comment(document, html.slice(i + 4, end)))
      i = end + 3
    } else if (html.startsWith('</', i)) {
      const end = html.indexOf('>', i)
      if (end < 0 || parent === top) fail()
      parent = parent.parentNode
      i = end + 1
    } else if (html[i] === '<') {
      const tag = /^<([^\s>]+)/.exec(html.slice(i, i + 200))
      if (!tag) fail()
      i += tag[0].length
      const svg = tag[1] === 'svg' || (parent.nodeType === 1 && parent.namespaceURI === SVG_NS)
      const el = svg ? new Element(document, tag[1], SVG_NS) : new Element(document, tag[1].toLowerCase())
      for (;;) {
        const attr = /^\s+([^\s=>]+)="([^"]*)"/.exec(html.slice(i, html.indexOf('>', i) + 1))
        if (!attr) break
        el.setAttribute(attr[1], decodeStatic(attr[2]))
        i += attr[0].length
      }
      if (html[i] !== '>') fail()
      i++
      parent.appendChild(el)
      if (svg || !VOID.has(el.localName)) {
        parent = el
        if (el.localName === 'pre' && html[i] === '\n') i++
      }
    } else {
      let end = html.indexOf('<', i)
      if (end < 0) end = html.length
      parent.appendChild(new Text(document, decodeStatic(html.slice(i, end))))
      i = end
    }
  }
  if (parent !== top || !top.firstChild || top.firstChild !== top.lastChild) fail()
  const root = top.firstChild
  top.removeChild(root)
  return root
}

// ---- serializing ----

const escapeText = (s) => s.replace(/[&<>\u00a0]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&nbsp;'))
const ATTR_CHARS = { '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;', '\u00a0': '&nbsp;' }
const escapeAttr = (s) => s.replace(/[&"<>\u00a0]/g, (c) => ATTR_CHARS[c])
// "--" can't appear inside a comment and ">" can't start one.
const commentData = (s) => s.replace(/--/g, '- -').replace(/^>/, ' >').replace(/^->/, ' ->')

// What is inside a <tag> of UNTIL_END_TAG, so that nothing in it (a value of
// the page, say) ends the element early. A script gets "\u0073cript" and a
// stylesheet "\73 tyle", which mean the same in their strings and in JSON.
function inElement(tag, html) {
  if (tag === 'script') return html.replace(/(<\/?)(s)(?=cript)/gi, (_, open, s) => open + (s === 's' ? '\\u0073' : '\\u0053'))
  if (tag === 'style') return html.replace(/<\/(s)(?=tyle)/gi, (_, s) => (s === 's' ? '</\\73 ' : '</\\53 '))
  return html.replace(END_TAGS[tag], '&lt;/')
}
const END_TAGS = Object.fromEntries([...UNTIL_END_TAG].map((tag) => [tag, new RegExp(`</(?=${tag})`, 'gi')]))

// The HTML of a node's children, and `order`: for each node the browser
// will parse from it (in document order, markers excluded), the creation
// number of the server node behind it. A negative number (-1 - n) marks an
// element whose own children are not the render's (a <textarea> showing
// its value), so the browser leaves them be.
//
// An {{#await}} block's content (its start marker has `__awaitEnd`, see
// ssr/environment.js) goes between raw markers, <!--$r:ID--> and
// <!--$/r-->, without numbers: the browser renders it itself.
//
// A lazy component's nodes (its start marker has `__islandEnd`) go between
// <!--$i:ID--> and <!--$/i-->, with numbers of their own: their order is
// `islands[ID]`, packed, and not part of `order`.
export function serializeChildren(parent) {
  const out = { html: '', order: [], islands: {} }
  writeChildren(parent, out, null)
  return out
}

// The HTML between two siblings, as an {{#await}} block's content: no
// numbers and no markers, for the browser never claims it.
export function serializeRange(start, end) {
  const out = { html: '', order: null, plain: true }
  const parent = start.parentNode
  const el = parent && parent.nodeType === 1 ? parent : null
  writeChildren(parent, out, el, start.nextSibling, end)
  return el && el.namespaceURI === HTML_NS && UNTIL_END_TAG.has(el.localName) ? inElement(el.localName, out.html) : out.html
}

function writeChildren(parent, out, parentEl, from = parent.firstChild, to = null) {
  const raw = parentEl && parentEl.namespaceURI === HTML_NS && RAW_TEXT.has(parentEl.localName)
  let previousWasText = false
  let first = true
  for (let n = from; n && n !== to; n = n.nextSibling) {
    const islandEnd = n.__islandEnd
    if (islandEnd && out.islands && islandEnd.parentNode === parent) {
      writeNode(n, out)
      const own = { html: '', order: [], islands: null }
      writeChildren(parent, own, parentEl, n.nextSibling, islandEnd)
      out.islands[n.__island] = packOrder(own.order)
      out.html += `<!--${MARK_ISLAND}:${n.__island}-->${own.html}<!--${MARK_ISLAND_END}-->`
      n = islandEnd.previousSibling
      previousWasText = false
      first = false
      continue
    }
    const end = n.__awaitEnd
    if (end && !out.plain && end.parentNode === parent) {
      writeNode(n, out)
      out.html += `<!--${MARK_RAW}:${n.__await}-->${serializeRange(n, end)}<!--${MARK_RAW_END}-->`
      n = end.previousSibling
      previousWasText = false
      first = false
      continue
    }
    if (n.nodeType === 3) {
      if (raw) {
        out.html += n.data
        if (out.order) out.order.push(numberOf(n))
        previousWasText = true
        continue
      }
      if (n.data === '') {
        if (!out.plain) out.html += `<!--${MARK_EMPTY}-->`
        if (out.order) out.order.push(numberOf(n))
        previousWasText = false
        first = false
        continue
      }
      if (previousWasText && !out.plain) out.html += `<!--${MARK_SPLIT}-->`
      let data = n.data
      if (first && parentEl && LEADING_NEWLINE.has(parentEl.localName) && data.startsWith('\n')) data = '\n' + data
      out.html += escapeText(data)
      if (out.order) out.order.push(numberOf(n))
      previousWasText = true
    } else {
      writeNode(n, out)
      previousWasText = false
    }
    first = false
  }
}

function writeNode(n, out) {
  if (n.nodeType === -1) {
    out.html += out.plain ? n.html : `<!--${MARK_RAW}-->${n.html}<!--${MARK_RAW_END}-->`
    return
  }
  if (n.nodeType === 8) {
    out.html += `<!--${commentData(n.data)}-->`
    if (out.order) out.order.push(numberOf(n))
    return
  }
  if (n.nodeType === 3) {
    out.html += n.data === '' ? (out.plain ? '' : `<!--${MARK_EMPTY}-->`) : escapeText(n.data)
    if (out.order) out.order.push(numberOf(n))
    return
  }
  if (n.nodeType === 11) {
    writeChildren(n, out, null)
    return
  }
  if (n.nodeType !== 1) return

  const el = n
  const tag = el.localName
  const html = el.namespaceURI === HTML_NS
  let attrs = el.attrs
  if (html && (tag === 'input' || tag === 'option')) attrs = new Map(attrs)
  if (html && tag === 'input') {
    if (el._value !== undefined) attrs.set('value', el._value)
    if (el._checked !== undefined) {
      if (el._checked) attrs.set('checked', '')
      else attrs.delete('checked')
    }
  }
  if (html && tag === 'option' && el._selected !== undefined) {
    if (el._selected) attrs.set('selected', '')
    else attrs.delete('selected')
  }
  out.html += `<${tag}`
  if (attrs.size) for (const [name, value] of attrs) out.html += value === '' ? ` ${name}` : ` ${name}="${escapeAttr(value)}"`
  out.html += '>'

  // A <textarea> shows its value as its text; the nodes the render gave it
  // (if any) are replaced, so the browser must not claim its children.
  const showsValue = html && tag === 'textarea' && el._value !== undefined
  if (out.order) out.order.push(showsValue ? -1 - el.__i : numberOf(el))
  if (html && VOID.has(tag)) return

  if (showsValue) {
    const text = el._value
    out.html += escapeText(text.startsWith('\n') ? '\n' + text : text)
  } else if (html && tag === 'template') {
    // Template content isn't part of the document; the browser parses it
    // into .content, where nothing claims it.
    const inner = { html: '', order: null }
    writeChildren(el.content, inner, null)
    out.html += inner.html
  } else if (html && UNTIL_END_TAG.has(tag)) {
    const before = out.html
    out.html = ''
    writeChildren(el, out, el)
    out.html = before + inElement(tag, out.html)
  } else {
    writeChildren(el, out, el)
  }
  if (!html && !el.firstChild && el.namespaceURI !== MATHML_NS) {
    // Foreign elements may close themselves; an explicit end tag works too.
    out.html += `</${tag}>`
    return
  }
  out.html += `</${tag}>`
}

// The order list, shortened: runs of consecutive numbers become [start,
// length] pairs. [3, 4, 5, 9, -8] -> [3, 3, 9, 1, -8, 1].
export function packOrder(order) {
  const packed = []
  for (let i = 0; i < order.length; ) {
    const start = order[i]
    let len = 1
    if (start >= 0) while (i + len < order.length && order[i + len] === start + len) len++
    packed.push(start, len)
    i += len
  }
  return packed
}
