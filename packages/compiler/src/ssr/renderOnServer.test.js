// Server rendering of .tyx pages and the browser adopting the result
// (runtime/hydrate.js), run end to end: the server render in this process,
// the browser in jsdom.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import jsdom from 'jsdom'
import { renderPageDocument, renderSharedAssets, ASSETS_PATH } from '../renderPageDocument.js'
import { renderPageOnServer, readPageDocument, documentHead } from './renderOnServer.js'

const { JSDOM, requestInterceptor, VirtualConsole } = jsdom
const missing = '/nonexistent'

const capsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-ssr-caps-'))
fs.writeFileSync(
  path.join(capsDir, 'Posts.tyx'),
  `capability Posts

state
  data: []
  loaded: false
  at: null

action
  async load() {
    const result = await useApi("/api/posts")
    if result.ok {
      this.data = result.data
    }
    this.loaded = true
    this.at = new Date(86400000)
  }

init
  async {
    await this.load()
  }
`,
)
fs.writeFileSync(
  path.join(capsDir, 'Prefs.tyx'),
  `capability Prefs

state
  mode: "light"

init
  async {
    const saved = localStorage.getItem("mode")
    if saved {
      this.mode = saved
    }
  }
`,
)

const Card = `
component Card

props
  title: string

state
  open: false

template
  <div class="card"><h3>{{ title }}</h3><button class="toggle" onclick="{{ open = !open }}">{{ open ? "close" : "open" }}</button><slot /></div>
`

const Layout = `
component Shell

state
  clicks: 0

template
  <div class="shell"><nav><button id="bump" onclick="{{ clicks = clicks + 1 }}">{{ clicks }}</button></nav><main data-tylix-slot="true"></main></div>
`

const Home = `
page Home

title "Home"

needs Posts

uses Prefs

props
  who: string

state
  q: "hi"
  n: 2

onMount {
  window.__log.push("mounted " + Posts.data.length)
}

template
  <section id="home">Hello {{ who }}!{{ "" }}
    {{#if Posts.loaded}}<p class="ok">loaded {{ Posts.data.length }} on day {{ Posts.at.getTime() / 86400000 }}</p>{{#else}}<p>loading</p>{{/if}}
    <ul>{{#each p in Posts.data key p.id}}<li>{{ p.title }}</li>{{/each}}</ul>
    <Card title="{{ who }}"><b>slot {{ n }}</b></Card>
    {{@html "<i>raw</i> text" }}
    <input id="q" value="{{ q }}" />
    <textarea bind:value="{{ q }}"></textarea>
    <svg viewBox="0 0 10 10"><linearGradient id="g"></linearGradient><path d="M0 0"></path></svg>
    <p id="mode">{{ Prefs.mode }}</p>
    <button id="inc" onclick="{{ n = n + 1 }}">{{ n }}</button>
    {{#await Promise.resolve(5)}}<span>wait</span>{{#then v}}<span class="v">{{ v }}</span>{{/await}}
  </section>
`

const POSTS = [
  { id: 1, title: 'One' },
  { id: 2, title: 'Two' },
]

async function build(source = Home, { props = { who: 'Ann' }, layout = Layout } = {}) {
  const assets = await renderSharedAssets({ components: { Card }, capabilitiesDir: capsDir })
  const html = await renderPageDocument(source, { Card }, {
    stylesheets: [],
    capabilitiesDir: capsDir,
    headFile: missing,
    shellFile: missing,
    loadingFile: missing,
    assets,
    layout,
    props,
  })
  const readAsset = (src) =>
    src === ASSETS_PATH + assets.runtime.file ? assets.runtime.code : src === ASSETS_PATH + assets.app.file ? assets.app.code : null
  return { assets, html, readAsset }
}

function apiLoader(calls = []) {
  return async (path) => {
    calls.push(path)
    if (path === '/api/posts') return { status: 200, type: 'application/json', body: JSON.stringify(POSTS) }
    return { status: 404, type: 'application/json', body: '{"error":"Not found"}' }
  }
}

