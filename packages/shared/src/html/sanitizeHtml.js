// sanitizeHtml(html): HTML somebody else wrote (a comment, a Markdown
// file, a CMS field), made safe to put in a page:
//
//   {{@html sanitizeHtml(post.body)}}
//
// The text is parsed here and written again from the parse: only the tags
// and attributes on the lists below come out, every value quoted and
// escaped, every tag closed. Nothing of the input is copied as markup, so
// markup the parser misreads comes out as text, not as a tag.
//
// It needs no DOM, so a page rendered on the server and in the browser gets
// the same string. This file goes into pages as it is (the compiler reads
// it, packages/compiler/src/renderPageDocument.js): no imports.

const HTML_TAGS =
  'a abbr b bdi bdo blockquote br caption cite code col colgroup dd del details dfn div dl dt em figcaption figure ' +
  'h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p pre q rp rt ruby s samp small span strong sub summary sup table ' +
  'tbody td tfoot th thead time tr u ul var wbr'

// No class, id or style: they let the text take the look of the page's own
// controls, or replace a name its scripts look up.
const HTML_ATTRIBUTES = {
  '*': 'dir lang title',
  a: 'href',
  blockquote: 'cite',
  code: 'class',
  col: 'span',
  colgroup: 'span',
  del: 'cite datetime',
  details: 'open',
  img: 'src alt width height',
  ins: 'cite datetime',
  li: 'value',
  ol: 'start reversed type',
  q: 'cite',
  td: 'colspan rowspan align',
  th: 'colspan rowspan align scope',
  time: 'datetime',
}

const HTML_VOID = new Set('area br col embed hr img input source track wbr'.split(' '))
// Text up to their end tag, whatever is in it. Removed with it.
const HTML_RAW = new Set('script style iframe noembed noframes noscript textarea title xmp plaintext'.split(' '))
// Removed with everything in them. An option can add the media ones.
const HTML_DROPPED = new Set('svg math template object applet select audio video canvas'.split(' '))
// Never allowed, by an option either: they run code, change the page around
// them, or make a browser read what follows by other rules.
const HTML_NEVER = new Set([
  ...HTML_RAW,
  ...'svg math template object applet select option embed base link meta html head body frame frameset form'.split(' '),
])
const HTML_URLS = new Set('href src cite action formaction poster background data ping longdesc xlink:href'.split(' '))
const HTML_BLOCKS = new Set(
  ('address article aside blockquote details div dl figcaption figure footer h1 h2 h3 h4 h5 h6 header hr main nav ol p ' +
    'pre section summary table ul').split(' '),
)
// What a tag that opens closes first, and what it doesn't look past.
const HTML_CLOSES = {
  li: ['li', 'ul ol td th table blockquote details'],
  dt: ['dt dd', 'dl ul ol td th table blockquote details'],
  dd: ['dt dd', 'dl ul ol td th table blockquote details'],
  tr: ['tr', 'table'],
  td: ['td th', 'tr table'],
  th: ['td th', 'tr table'],
  thead: ['thead tbody tfoot caption colgroup', 'table'],
  tbody: ['thead tbody tfoot caption colgroup', 'table'],
  tfoot: ['thead tbody tfoot caption colgroup', 'table'],
  a: ['a', 'td th table'],
}
// Tags that only mean something right inside these.
const HTML_INSIDE = {
  tr: 'table thead tbody tfoot',
  td: 'tr',
  th: 'tr',
  thead: 'table',
  tbody: 'table',
  tfoot: 'table',
  caption: 'table',
  colgroup: 'table',
  col: 'table colgroup',
}
const HTML_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', colon: ':', sol: '/', bsol: '\\', period: '.',
  comma: ',', semi: ';', num: '#', quest: '?', equals: '=', lpar: '(', rpar: ')', excl: '!', commat: '@', percnt: '%',
  plus: '+', lowbar: '_', Tab: '\t', NewLine: '\n',
}
const HTML_MAX_DEPTH = 100

function htmlWords(value) {
  return Array.isArray(value) ? value.map((v) => String(v).toLowerCase()) : value.split(' ')
}

function htmlHas(words, name) {
  return ` ${words} `.includes(` ${name} `)
}

