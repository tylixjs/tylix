import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import crypto from 'node:crypto'
import { PROPS_SLOT, inlineScriptHashes, renderPageBundleEntry, renderPageDocument, renderPageDocumentParts, renderSharedAssets, serializeProps } from './renderPageDocument.js'

function loadDocument(html) {
  return new Promise((resolve) => {
    const dom = new JSDOM(html, {
      runScripts: 'dangerously',
      resources: 'usable',
      url: 'http://localhost',
    })
    dom.window.document.addEventListener('DOMContentLoaded', () => {
      setTimeout(() => resolve(dom), 0)
    })
  })
}

test('renders a full HTML document from native Tylix syntax, mounted and interactive', async () => {
  const source = `
page CounterPage

state
  count: 0

action
  increment() {
    this.count = this.count + 1
  }

template
  <div>
    <span>{{ count }}</span>
    <button onclick="{{ increment }}">+1</button>
  </div>
`

  const html = await renderPageDocument(source)
  assert.match(html, /<title>CounterPage<\/title>/)

  const dom = await loadDocument(html)
  const { document } = dom.window

  const span = document.querySelector('#app span')
  const button = document.querySelector('#app button')

  assert.equal(span.textContent, '0')
  button.dispatchEvent(new dom.window.Event('click'))
  assert.equal(span.textContent, '1')
})

test('passes route params through as props on the page instance', async () => {
  const source = `
page PostDetail

props
  id: string

template
  <div>
    <span>{{ id }}</span>
  </div>
`

  const html = await renderPageDocument(source, {}, { props: { id: '42' } })
  const dom = await loadDocument(html)
  const span = dom.window.document.querySelector('#app span')

  assert.equal(span.textContent, '42')
})

test('inlines the style section into the document head', async () => {
  const source = `
page Home

template
  <p>Hello</p>

style
  p { color: red; }
`
  const html = await renderPageDocument(source)
  assert.match(html, /<style data-tylix-style>\s*p \{ color: red; \}\s*<\/style>/)
})

test('omits the style tag entirely when no style section is present', async () => {
  const source = `page Home\n\ntemplate\n  <p>Hello</p>`
  const html = await renderPageDocument(source)
  assert.doesNotMatch(html, /<style>/)
})

test('supports a page with no script section at all', async () => {
  const source = `page Static\n\ntemplate\n  <p>Just static markup</p>`
  const html = await renderPageDocument(source)
  const dom = await loadDocument(html)
  assert.equal(
    dom.window.document.querySelector('#app p').textContent,
    'Just static markup',
  )
})

test('renders a page that nests a child component via <TagName />', async () => {
  const badgeSource = `
<template>
<span class="badge">Verified</span>
</template>
`

  const pageSource = `
page Profile

template
  <div>
    <h1>Ada Lovelace</h1>
    <Badge />
  </div>
`

  const html = await renderPageDocument(pageSource, { Badge: badgeSource })
  const dom = await loadDocument(html)
  const { document } = dom.window

  assert.equal(document.querySelector('#app h1').textContent, 'Ada Lovelace')
  assert.equal(document.querySelector('#app .badge').textContent, 'Verified')
})
// ---- Page bundle entries (tylix build -> .tylix/pages) ---------------

function fillSlot({ html, slot }, props) {
  assert.equal(html.slice(slot, slot + PROPS_SLOT.length), PROPS_SLOT)
  return html.slice(0, slot) + serializeProps(props) + html.slice(slot + PROPS_SLOT.length)
}

test('a bundle entry filled with props is the document renderPageDocument makes', async () => {
  const source = `
page PostDetail

props
  id: string

template
  <div><span>{{ id }}</span></div>
`
  const entry = await renderPageBundleEntry(source, {})
  for (const props of [{}, { id: '42' }, { id: '</script><script>alert(1)</script>' }, { id: '<!-- x -->', n: 'ü 😀  ' }]) {
    assert.equal(fillSlot(entry, props), await renderPageDocument(source, {}, { props }), JSON.stringify(props))
  }
})