// Loads the document in jsdom. `before(window)` runs before any script.
async function open(html, assets, before = () => {}) {
  const files = new Map([
    [ASSETS_PATH + assets.runtime.file, assets.runtime.code],
    [ASSETS_PATH + assets.app.file, assets.app.code],
  ])
  const logs = []
  const virtualConsole = new VirtualConsole()
  virtualConsole.on('jsdomError', (e) => logs.push('jsdomError ' + e.message))
  for (const level of ['error', 'warn']) virtualConsole.on(level, (...a) => logs.push(level + ' ' + a.join(' ')))
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/',
    pretendToBeVisual: true,
    virtualConsole,
    resources: {
      interceptors: [
        requestInterceptor((request) => {
          const code = files.get(new URL(request.url).pathname)
          return code === undefined ? new Response('', { status: 404 }) : new Response(code, { headers: { 'Content-Type': 'text/javascript' } })
        }),
      ],
    },
    beforeParse(w) {
      w.__log = []
      w.matchMedia = () => ({ matches: false })
      w.Response = Response
      w.__fetches = []
      w.fetch = async (url) => {
        w.__fetches.push(String(url))
        return new Response(JSON.stringify([{ id: 9, title: 'From the network' }]), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      w.__events = []
      w.__TYLIX_DEVTOOLS_HOOK__ = { register() {}, attach() {}, unregister() {}, navigation: (e) => w.__events.push(e) }
      // The server's nodes, before any script runs.
      w.document.addEventListener('DOMContentLoaded', () => {
        w.__server = { h3: w.document.querySelector('h3'), li: w.document.querySelector('li'), input: w.document.querySelector('#q') }
      })
      before(w)
    },
  })
  await until(() => dom.window.__events.some((e) => e.type === 'hydrate'))
  await new Promise((r) => setTimeout(r, 30))
  return { dom, logs, w: dom.window, $: (s) => dom.window.document.querySelector(s) }
}

async function until(check, ms = 3000) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 5))
  }
}

test('the server renders the page and its layout, with what the browser needs', async () => {
  const { html, readAsset } = await build()
  const calls = []
  const out = await renderPageOnServer({ html, url: '/', load: apiLoader(calls), readAsset })
  assert.equal(out.rendered, true, String(out.error))
  assert.deepEqual(calls, ['/api/posts'])
  const app = out.html.slice(out.html.indexOf('<div id="app">'), out.html.indexOf('<script>window.__TYLIX_PAGE_SSR__'))
  assert.match(app, /<div class="shell"><nav><button id="bump">0<\/button><\/nav><main data-tylix-slot="true"><section id="home">Hello /)
  assert.match(app, /<p class="ok">loaded <!--\$s-->2<!--\$s--> on day <!--\$s-->1<\/p>/)
  assert.match(app, /<li>One<\/li><li>Two<\/li>/)
  assert.match(app, /<!--\$r--><i>raw<\/i> text<!--\$\/r-->/)
  assert.match(app, /<input id="q" value="hi"><textarea>hi<\/textarea>/)
  assert.match(app, /<linearGradient id="g"><\/linearGradient>/)
  // {{#await}} is still pending on the server.
  assert.match(app, /<!--await--><span>wait<\/span><!--\/await-->/)
  assert.doesNotMatch(out.html, /tylix-loading-screen/)
  const payload = JSON.parse(out.html.match(/window\.__TYLIX_PAGE_SSR__=(.*?)<\/script>/)[1])
  assert.equal(payload.page, 'Home')
  assert.deepEqual(payload.states.Posts.at, { $: 'd', v: 86400000 })
  assert.deepEqual(payload.loads, [['/api/posts', 200, 'application/json', JSON.stringify(POSTS), 1]])
  assert.ok(Array.isArray(payload.order) && payload.order.length % 2 === 0)
})

test('streaming: the head goes out before the render, with preload hints for the shared scripts', async () => {
  const { html, assets, readAsset } = await build()
  const events = []
  const out = await renderPageOnServer({
    html,
    url: '/',
    load: async (path) => {
      events.push('load ' + path)
      return apiLoader()(path)
    },
    readAsset: (src) => {
      events.push('asset')
      return readAsset(src)
    },
    onHead: (head, resumeAt) => events.push({ head, resumeAt }),
  })
  assert.equal(out.rendered, true, String(out.error))
  // Before the shared scripts are read or the API is called.
  const [first] = events
  assert.equal(typeof first, 'object')
  assert.equal(events.filter((e) => typeof e === 'object').length, 1)
  const { head, resumeAt } = first
  assert.ok(head.includes('<head>') && head.includes('<body>'))
  assert.ok(!head.includes('tylix-loading-screen') && !head.includes('<div id="app">'))
  assert.ok(html.slice(resumeAt).startsWith('<div id="tylix-loading-screen"'))
  for (const file of [assets.runtime.file, assets.app.file]) {
    assert.ok(head.includes(`<link rel="preload" href="${ASSETS_PATH}${file}" as="script">`), file)
  }
  assert.deepEqual(documentHead(html), { head, resumeAt })
  // The rest follows the head; the whole is what a render without
  // streaming gives.
  assert.ok(out.rest.startsWith('<div id="app"><div class="shell">'))
  assert.equal(out.html, head + out.rest)
  const whole = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset })
  assert.equal(whole.html, out.html)
  assert.equal(whole.rest, undefined)
})

