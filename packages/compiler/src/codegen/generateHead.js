// A page's dynamic title and its `head` section.
//
//   title "{{ post.data.title }} · Blog"
//
//   head
//     <meta name="description" content="{{ post.data.excerpt }}">
//     {{#if post.data.cover}}<meta property="og:image" content="{{ post.data.cover }}">{{/if}}
//
// The title's {{ }} parts and the head's markup read the page like its
// template does (bare names are the page's). The runtime sets the title
// and mounts the head tags between <!--$h--> and <!--/$h--> in <head>
// (__tylixMountHead in runtime/page.js), and keeps both up to date; with
// server rendering the server does it too, and the document goes out with
// them (ssr/renderOnServer.js).
import { parseExpressionString } from '../parser/parseExpressionString.js'
import { generateTemplateExpression } from './generateTemplateExpression.js'
import { generateTemplate } from './generateTemplate.js'

export const HEAD_START = '<!--$h-->'
export const HEAD_END = '<!--/$h-->'
// The start of the page script of a page with `load ... required`: its
// answer may be an error page, so the server sends nothing (not even the
// top of the document) until its data is in (ssr/renderOnServer.js).
export const HOLD_HEAD = '/*tylix:hold-head*/'

const HEAD_TAGS = new Set(['meta', 'link'])

// The title's text and {{ }} parts: [{ text } | { expr, source }].
export function titleParts(title, line = 0) {
  const parts = []
  const re = /\{\{([\s\S]*?)\}\}/g
  let last = 0
  for (const m of title.matchAll(re)) {
    if (m.index > last) parts.push({ text: title.slice(last, m.index) })
    const source = m[1].trim()
    if (!source) throw new Error(`title (line ${line}): an empty {{ }}`)
    let expr
    try {
      expr = parseExpressionString(source)
    } catch (err) {
      throw new Error(`title (line ${line}): {{ ${source} }}: ${err.message}`)
    }
    parts.push({ expr, source })
    last = m.index + m[0].length
  }
  if (last < title.length) parts.push({ text: title.slice(last) })
  if (title.slice(last).includes('{{')) throw new Error(`title (line ${line}): a {{ without its }}`)
  return parts
}

export function isDynamicTitle(title) {
  return typeof title === 'string' && title.includes('{{')
}

// What the tab shows before the page renders (no server rendering): the
// title's own text, without its {{ }} parts and the separators left at
// either end ("{{ post.title }} · Blog" -> "Blog"); else the last string
// in its {{ }} ("{{ post.ok ? post.data.title : 'Post' }}" -> "Post");
// else the page name.
export function titleFallback(title, pageName) {
  const parts = titleParts(title)
  const text = parts
    .filter((p) => p.text !== undefined)
    .map((p) => p.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s·|:\-–—,]+|[\s·|:\-–—,]+$/g, '')
  if (text) return text
  const strings = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(walk)
    if (node.type === 'Literal' && typeof node.value === 'string' && node.value.trim()) strings.push(node.value.trim())
    for (const key of Object.keys(node)) if (key !== 'type') walk(node[key])
  }
  parts.filter((p) => p.expr).forEach((p) => walk(p.expr))
  return strings.length ? strings[strings.length - 1] : pageName
}

// `function (instance) { return "..." }` for the title, each {{ }} part
// guarded like a template expression (a throw logs and reads as "").
export function titleFunction(title, line = 0) {
  const pieces = titleParts(title, line).map((p) => {
    if (p.text !== undefined) return JSON.stringify(p.text)
    const src = generateTemplateExpression(p.expr)
    return `(() => { try { const v = ${src}; return v == null ? "" : String(v); } catch (e) { return __tylixFail(e, "title", ${line || 0}, ""); } })()`
  })
  return `function (instance) {\n    return ${pieces.join(' + ') || '""'};\n  }`
}

// Only <meta> and <link> (in {{#if}} / {{#each}} too) go in `head`.
export function checkHeadNodes(nodes) {
  const visit = (list) => {
    for (const node of list ?? []) {
      if (node.type === 'Text') {
        if (node.value && node.value.trim()) throw new Error(`head (line ${node.line ?? '?'}): only <meta> and <link> tags go here, not text`)
        continue
      }
      if (node.type === 'Element') {
        if (!HEAD_TAGS.has(node.tag)) {
          const why = node.tag === 'title' ? ' The title is the `title` line: title "{{ post.title }} · Blog".' : ''
          throw new Error(`head (line ${node.line ?? '?'}): <${node.tag}> can't go in head; only <meta> and <link> do.${why}`)
        }
        for (const a of node.attributes ?? []) {
          if (a.type !== 'Attribute' || /^(on|bind:|use:|class:|style:|transition:|in:|out:|animate:)/.test(a.name)) {
            throw new Error(`head (line ${node.line ?? '?'}): <${node.tag}> takes plain attributes, not ${a.name}`)
          }
        }
        continue
      }
      if (node.type === 'If' || node.type === 'Each') {
        visit(node.children)
        visit(node.elseChildren)
        continue
      }
      if (node.type === 'Comment') continue
      throw new Error(`head (line ${node.line ?? '?'}): only <meta> and <link> tags, {{#if}} and {{#each}} go here`)
    }
  }
  visit(nodes)
}

const escapeAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

// The head's top-level tags whose attributes are all fixed, as HTML: in
// the document from the start, so a crawler that runs no script still
// sees them (the runtime then renders the whole head in their place).
export function staticHeadHtml(nodes) {
  return nodes
    .filter((n) => n.type === 'Element' && (n.attributes ?? []).every((a) => !a.dynamic))
    .map((n) => `<${n.tag}${(n.attributes ?? []).map((a) => (a.value === true || a.value === '' || a.value == null ? ` ${a.name}` : ` ${a.name}="${escapeAttr(a.value)}"`)).join('')}>`)
    .join('\n  ')
}

// `function (document, instance) { ...; return fragment }` for the head.
export function headFunction(nodes) {
  const { code, rootVar } = generateTemplate(nodes, { clone: false })
  return `function (document, instance) {\n${code}\n    return ${rootVar};\n  }`
}