test('the slot is found by position, not by searching for the marker text', async () => {
  // A page that prints the marker itself (docs about the bundle, say).
  const source = `
page Docs

props
  id: string

template
  <p>The slot is /*__TYLIX_PROPS__*/{} in the file.</p>
  <span>{{ id }}</span>
`
  const entry = await renderPageBundleEntry(source, {})
  assert.ok(entry.html.split(PROPS_SLOT).length > 2, 'the page text contains the marker too')
  assert.equal(fillSlot(entry, { id: '7' }), await renderPageDocument(source, {}, { props: { id: '7' } }))

  const dom = await loadDocument(fillSlot(entry, { id: '7' }))
  assert.equal(dom.window.document.querySelector('#app span').textContent, '7')
  assert.match(dom.window.document.querySelector('#app p').textContent, /\/\*__TYLIX_PROPS__\*\/\{\}/)
})

test('an unfilled bundle entry is a working page with no props', async () => {
  const entry = await renderPageBundleEntry('page Hello\n\ntemplate\n  <h1>Hi</h1>\n', {})
  const dom = await loadDocument(entry.html)
  assert.equal(dom.window.document.querySelector('#app h1').textContent, 'Hi')
})

test('serializeProps escapes every < so nothing can end or comment out the props block', () => {
  assert.equal(serializeProps({ a: '</SCRIPT>' }), '{"a":"\\u003c/SCRIPT>"}')
  assert.equal(serializeProps({ a: '<!--' }), '{"a":"\\u003c!--"}')
  assert.equal(serializeProps({ a: 'a < b' }), '{"a":"a \\u003c b"}')
  assert.deepEqual(JSON.parse(serializeProps({ a: '</script><!-- <b>' })), { a: '</script><!-- <b>' })
  assert.equal(serializeProps(), '{}')
  assert.throws(() => serializeProps(null), /plain object/)
  assert.throws(() => serializeProps(['x']), /plain object/)
})

// ---- Content-Security-Policy without 'unsafe-inline' -----------------

const sha = (code) => `'sha256-${crypto.createHash('sha256').update(code, 'utf8').digest('base64')}'`

test('with asset files the page needs no inline script of its own: props are JSON, the page is a file', async () => {
  const source = `
page Post

props
  id: string

template
  <p>{{ id }}</p>
`
  const assets = await renderSharedAssets({ components: {} })
  const props = { id: '</script><script>alert(1)</script>' }
  const { html, page, scripts } = await renderPageDocumentParts(source, {}, { assets, props })
  assert.match(page.file, /^page\.[0-9a-f]{12}\.js$/)
  assert.ok(html.includes(`<script type="application/json" id="tylix-props">${serializeProps(props)}</script>`))
  assert.ok(html.includes(`<script src="/_tylix/assets/${page.file}" data-tylix-page></script>`))
  assert.ok(!html.includes('<script data-tylix-page>'))
  assert.ok(!html.includes('alert(1)</script>'), 'a prop never ends the block')
  // The same code, same file: pages share it.
  const again = await renderPageDocumentParts(source, {}, { assets, props: { id: '2' } })
  assert.equal(again.page.file, page.file)
  // What is left inline (the theme script) is in `scripts`, and only that.
  assert.deepEqual(scripts, inlineScriptHashes(html))
  const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  assert.ok(inline.length > 0)
  assert.deepEqual(scripts, [...new Set(inline.map(sha))].sort())

  // And it runs: the browser loads the file and reads the props.
  const files = new Map([assets.runtime, assets.app, page].map((a) => ['/_tylix/assets/' + a.file, a.code]))
  const { requestInterceptor } = await import('jsdom')
  const dom = await new Promise((resolve) => {
    const d = new JSDOM(html, {
      runScripts: 'dangerously',
      url: 'http://localhost/',
      beforeParse(w) {
        w.matchMedia = () => ({ matches: false })
      },
      resources: {
        interceptors: [
          requestInterceptor((request) => {
            const code = files.get(new URL(request.url).pathname)
            return code === undefined ? new Response('', { status: 404 }) : new Response(code, { headers: { 'Content-Type': 'text/javascript' } })
          }),
        ],
      },
    })
    d.window.addEventListener('load', () => setTimeout(() => resolve(d), 20))
  })
  assert.equal(dom.window.document.querySelector('#app p').textContent, props.id)
})

test('inlineScriptHashes: JavaScript only, never src scripts or JSON blocks', () => {
  const html = '<script>a()</script><script type="module">b()</script><script src="/x.js"></script>' +
    '<script type="application/json" id="tylix-props">{}</script><script type="text/javascript">a()</script>'
  assert.deepEqual(inlineScriptHashes(html), [sha('a()'), sha('b()')].sort())
  assert.deepEqual(inlineScriptHashes('<p>none</p>'), [])
})