test('streaming: a failed render continues with the original document after the head', async () => {
  const { html } = await build()
  let head = null
  const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset: () => null, onHead: (h) => (head = h) })
  assert.equal(out.rendered, false)
  const { resumeAt } = documentHead(html)
  assert.equal(out.rest, html.slice(resumeAt))
  assert.ok(out.rest.startsWith('<div id="tylix-loading-screen"') && out.rest.includes('<div id="app"></div>'))
  // The head is the original's start plus hints only.
  assert.equal(head.replace(/<link rel="preload" [^>]+>\n {2}/g, '') + out.rest, html)

  // Not a page document: no head, nothing streamed.
  let called = false
  const notAPage = await renderPageOnServer({ html: '<p>hi</p>', url: '/', load: apiLoader(), readAsset: () => null, onHead: () => (called = true) })
  assert.equal(called, false)
  assert.equal(notAPage.rest, undefined)
})

test('the browser adopts the server nodes: same elements, live events, no refetch', async () => {
  const { html, assets, readAsset } = await build()
  const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset })
  const { w, $, logs } = await open(out.html, assets)
  assert.deepEqual(w.__events.filter((e) => e.type === 'hydrate').map((e) => e.adopted), [true])
  assert.equal(w.__server.h3, $('h3'))
  assert.equal(w.__server.li, $('li'))
  assert.equal(w.__server.input, $('#q'))
  // The markers are gone, the {{@html}} content is back once.
  assert.equal($('#app').innerHTML.includes('$s'), false)
  assert.equal($('#app').querySelectorAll('i').length, 1)
  $('#inc').click()
  $('#bump').click()
  $('.toggle').click()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal($('#inc').textContent, '3')
  assert.equal($('b').textContent, 'slot 3')
  assert.equal($('#bump').textContent, '1')
  assert.equal($('.toggle').textContent, 'close')
  // {{#await}} resolves in the browser.
  assert.equal($('.v').textContent, '5')
  // Posts.init ran again, and got the server's answer.
  assert.deepEqual(w.__fetches, [])
  assert.equal($('#app').querySelectorAll('li').length, 2)
  assert.deepEqual(w.__log, ['mounted 2'])
  assert.deepEqual(logs, [])
})

test('init runs again after adoption: browser-only state shows up then', async () => {
  const { html, assets, readAsset } = await build()
  const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset })
  const { w, $ } = await open(out.html, assets, (w) => w.localStorage.setItem('mode', 'dark'))
  assert.deepEqual(w.__events.filter((e) => e.type === 'hydrate').map((e) => e.adopted), [true])
  assert.equal($('#mode').textContent, 'dark')
})

test('HTML that differs from the render is replaced by a browser render', async () => {
  const page = Home.replace('<p id="mode">{{ Prefs.mode }}</p>', '{{#if window.__inBrowser}}<p id="mode">browser</p>{{/if}}')
  const { html, assets, readAsset } = await build(page)
  const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset, warn: true })
  assert.equal(out.rendered, true)
  const { w, $, logs } = await open(out.html, assets, (w) => (w.__inBrowser = true))
  const event = w.__events.find((e) => e.type === 'hydrate')
  assert.equal(event.adopted, false)
  assert.match(event.reason, /expected <p>/)
  assert.ok(logs.some((l) => /rendered again in the browser/.test(l)))
  assert.equal($('#mode').textContent, 'browser')
  assert.equal($('#app').querySelectorAll('section').length, 1)
  $('#inc').click()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal($('#inc').textContent, '3')
})