// The lists, with an option's additions.
function htmlRules(options) {
  const tags = new Set(HTML_TAGS.split(' '))
  const attributes = {}
  for (const tag of Object.keys(HTML_ATTRIBUTES)) attributes[tag] = new Set(HTML_ATTRIBUTES[tag].split(' '))
  const given = options || {}
  for (const tag of htmlWords(given.tags || [])) {
    if (!/^[a-z][a-z0-9-]*$/.test(tag) || HTML_NEVER.has(tag)) throw new Error(`sanitizeHtml: <${tag}> can't be allowed`)
    tags.add(tag)
  }
  for (const key of Object.keys(given.attributes || {})) {
    const tag = key.toLowerCase()
    if (!Object.hasOwn(attributes, tag)) attributes[tag] = new Set()
    for (const name of htmlWords(given.attributes[key])) {
      if (!/^[a-z][a-z0-9:_-]*$/.test(name) || /^on|^srcdoc$/.test(name)) {
        throw new Error(`sanitizeHtml: the attribute "${name}" can't be allowed`)
      }
      attributes[tag].add(name)
      if (name === 'class') attributes[tag].anyClass = true
    }
  }
  return { tags, attributes }
}

let htmlDefaults = null

// Character references are kept as they are; any other & is text.
function htmlEscape(text) {
  return text
    .replace(/\0/g, '')
    .replace(/&(?!(?:[a-z][a-z0-9]{1,31}|#[0-9]{1,7}|#x[0-9a-f]{1,6});)/gi, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function htmlDecode(text) {
  return text.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z]+));?/gi, (all, hex, dec, name) => {
    if (name) return all.endsWith(';') && Object.hasOwn(HTML_ENTITIES, name) ? HTML_ENTITIES[name] : all
    const code = hex ? parseInt(hex, 16) : parseInt(dec, 10)
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '\ufffd'
  })
}

// The URL as the browser will read it, or null when its scheme is not one
// of the allowed ones.
function htmlUrl(value, isImage) {
  // Browsers skip these in a URL: "java\nscript:" is "javascript:".
  const url = htmlDecode(value).replace(/[\u0000-\u001f\u007f]/g, '').trim()
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)
  if (!scheme) return url
  const name = scheme[1].toLowerCase()
  if (name === 'http' || name === 'https') return url
  if (isImage) return /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=\s]*$/i.test(url) ? url : null
  return name === 'mailto' || name === 'tel' ? url : null
}

function htmlAttributes(tag, found, rules) {
  let out = ''
  let external = false
  const own = Object.hasOwn(rules.attributes, tag) ? rules.attributes[tag] : null
  const everywhere = rules.attributes['*']
  for (const [name, value] of found) {
    if (!everywhere.has(name) && !(own && own.has(name))) continue
    if (name === 'rel' && tag === 'a') continue // written below
    if (HTML_URLS.has(name)) {
      const url = htmlUrl(value, name === 'src' || name === 'poster')
      if (url === null) continue
      if (tag === 'a' && /^(?:https?:|[\\/]{2})/i.test(url)) external = true
      // Decoded already: every & is one.
      out += ` ${name}="${htmlEscape(url.replace(/&/g, '&amp;'))}"`
      continue
    }
    if (name === 'class' && !everywhere.anyClass && !(own && own.anyClass)) {
      // <code class="language-js">, for a highlighter.
      const language = /(?:^|\s)(language-[\w+#-]+)(?=\s|$)/.exec(value)
      if (language) out += ` class="${language[1]}"`
      continue
    }
    out += ` ${name}="${htmlEscape(value)}"`
  }
  if (external) out += ' rel="nofollow ugc noopener"'
  return out
}

// The tag at `at` (just after "<" or "</" and a letter):
// { name, attributes, selfClosing, end }, or null when the text ends first.
function htmlTag(html, at) {
  const length = html.length
  let i = at
  while (i < length && !/[\s/>]/.test(html[i])) i++
  const name = html.slice(at, i).toLowerCase()
  const attributes = new Map()
  let selfClosing = false
  while (i < length) {
    const c = html[i]
    if (c === '>') return { name, attributes, selfClosing, end: i + 1 }
    selfClosing = c === '/'
    if (c === '/' || /\s/.test(c)) {
      i++
      continue
    }
    const from = i
    i++ // a leading "=" is part of the name
    while (i < length && !/[\s/>=]/.test(html[i])) i++
    const key = html.slice(from, i).toLowerCase()
    let next = i
    while (next < length && /\s/.test(html[next])) next++
    let value = ''
    if (html[next] === '=') {
      i = next + 1
      while (i < length && /\s/.test(html[i])) i++
      const quote = html[i]
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, i + 1)
        if (close === -1) return null
        value = html.slice(i + 1, close)
        i = close + 1
      } else {
        const start = i
        while (i < length && !/[\s>]/.test(html[i])) i++
        value = html.slice(start, i)
      }
    } else i = next
    if (!attributes.has(key)) attributes.set(key, value)
  }
  return null
}

