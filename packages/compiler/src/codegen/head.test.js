// A title with {{ }} parts and the `head` section (generateHead.js).
// Server rendering is in ssr/renderOnServer.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { parsePageFile } from '../parser/parsePageFile.js'
import { renderPageDocument } from '../renderPageDocument.js'
import { typecheckPage } from '../typecheckPage.js'
import { diagnoseTyx } from '../diagnostics/diagnose.js'
import { titleFallback } from './generateHead.js'

const options = { capabilitiesDir: '/nonexistent', headFile: '/nonexistent', shellFile: '/nonexistent', loadingFile: '/nonexistent' }
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

const PAGE = `page Post

title "{{ post.title }} · Blog"

head
  <meta name="description" content="{{ post.excerpt }}">
  <meta property="og:type" content="article">
  {{#if post.cover}}<meta property="og:image" content="{{ post.cover }}">{{/if}}

state
  post: { title: "Hello", excerpt: "First words", cover: "" }

template
  <h1>{{ post.title }}</h1>
  <button id="rename" onclick="{{ post = { title: 'Renamed', excerpt: 'New words', cover: '/c.png' } }}">rename</button>
`

async function open(source) {
  const html = await renderPageDocument(source, {}, options)
  const dom = new JSDOM(html, { runScripts: 'dangerously', url: 'http://localhost/' })
  await new Promise((resolve) => dom.window.addEventListener('load', resolve))
  await tick(20)
  return { html, dom, w: dom.window, d: dom.window.document }
}

const headTags = (d) =>
  Array.from(d.head.querySelectorAll('meta[name="description"], meta[property]'), (m) => `${m.getAttribute('name') ?? m.getAttribute('property')}=${m.getAttribute('content')}`)

test('the head section is cut out of the script, which keeps its lines', () => {
  const parsed = parsePageFile(PAGE)
  assert.equal(parsed.head.startLine, 6)
  assert.match(parsed.head.source, /^<meta name="description"[\s\S]*\{\{\/if\}\}$/)
  assert.doesNotMatch(parsed.script, /meta/)
  // state is still on its own line: line 10 of the file.
  assert.equal(parsed.script.split('\n').findIndex((l) => l.startsWith('state')) + parsed.scriptStartLine, 10)
})

test('the document has the title\'s own text and the fixed head tags until the page renders', async () => {
  const html = await renderPageDocument(PAGE, {}, options)
  assert.match(html, /<title>Blog<\/title>/)
  assert.match(html, /<!--\$h--><meta property="og:type" content="article"><!--\/\$h-->/)
  const plain = await renderPageDocument(PAGE.replace('title "{{ post.title }} · Blog"', 'title "Blog"').replace(/head\n(  .*\n)+/, ''), {}, options)
  assert.match(plain, /<title>Blog<\/title>/)
  assert.doesNotMatch(plain, /<!--\$h-->/, 'a page without them has no head region')
  assert.equal(titleFallback('{{ a }}', 'Page'), 'Page')
  assert.equal(titleFallback('Docs | {{ a }}', 'Page'), 'Docs')
  assert.equal(titleFallback("{{ post.ok ? post.data.title : 'Post' }}", 'Page'), 'Post')
})

test('in the browser the title and head tags follow the page\'s state', async () => {
  const { d } = await open(PAGE)
  assert.equal(d.title, 'Hello · Blog')
  assert.deepEqual(headTags(d), ['description=First words', 'og:type=article'])
  assert.equal(d.head.querySelectorAll('meta[property="og:type"]').length, 1, 'the fixed tag was replaced, not doubled')
  d.getElementById('rename').click()
  await tick()
  assert.equal(d.title, 'Renamed · Blog')
  assert.deepEqual(headTags(d), ['description=New words', 'og:type=article', 'og:image=/c.png'])
})

test('a mistake in a title part shows as empty, the rest stays', async () => {
  const { d, w } = await open(PAGE.replace('{{ post.title }} · Blog', '{{ post.missing.deep }}Blog'))
  assert.equal(d.title, 'Blog')
  assert.ok(w)
})

test('only <meta> and <link> go in head', async () => {
  const withHead = (markup) => PAGE.replace(/head\n(  .*\n)+/, `head\n  ${markup}\n`)
  await assert.rejects(renderPageDocument(withHead('<title>x</title>'), {}, options), /<title> can't go in head; only <meta> and <link> do\. The title is the `title` line/)
  await assert.rejects(renderPageDocument(withHead('<div>x</div>'), {}, options), /<div> can't go in head/)
  await assert.rejects(renderPageDocument(withHead('<meta onclick="{{ x() }}">'), {}, options), /takes plain attributes, not onclick/)
  const { diagnostics } = diagnoseTyx(withHead('<div>x</div>'))
  assert.ok(diagnostics.some((d) => /<div> can't go in head/.test(d.message) && d.line === 6), JSON.stringify(diagnostics))
})

test('head is still an ordinary name elsewhere', async () => {
  const { d } = await open(`page P

state
  head: "top"

action
  head2() {
    return this.head
  }

template
  <p>{{ head }}</p>
`)
  assert.equal(d.querySelector('p').textContent, 'top')
})

test('the checker reads the title and the head tags like the template', () => {
  const messages = typecheckPage(`page P

title "{{ post.nope }} · Blog"

head
  <meta name="description" content="{{ post.missing }}">

state
  post(Post): { title: "x" }

type Post = { title: string }

template
  <p>{{ post.title }}</p>
`).map((d) => `${d.line}: ${d.message}`)
  assert.ok(messages.some((m) => /^3: Property 'nope' does not exist on type 'Post'/.test(m)), messages.join('\n'))
  assert.ok(messages.some((m) => /^6: Property 'missing' does not exist on type 'Post'/.test(m)), messages.join('\n'))
  assert.equal(messages.length, 2, messages.join('\n'))
})