test('a page without a layout, and one whose layout root is a fragment', async () => {
  const Simple = `
page Simple

state
  n: 1

template
  <p id="n" onclick="{{ n = n + 1 }}">{{ n }}</p>
`
  const Frag = `
component Frag

template
  <header id="top">top</header>
  <main data-tylix-slot="true"></main>
`
  for (const layout of [null, Frag]) {
    const { html, assets, readAsset } = await build(Simple, { props: {}, layout })
    const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset })
    assert.equal(out.rendered, true, String(out.error))
    const { w, $ } = await open(out.html, assets)
    assert.deepEqual(w.__events.filter((e) => e.type === 'hydrate').map((e) => [e.adopted, e.reason]), [[true, undefined]])
    $('#n').click()
    await new Promise((r) => setTimeout(r, 10))
    assert.equal($('#n').textContent, '2')
    if (layout) assert.equal($('#top').textContent, 'top')
  }
})

test('each render has its own context: one visitor never sees another\'s state', async () => {
  const Who = `
page Who

needs Posts

template
  <p id="who">{{ Posts.data.map(p => p.title).join(",") }}</p>
`
  const { html, readAsset } = await build(Who, { props: {}, layout: null })
  const loader = (title, ms) => async () => {
    await new Promise((r) => setTimeout(r, ms))
    return { status: 200, type: 'application/json', body: JSON.stringify([{ id: 1, title }]) }
  }
  const [a, b] = await Promise.all([
    renderPageOnServer({ html, url: '/', load: loader('alice', 30), readAsset }),
    renderPageOnServer({ html, url: '/', load: loader('bob', 5), readAsset }),
  ])
  assert.match(a.html, /<p id="who">alice<\/p>/)
  assert.match(b.html, /<p id="who">bob<\/p>/)
})

test('only GETs of /api/ go out, and at most maxLoads of them', async () => {
  fs.writeFileSync(
    path.join(capsDir, 'Probe.tyx'),
    `capability Probe

state
  results: []

init
  async {
    const a = await useApi("https://example.com/x")
    const b = await useApi("/api/thing", { method: "POST", body: { a: 1 } })
    const c = await useApi("/api/one")
    const d = await useApi("/api/two")
    this.results = [a.status, b.status, c.status, d.status]
  }
`,
  )
  try {
    const page = `
page P

needs Probe

template
  <p id="r">{{ Probe.results.join(",") }}</p>
`
    const { html, readAsset } = await build(page, { props: {}, layout: null })
    const calls = []
    const out = await renderPageOnServer({ html, url: '/', load: apiLoader(calls), readAsset, maxLoads: 1 })
    assert.match(out.html, /<p id="r">400,400,404,429<\/p>/)
    assert.deepEqual(calls, ['/api/one'])
  } finally {
    fs.rmSync(path.join(capsDir, 'Probe.tyx'))
  }
})

test('a redirect, an error or a slow render gives the document back to the browser', async () => {
  const Redirect = `
page R

action
  go() {
    window.location.href = "/login"
    return "x"
  }

template
  <p>{{ go() }}</p>
`
  const Throws = `
page T

needs Posts

template
  <p>{{ Posts.data.length }}</p>
`
  const r = await build(Redirect, { props: {}, layout: null })
  // Template expressions are guarded, so the redirect is what fails it.
  const quiet = { log() {}, info() {}, warn() {}, error() {}, debug() {} }
  const redirected = await renderPageOnServer({ html: r.html, url: '/', load: apiLoader(), readAsset: r.readAsset, logger: quiet })
  assert.equal(redirected.rendered, false)
  assert.equal(redirected.quiet, true)

  const t = await build(Throws, { props: {}, layout: null })
  const missingAsset = await renderPageOnServer({ html: t.html, url: '/', load: apiLoader(), readAsset: () => null })
  assert.equal(missingAsset.rendered, false)
  assert.match(missingAsset.error.message, /missing/)

  const slow = await renderPageOnServer({
    html: t.html,
    url: '/',
    load: () => new Promise((resolve) => setTimeout(() => resolve({ status: 200, type: 'application/json', body: '[]' }), 300)),
    readAsset: t.readAsset,
    timeoutMs: 50,
  })
  assert.equal(slow.rendered, false)
  assert.match(slow.error.message, /longer than 50 ms/)

  const notAPage = await renderPageOnServer({ html: '<!DOCTYPE html><p>hi</p>', url: '/', load: apiLoader(), readAsset: t.readAsset })
  assert.equal(notAPage.rendered, false)
  assert.equal(readPageDocument('<p>hi</p>'), null)
})