export function sanitizeHtml(value, options) {
  if (value === null || value === undefined) return ''
  const html = String(value)
  const rules = options ? htmlRules(options) : (htmlDefaults = htmlDefaults || htmlRules())
  const open = []
  let out = ''
  let at = 0
  let dropping = null // the removed tag we are in
  let dropDepth = 0

  const text = (s) => {
    if (!dropping && s) out += htmlEscape(s)
  }
  const closeTo = (index) => {
    while (open.length > index) out += `</${open.pop()}>`
  }
  // The nearest open tag among `names`, not looking past `until`.
  const nearest = (names, until) => {
    for (let i = open.length - 1; i >= 0; i--) {
      if (htmlHas(names, open[i])) return i
      if (htmlHas(until, open[i])) return -1
    }
    return -1
  }

  while (at < html.length) {
    const lt = html.indexOf('<', at)
    if (lt === -1) {
      text(html.slice(at))
      break
    }
    text(html.slice(at, lt))
    const rest = html[lt + 1] || ''

    if (rest === '!' || rest === '?' || (rest === '/' && !/[a-z]/i.test(html[lt + 2] || ''))) {
      // Comments, doctypes and what browsers read as a comment.
      if (html.startsWith('<!--', lt)) {
        if (html[lt + 4] === '>') at = lt + 5
        else if (html.startsWith('->', lt + 4)) at = lt + 6
        else {
          const end = /--!?>/g
          end.lastIndex = lt + 4
          const found = end.exec(html)
          at = found ? end.lastIndex : html.length
        }
      } else {
        const end = html.indexOf('>', lt)
        at = end === -1 ? html.length : end + 1
      }
      continue
    }
    const closing = rest === '/'
    if (!closing && !/[a-z]/i.test(rest)) {
      text('<')
      at = lt + 1
      continue
    }
    const tag = htmlTag(html, lt + (closing ? 2 : 1))
    if (!tag) break // the text ends inside a tag
    at = tag.end
    const name = tag.name

    if (dropping) {
      if (name === dropping) {
        if (closing) dropDepth--
        else if (!tag.selfClosing) dropDepth++
        if (dropDepth === 0) dropping = null
      }
      continue
    }

    if (closing) {
      if (!rules.tags.has(name)) continue
      const index = nearest(name, htmlHas('table thead tbody tfoot tr td th caption', name) ? 'table' : 'td th table')
      if (index >= 0) closeTo(index)
      continue
    }
    if (HTML_RAW.has(name)) {
      const end = new RegExp(`</${name}(?=[\\s/>])`, 'gi')
      end.lastIndex = at
      const found = name === 'plaintext' ? null : end.exec(html)
      const close = found && htmlTag(html, found.index + 2)
      at = close ? close.end : html.length
      continue
    }
    if (!rules.tags.has(name)) {
      if (HTML_DROPPED.has(name) && !tag.selfClosing) {
        dropping = name
        dropDepth = 1
      }
      continue // any other tag: only the tag goes, its text stays
    }

    if (Object.hasOwn(HTML_CLOSES, name)) {
      const index = nearest(HTML_CLOSES[name][0], HTML_CLOSES[name][1])
      if (index >= 0) closeTo(index)
    }
    if (HTML_BLOCKS.has(name)) {
      const index = nearest('p', 'td th table')
      if (index >= 0) closeTo(index)
      if (/^h[1-6]$/.test(name) && /^h[1-6]$/.test(open[open.length - 1] || '')) closeTo(open.length - 1)
    }
    if (Object.hasOwn(HTML_INSIDE, name) && !htmlHas(HTML_INSIDE[name], open[open.length - 1] || '-')) continue
    if (HTML_VOID.has(name)) {
      out += `<${name}${htmlAttributes(name, tag.attributes, rules)}>`
      continue
    }
    if (open.length >= HTML_MAX_DEPTH) continue
    out += `<${name}${htmlAttributes(name, tag.attributes, rules)}>`
    open.push(name)
  }
  closeTo(0)
  return out
}

// trusted(html): says that this HTML is the app's own (or was made safe
// already) and may go into the page as it is. It changes nothing in it.
//
//   {{@html trusted(chart.svg)}}
export function trusted(html) {
  return html === null || html === undefined ? '' : String(html)
}
