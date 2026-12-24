// Server rendering of .tyx pages and the browser adopting the result
// (runtime/hydrate.js), run end to end: the server render in this process,
// the browser in jsdom.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import jsdom from 'jsdom'
import { renderPageDocumentParts, renderSharedAssets, ASSETS_PATH } from '../renderPageDocument.js'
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

async function build(source = Home, { props = { who: 'Ann' }, layout = Layout, navigationEngine } = {}) {
  const shared = await renderSharedAssets({ components: { Card }, capabilitiesDir: capsDir, navigationEngine })
  const { html, page } = await renderPageDocumentParts(source, { Card }, {
    stylesheets: [],
    capabilitiesDir: capsDir,
    headFile: missing,
    shellFile: missing,
    loadingFile: missing,
    assets: shared,
    layout,
    props,
  })
  const assets = { ...shared, page }
  return { assets, html, readAsset: assetReader(assets) }
}

function apiLoader(calls = []) {
  return async (path) => {
    calls.push(path)
    if (path === '/api/posts') return { status: 200, type: 'application/json', body: JSON.stringify(POSTS) }
    return { status: 404, type: 'application/json', body: '{"error":"Not found"}' }
  }
}

// Every page file rendered so far (named by content, so they never clash).
const pageFiles = new Map()
async function renderPageDocument(...args) {
  const { html, page } = await renderPageDocumentParts(...args)
  if (page) pageFiles.set(ASSETS_PATH + page.file, page.code)
  return html
}

// The shared files and the pages' own files, by URL path.
function assetFiles(assets) {
  const files = new Map([assets.runtime, assets.app, assets.page].filter(Boolean).map((a) => [ASSETS_PATH + a.file, a.code]))
  for (const [url, code] of pageFiles) files.set(url, code)
  return files
}
function assetReader(assets) {
  const files = assetFiles(assets)
  return (src) => files.get(src) ?? null
}

// Loads the document in jsdom. `before(window)` runs before any script.
async function open(html, assets, before = () => {}) {
  const files = assetFiles(assets)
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
  const app = out.html.slice(out.html.indexOf('<div id="app">'), out.html.indexOf('<script type="application/json" id="tylix-ssr">'))
  assert.match(app, /<div class="shell"><nav><button id="bump">0<\/button><\/nav><main data-tylix-slot="true"><section id="home">Hello /)
  assert.match(app, /<p class="ok">loaded 2 on day 1<\/p>/)
  assert.match(app, /<li>One<\/li><li>Two<\/li>/)
  assert.match(app, /<!--\$r--><i>raw<\/i> text<!--\$\/r-->/)
  assert.match(app, /<input id="q" value="hi"><textarea>hi<\/textarea>/)
  assert.match(app, /<linearGradient id="g"><\/linearGradient>/)
  // {{#await}} goes out pending, between raw markers, then streams once
  // its promise settles, after the page's script.
  assert.match(app, /<!--await--><!--\$r:0--><span>wait<\/span><!--\$\/r--><!--\/await-->/)
  const pageScript = out.html.indexOf(' data-tylix-page></script>')
  const piece = out.html.indexOf('<template data-tylix-await="0"><span class="v">5</span></template>')
  assert.ok(piece > pageScript, 'the block streams after the page script')
  assert.match(out.html, /<\/template><script type="application\/json" data-tylix-arrived>\{"blocks":\[\["0",\[\["0","then",5\]\]\]\],"loads":\[\]\}<\/script>\n<\/body>/)
  assert.doesNotMatch(out.html, /tylix-loading-screen/)
  const payload = JSON.parse(out.html.match(/<script type="application\/json" id="tylix-ssr">(.*?)<\/script>/)[1])
  assert.equal(payload.page, 'Home')
  assert.deepEqual(payload.states.Posts.at, { $: 'd', v: 86400000 })
  assert.deepEqual(payload.loads, [['/api/posts', 200, 'application/json', JSON.stringify(POSTS), 1]])
  assert.ok(Array.isArray(payload.order) && payload.order.length % 2 === 0)
})

test('the router navigation engine renders on the server and adopts the same way', async () => {
  const classic = await build(Home, { navigationEngine: 'classic' })
  const router = await build()
  assert.notEqual(router.assets.runtime.file, classic.assets.runtime.file)
  const render = async ({ html, readAsset }) => {
    const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset })
    assert.equal(out.rendered, true, String(out.error))
    return out.html
  }
  const page = await render(router)
  const strip = (doc) => doc.replaceAll(/runtime\.[0-9a-f]{12}\.js/g, 'runtime.js')
  assert.equal(strip(page), strip(await render(classic)))
  const { w, logs } = await open(page, router.assets)
  assert.equal(w.__events.find((e) => e.type === 'hydrate').adopted, true)
  assert.equal(typeof w.router.navigate, 'function')
  assert.deepEqual(logs, [])
})

test('streaming: the head goes out before the render, with preload hints for the shared scripts, then the page, then {{#await}} blocks', async () => {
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
    onPart: (text, resumeAt) => events.push({ text, resumeAt }),
  })
  assert.equal(out.rendered, true, String(out.error))
  // The head before the shared scripts are read or the API is called.
  const parts = events.filter((e) => typeof e === 'object')
  assert.equal(events[0], parts[0])
  const { text: head, resumeAt } = parts[0]
  assert.ok(head.includes('<head>') && head.includes('<body>'))
  assert.ok(!head.includes('tylix-loading-screen') && !head.includes('<div id="app">'))
  assert.ok(html.slice(resumeAt).startsWith('<div id="tylix-loading-screen"'))
  for (const file of [assets.runtime.file, assets.app.file]) {
    assert.ok(head.includes(`<link rel="preload" href="${ASSETS_PATH}${file}" as="script">`), file)
  }
  assert.deepEqual(documentHead(html), { head, resumeAt })
  // Then the page, up to its script, then the {{#await}} block; the rest is
  // what follows the page's script. The whole is what a render without
  // streaming gives.
  assert.equal(parts.length, 3)
  assert.ok(parts[1].text.startsWith('<div id="app"><div class="shell">'))
  assert.ok(parts[1].text.endsWith('</script>'))
  assert.equal(parts[1].resumeAt, parts[2].resumeAt)
  assert.ok(html.slice(0, parts[1].resumeAt).endsWith('</script>'))
  assert.ok(parts[2].text.includes('<template data-tylix-await="0">'))
  assert.equal(out.rest, html.slice(parts[1].resumeAt))
  assert.equal(out.html, parts.map((p) => p.text).join('') + out.rest)
  const whole = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset })
  assert.equal(whole.html, out.html)
  assert.equal(whole.rest, undefined)
})

test('streaming: a failed render continues with the original document after the head', async () => {
  const { html } = await build()
  let head = null
  const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset: () => null, onPart: (h) => (head = h) })
  assert.equal(out.rendered, false)
  const { resumeAt } = documentHead(html)
  assert.equal(out.rest, html.slice(resumeAt))
  assert.ok(out.rest.startsWith('<div id="tylix-loading-screen"') && out.rest.includes('<div id="app"></div>'))
  // The head is the original's start plus hints only.
  assert.equal(head.replace(/<link rel="preload" [^>]+>\n {2}/g, '') + out.rest, html)

  // Not a page document: no head, nothing streamed.
  let called = false
  const notAPage = await renderPageOnServer({ html: '<p>hi</p>', url: '/', load: apiLoader(), readAsset: () => null, onPart: () => (called = true) })
  assert.equal(called, false)
  assert.equal(notAPage.rest, undefined)
})

test('{{#await}} blocks stream in and the browser starts from their results', async () => {
  const Stream = `
page Stream

needs Posts

state
  label: "x"

action
  slow() {
    return useApi("/api/slow")
  }
  fails() {
    return Promise.reject(new Error("bad"))
  }
  later() {
    return new Promise(r => setTimeout(() => r("late"), 400))
  }

template
  <section id="s"><p id="count">{{ Posts.data.length }}</p>{{#await slow()}}<i class="wait">wait</i>{{#then r}}<b class="got">{{ r.data.n }}</b>{{#each x in r.data.items}}<em>{{ x }}</em>{{/each}}{{#await fails()}}<u>pending</u>{{#then v}}<u>no</u>{{#catch e}}<span class="err">{{ e.message }}</span>{{/await}}{{/await}}<p id="label">{{ label }}</p>{{#await later()}}<i class="slow">slow</i>{{#then v}}<i class="slow">{{ v }}</i>{{/await}}</section>
`
  const { html, assets, readAsset } = await build(Stream, { props: {}, layout: null })
  const calls = []
  const load = async (path) => {
    calls.push(path)
    if (path === '/api/slow') {
      await new Promise((r) => setTimeout(r, 50))
      return { status: 200, type: 'application/json', body: JSON.stringify({ n: 7, items: ['a', 'b'] }) }
    }
    return apiLoader()(path)
  }
  const parts = []
  const started = Date.now()
  const out = await renderPageOnServer({ html, url: '/', load, readAsset, timeoutMs: 300, onPart: (text) => parts.push({ text, at: Date.now() - started }) })
  assert.equal(out.rendered, true, String(out.error))
  // Head, page (with both blocks pending), then the first block once its
  // API call is in; the 400 ms one runs past the time and stays pending.
  assert.equal(parts.length, 3)
  assert.match(parts[1].text, /<!--\$r:0--><i class="wait">wait<\/i><!--\$\/r-->/)
  assert.match(parts[1].text, /<!--\$r:1--><i class="slow">slow<\/i><!--\$\/r-->/)
  assert.match(parts[2].text, /<template data-tylix-await="0"><b class="got">7<\/b><!--each--><em>a<\/em><em>b<\/em><!--\/each--><!--await--><span class="err">bad<\/span><!--\/await--><\/template>/)
  assert.doesNotMatch(out.html, /data-tylix-await="1"/)
  assert.ok(parts[2].at < 250, `the block streamed at ${parts[2].at} ms`)
  const data = JSON.parse(parts[2].text.match(/data-tylix-arrived>(.*)<\/script>/)[1])
  assert.deepEqual(data.blocks[0][1].map(([id, phase]) => [id, phase]), [
    ['0', 'then'],
    ['0.0', 'catch'],
  ])
  assert.deepEqual(data.blocks[0][1][1][2], { $: 'e', v: ['Error', 'bad'] })
  assert.deepEqual(data.loads.map((l) => [l[0], l[4]]), [['/api/slow', 1]])

  // The browser: the page is adopted, the block shows the server's result
  // from the start and never shows "wait", and nothing is fetched again.
  const { w, $, logs } = await open(out.html, assets, (win) => {
    win.__seen = []
    new win.MutationObserver(() => {
      const s = win.document.querySelector('#s')
      if (s) win.__seen.push(s.textContent)
    }).observe(win.document, { childList: true, subtree: true, characterData: true })
  })
  const hydrate = w.__events.find((e) => e.type === 'hydrate')
  assert.equal(hydrate.adopted, true, hydrate.reason)
  assert.equal($('.got').textContent, '7')
  assert.equal($('.err').textContent, 'bad')
  assert.equal($('#count').textContent, '2')
  // "wait" until the piece came in (the parser got there first), then
  // never again, and the block inside never shows its pending branch.
  const swapped = w.__seen.findIndex((t) => t.includes('7ab'))
  assert.ok(swapped >= 0, w.__seen.join(' | '))
  assert.ok(!w.__seen.slice(swapped).some((t) => t.includes('wait') || t.includes('pending')), w.__seen.join(' | '))
  assert.deepEqual(w.__fetches, [])
  assert.equal(w.document.querySelector('template'), null)
  // The late block finishes in the browser.
  await until(() => $('.slow').textContent === 'late')
  assert.deepEqual(logs.filter((l) => !l.includes('rejected')), [])
})

test('a lazy component: the server renders it, the browser adopts it once it is seen', async () => {
  const Islands = `
page Isl

state
  n: 1

template
  <section id="top"><p id="before">{{ n }}</p><Card lazy title="lazy {{ n }}"><b class="slot">slot {{ n }}</b>{{#await Promise.resolve(3)}}<i class="v">wait</i>{{#then v}}<i class="v">{{ v }}</i>{{/await}}</Card><p id="after">{{ n }}</p><button id="inc" onclick="{{ n = n + 1 }}">+</button>{{#await Promise.resolve(4)}}<i class="w">wait</i>{{#then v}}<i class="w">{{ v }}</i>{{/await}}</section>
`
  const { html, assets, readAsset } = await build(Islands, { props: {}, layout: null })
  const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset })
  assert.equal(out.rendered, true, String(out.error))
  // Its nodes go between their own markers, with their own order; the
  // {{#await}} inside it has an id of its own ("i0:0") and streams.
  assert.match(out.html, /<!--lazy--><!--\$i:0--><div class="card"><h3>lazy 1<\/h3>/)
  assert.match(out.html, /<!--\$r:i0:0--><i class="v">wait<\/i><!--\$\/r-->/)
  assert.match(out.html, /<!--\$\/i--><!--\/lazy--><p id="after">1<\/p>/)
  assert.match(out.html, /<template data-tylix-await="i0:0"><i class="v">3<\/i><\/template>/)
  assert.match(out.html, /<template data-tylix-await="0"><i class="w">4<\/i><\/template>/)
  const payload = JSON.parse(out.html.match(/<script type="application\/json" id="tylix-ssr">(.*?)<\/script>/)[1])
  assert.deepEqual(Object.keys(payload.islands), ['0'])

  const { w, $, logs } = await open(out.html, assets, (win) => {
    win.__observers = []
    win.IntersectionObserver = class {
      constructor(callback) {
        this.callback = callback
        this.targets = new Set()
        win.__observers.push(this)
      }
      observe(t) {
        this.targets.add(t)
      }
      unobserve(t) {
        this.targets.delete(t)
      }
      disconnect() {}
    }
    win.__see = () => {
      for (const io of win.__observers) io.callback([...io.targets].map((target) => ({ target, isIntersecting: true })))
    }
  })
  const tick = () => new Promise((r) => setTimeout(r, 10))
  const hydrate = w.__events.find((e) => e.type === 'hydrate')
  assert.equal(hydrate.adopted, true, hydrate.reason)
  // The page is live; the island isn't yet, but shows the server's HTML
  // (with its streamed block) and is watched.
  const serverH3 = $('.card h3')
  assert.equal(serverH3, w.__server.h3)
  assert.equal($('.v').textContent, '3')
  assert.equal($('.w').textContent, '4')
  $('.toggle').dispatchEvent(new w.MouseEvent('click', { bubbles: true }))
  await tick()
  assert.equal($('.toggle').textContent, 'open', 'not live before it is seen')
  assert.ok(w.__observers[0].targets.has($('.card')))

  w.__see()
  await tick()
  const island = w.__events.find((e) => e.type === 'island')
  assert.equal(island && island.adopted, true, island && island.reason)
  assert.equal($('.card h3'), serverH3, 'the server node is kept')
  assert.equal($('.v').textContent, '3')
  $('.toggle').dispatchEvent(new w.MouseEvent('click', { bubbles: true }))
  await tick()
  assert.equal($('.toggle').textContent, 'close')
  $('#inc').dispatchEvent(new w.MouseEvent('click', { bubbles: true }))
  await tick()
  assert.equal(serverH3.textContent, 'lazy 2')
  assert.equal($('.slot').textContent, 'slot 2')
  assert.equal($('#after').textContent, '2')
  assert.equal(w.document.querySelector('#app').innerHTML.includes('$i'), false, 'its markers are gone')
  assert.deepEqual(logs, [])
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

test('what was typed before the scripts ran stays: adopted, rendered again, and in a lazy component', async () => {
  const Form = `
page Form

state
  email: ""
  bio: "old"
  terms: false
  plan: "a"
  code: ""

template
  <section id="form">
    {{#if window.__inBrowser}}<p>browser</p>{{/if}}
    <input id="email" value="{{ email }}" oninput="{{ email = event.target.value }}" />
    <textarea id="bio" bind:value="{{ bio }}"></textarea>
    <input id="terms" type="checkbox" checked="{{ terms }}" onclick="{{ terms = !terms }}" />
    <select id="plan" onchange="{{ plan = event.target.value }}"><option value="a">A</option><option value="b">B</option></select>
    <Card lazy title="x"><input id="code" value="{{ code }}" oninput="{{ code = event.target.value }}" /></Card>
    <p id="state">{{ email }}|{{ bio }}|{{ terms }}|{{ plan }}|{{ code }}</p>
  </section>
`
  for (const again of [false, true]) {
    const { html, assets, readAsset } = await build(Form, { props: {}, layout: null })
    const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset })
    assert.equal(out.rendered, true, String(out.error))
    const { w, $, logs } = await open(out.html, assets, (win) => {
      if (again) win.__inBrowser = true
      win.document.addEventListener('DOMContentLoaded', () => {
        const field = (id) => win.document.getElementById(id)
        field('email').value = 'ada@example.com'
        field('bio').value = 'new'
        field('terms').checked = true
        field('plan').value = 'b'
        field('code').value = '123'
      })
    })
    const taken = w.__events.find((e) => e.type === 'hydrate')
    assert.equal(taken.adopted, !again, taken.reason)
    assert.equal($('#state').textContent, 'ada@example.com|new|true|b|123')
    assert.deepEqual([$('#email').value, $('#bio').value, $('#terms').checked, $('#plan').value, $('#code').value], ['ada@example.com', 'new', true, 'b', '123'])
    assert.deepEqual(logs, [])
  }
})

test('cloned templates: the browser adopts tables, selects, pre and text around blocks', async () => {
  const page = `
page Cloned

needs Posts

state
  picked: "2"
  on: true
  n: 1

template
  <section id="cloned" class="c">
    <table class="t"><thead><tr><th>Title</th></tr></thead><tbody>{{#each p in Posts.data key p.id}}<tr class="row"><td>{{ p.title }}</td><td>#{{ p.id }}</td></tr>{{/each}}</tbody></table>
    <select id="pick" bind:value="{{ picked }}"><option value="0">none</option>{{#each p in Posts.data key p.id}}<option value="{{ p.id }}">{{ p.title }}</option>{{/each}}</select>
    <pre id="code">
first line
  second</pre>
    <p id="runs">a {{ n }}{{#if on}}<b>mid</b>{{/if}}b {{ n }}<i>x</i> c</p>
    <button id="more" onclick="{{ n = n + 1 }}">more</button>
  </section>
`
  const { html, assets, readAsset } = await build(page, { props: {}, layout: null })
  assert.match(html + assets.app.code, /__tylixClone\(/)
  const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset })
  assert.equal(out.rendered, true, String(out.error))
  const { w, $, logs } = await open(out.html, assets, (w) => {
    w.document.addEventListener('DOMContentLoaded', () => {
      w.__cloned = { row: w.document.querySelector('tr.row'), pre: w.document.querySelector('#code'), b: w.document.querySelector('#runs b') }
    })
  })
  assert.deepEqual(w.__events.filter((e) => e.type === 'hydrate').map((e) => [e.adopted, e.reason]), [[true, undefined]])
  assert.equal(w.__cloned.row, $('tr.row'))
  assert.equal(w.__cloned.pre, $('#code'))
  assert.equal(w.__cloned.b, $('#runs b'))
  assert.equal($('tbody').children.length, 2)
  assert.equal($('#pick').value, '2')
  assert.equal($('#code').textContent, '\nfirst line\n  second')
  assert.equal($('#runs').textContent, 'a 1midb 1x c')
  $('#more').click()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal($('#runs').textContent, 'a 2midb 2x c')
  assert.deepEqual(logs, [])
})

test('style scoped: the browser adopts the server nodes with their scope attributes', async () => {
  const Pill = `
component Pill

state
  on: false

template
  <span class="pill"><button class="flip" onclick="{{ on = !on }}">{{ on ? "on" : "off" }}</button><slot /></span>

style scoped
  .pill button { color: red }
`
  const page = `
page Scoped

template
  <main id="scoped"><h1>title</h1><Pill><em>passed</em></Pill></main>

style scoped
  h1, em { color: blue }
`
  const shared = await renderSharedAssets({ components: { Pill }, capabilitiesDir: capsDir })
  const parts = await renderPageDocumentParts(page, { Pill }, {
    stylesheets: [], capabilitiesDir: capsDir, headFile: missing, shellFile: missing, loadingFile: missing, assets: shared, layout: null, props: {},
  })
  const html = parts.html
  const assets = { ...shared, page: parts.page }
  const readAsset = assetReader(assets)
  const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset })
  assert.equal(out.rendered, true, String(out.error))
  assert.match(out.html, /<main id="scoped" data-t-[0-9a-f]{8}><h1 data-t-[0-9a-f]{8}>title<\/h1><span class="pill" data-t-/)
  const { w, $, logs } = await open(out.html, assets, (w) => {
    w.document.addEventListener('DOMContentLoaded', () => {
      w.__kept = { em: w.document.querySelector('em'), button: w.document.querySelector('.flip') }
    })
  })
  assert.deepEqual(w.__events.filter((e) => e.type === 'hydrate').map((e) => [e.adopted, e.reason]), [[true, undefined]])
  assert.equal(w.__kept.em, $('em'))
  assert.equal(w.__kept.button, $('.flip'))
  const scopeOf = (el) => [...el.attributes].find((a) => a.name.startsWith('data-t-')).name
  assert.equal(scopeOf($('em')), scopeOf($('h1')))
  assert.notEqual(scopeOf($('.flip')), scopeOf($('h1')))
  $('.flip').click()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal($('.flip').textContent, 'on')
  assert.deepEqual(logs, [])
})

test('watch: nothing fires on the server or while the browser takes the page over', async () => {
  const page = `
page Watched

needs Posts

state
  n: 0
  changes: 0

watch
  Posts.data(value, old) {
    this.changes = this.changes + 1
    window.__log.push("posts " + old.length + ">" + value.length)
  }
  n(value) {
    this.changes = this.changes + 1
    window.__log.push("n " + value)
  }

action
  more() {
    this.n = this.n + 1
    Posts.data = [...Posts.data, { id: 3, title: "Three" }]
  }

template
  <main id="watched"><p id="changes">{{ changes }}</p><button id="more" onclick="{{ more }}">more</button></main>
`
  const { html, assets, readAsset } = await build(page, { props: {}, layout: null })
  const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset })
  assert.equal(out.rendered, true, String(out.error))
  assert.match(out.html, /<p id="changes">0<\/p>/)
  const { w, $, logs } = await open(out.html, assets)
  assert.deepEqual(w.__events.filter((e) => e.type === 'hydrate').map((e) => e.adopted), [true])
  // Posts.init ran again in the browser, before the watch started.
  assert.deepEqual([...w.__log], [])
  assert.equal($('#changes').textContent, '0')
  $('#more').click()
  await new Promise((r) => setTimeout(r, 10))
  // One update, so each watch runs once, in the order they are written.
  assert.deepEqual([...w.__log], ['posts 2>3', 'n 1'])
  assert.equal($('#changes').textContent, '2')
  assert.deepEqual(logs, [])
})

test('snippets: the browser adopts what they built, in rows, a slot and with live arguments', async () => {
  const page = `
page Snippets

needs Posts

state
  n: 1

template
  {{#snippet row(p, mark)}}<li class="row">{{ p.title }}{{ mark }}</li>{{/snippet}}
  {{#snippet title()}}<h1>Posts</h1>{{/snippet}}
  <main id="snippets">
    {{@render title()}}
    <ul>{{#each p in Posts.data key p.id}}{{@render row(p, n)}}{{/each}}</ul>
    <Card title="card">{{@render row({ title: "in card" }, "")}}</Card>
    <button id="bump" onclick="{{ n = n + 1 }}">bump</button>
  </main>
`
  const { html, assets, readAsset } = await build(page, { props: {}, layout: null })
  const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset })
  assert.equal(out.rendered, true, String(out.error))
  assert.match(out.html, /<h1>Posts<\/h1>/)
  assert.match(out.html, /<li class="row">One1<\/li>/)
  const { w, $, logs } = await open(out.html, assets, (w) => {
    w.document.addEventListener('DOMContentLoaded', () => {
      w.__kept = { h1: w.document.querySelector('h1'), li: w.document.querySelector('li.row') }
    })
  })
  assert.deepEqual(w.__events.filter((e) => e.type === 'hydrate').map((e) => [e.adopted, e.reason]), [[true, undefined]])
  assert.equal(w.__kept.h1, $('h1'))
  assert.equal(w.__kept.li, $('li.row'))
  assert.deepEqual([...$('#app').querySelectorAll('li.row')].map((li) => li.textContent), ['One1', 'Two1', 'in card'])
  $('#bump').click()
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual([...$('#app').querySelectorAll('li.row')].map((li) => li.textContent), ['One2', 'Two2', 'in card'])
  assert.deepEqual(logs, [])
})

test('provide / inject: the server and the browser find the same provider, lazy islands included', async () => {
  const Tabs = `
component Tabs

state
  active: "b"

provide
  tabs: this

template
  <div class="tabs"><slot /></div>
`
  const Tab = `
component Tab

props
  name: string

inject
  tabs

template
  <button class="{{ tabs.active === name ? 'on' : 'off' }}" onclick="{{ tabs.active = name }}">{{ name }}</button>
`
  const page = `
page Context

template
  <main id="context"><Tabs><Tab name="a" /><Tab name="b" /><Tab lazy name="c" /></Tabs></main>
`
  const components = { Tabs, Tab }
  const assets = await renderSharedAssets({ components, capabilitiesDir: capsDir })
  const html = await renderPageDocument(page, components, {
    stylesheets: [], capabilitiesDir: capsDir, headFile: missing, shellFile: missing, loadingFile: missing, assets, layout: null, props: {},
  })
  const readAsset = assetReader(assets)
  const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset })
  assert.equal(out.rendered, true, String(out.error))
  assert.match(out.html, /<button class="off">a<\/button><button class="on">b<\/button><!--lazy--><!--\$i:0--><button class="off">c<\/button>/)
  const { w, $, logs } = await open(out.html, assets, (w) => {
    w.document.addEventListener('DOMContentLoaded', () => {
      w.__kept = w.document.querySelector('.tabs button')
    })
  })
  assert.deepEqual(w.__events.filter((e) => e.type === 'hydrate').map((e) => e.adopted), [true])
  assert.equal(w.__kept, $('.tabs button'))
  const buttons = () => [...$('#app').querySelectorAll('.tabs button')].map((b) => `${b.textContent}:${b.className}`)
  $('.tabs button').click()
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(buttons(), ['a:on', 'b:off', 'c:off'])
  // The lazy tab (adopted at once here: jsdom has no IntersectionObserver)
  // finds Tabs too.
  const c = [...$('#app').querySelectorAll('.tabs button')].find((b) => b.textContent === 'c')
  c.click()
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(buttons(), ['a:off', 'b:off', 'c:on'])
  assert.deepEqual(logs, [])
})

test('{{#try}}: a block that failed on the server starts from its catch content in the browser', async () => {
  const Chart = `
component Chart

props
  data: any

state
  total: this.data.reduce((a, b) => a + b, 0)

template
  <p class="total"><b>{{ total }}</b></p>
`
  const page = `
page Tried

state
  stats: null
  ok: [3]

action
  fix(retry) {
    this.stats = [1, 2]
    retry()
  }

template
  <main id="tried">
    {{#try}}<Chart data="{{ ok }}" />{{#catch}}<p>never</p>{{/try}}
    {{#try}}<div class="before"><Chart data="{{ stats }}" /></div>{{#catch error, retry}}<p id="failed">failed: {{ error.name }}</p><button id="retry" onclick="{{ fix(retry) }}">retry</button>{{/try}}
    <p id="after">after</p>
  </main>
`
  const components = { Chart }
  const assets = await renderSharedAssets({ components, capabilitiesDir: capsDir })
  const html = await renderPageDocument(page, components, {
    stylesheets: [], capabilitiesDir: capsDir, headFile: missing, shellFile: missing, loadingFile: missing, assets, layout: null, props: {},
  })
  const readAsset = assetReader(assets)
  const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset })
  assert.equal(out.rendered, true, String(out.error))
  assert.match(out.html, /<p class="total"><b>3<\/b><\/p>/)
  assert.match(out.html, /<p id="failed">failed: TypeError<\/p>/)
  assert.ok(!out.html.includes('class="before"'))
  assert.match(out.html, /"failed":\{"t1":\{"name":"TypeError","message":"[^"]*reduce/)
  const { w, $, logs } = await open(out.html, assets, (w) => {
    w.document.addEventListener('DOMContentLoaded', () => {
      w.__kept = { failed: w.document.querySelector('#failed'), after: w.document.querySelector('#after'), total: w.document.querySelector('.total') }
    })
  })
  assert.deepEqual(w.__events.filter((e) => e.type === 'hydrate').map((e) => [e.adopted, e.reason]), [[true, undefined]])
  assert.equal(w.__kept.failed, $('#failed'))
  assert.equal(w.__kept.after, $('#after'))
  assert.equal(w.__kept.total, $('.total'))
  // The content never ran in the browser: nothing was logged there.
  assert.deepEqual(logs, [])
  $('#retry').click()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal($('.before .total').textContent, '3')
  assert.equal($('#failed'), null)
})

test('virtual lists, transitions and forms: the browser adopts what the server rendered', async () => {
  const page = `
page Mixed

state
  rows: Array.from({ length: 500 }, (_, i) => ({ id: i, name: "row " + i }))
  open: true

form login
  email = "ada@": required, isEmail

template
  <div id="scroll" style="height: 200px; overflow-y: auto">
    <table><tbody>{{#each r, i in rows key r.id virtual 25}}<tr><td>{{ i }} {{ r.name }}</td></tr>{{/each}}</tbody></table>
  </div>
  {{#if open}}<p id="note" transition:fade>note</p>{{/if}}
  <input id="email" bind:value="{{ login.email }}" />
  <p id="valid">{{ login.valid ? "ok" : "no" }}</p>
`
  const assets = await renderSharedAssets({ components: {}, capabilitiesDir: capsDir })
  const html = await renderPageDocument(page, {}, {
    stylesheets: [], capabilitiesDir: capsDir, headFile: missing, shellFile: missing, loadingFile: missing, assets, layout: null, props: {},
  })
  const readAsset = assetReader(assets)
  const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset })
  assert.equal(out.rendered, true, String(out.error))
  const first = Math.ceil(1000 / 25) + 5
  assert.equal((out.html.match(/<td>\d+ row \d+<\/td>/g) ?? []).length, first, 'the first screenful of rows')
  assert.match(out.html, new RegExp(`<tr aria-hidden="true" style="height: ${(500 - first) * 25}px;?"><td colspan="1000"`))
  assert.match(out.html, /<input id="email"[^>]*value="ada@"/)
  const { w, $, logs } = await open(out.html, assets, (w) => {
    w.document.addEventListener('DOMContentLoaded', () => {
      w.__kept = { td: w.document.querySelector('tbody td:not([colspan])'), note: w.document.querySelector('#note') }
    })
  })
  assert.deepEqual(w.__events.filter((e) => e.type === 'hydrate').map((e) => [e.adopted, e.reason]), [[true, undefined]])
  assert.equal(w.__kept.td, $('tbody td:not([colspan])'))
  assert.equal(w.__kept.td.textContent, '0 row 0')
  assert.equal(w.__kept.note, $('#note'))
  assert.equal($('#valid').textContent, 'no')
  $('#email').value = 'ada@example.com'
  $('#email').dispatchEvent(new w.Event('input'))
  assert.equal($('#valid').textContent, 'ok')
  assert.deepEqual(logs, [])
})

test('a measured virtual list: the server renders the guessed first rows, the browser adopts them', async () => {
  const page = `
page Measured

state
  messages: Array.from({ length: 300 }, (_, i) => ({ id: i, text: "message " + i }))

template
  <div id="scroll" style="height: 200px; overflow-y: auto">
    {{#each m in messages key m.id virtual}}<p>{{ m.text }}</p>{{/each}}
  </div>
`
  const assets = await renderSharedAssets({ components: {}, capabilitiesDir: capsDir })
  const html = await renderPageDocument(page, {}, {
    stylesheets: [], capabilitiesDir: capsDir, headFile: missing, shellFile: missing, loadingFile: missing, assets, layout: null, props: {},
  })
  const readAsset = assetReader(assets)
  const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset })
  assert.equal(out.rendered, true, String(out.error))
  // ~1,000 px at the 40 px guess, 5 more; the rest guessed at 40 px.
  assert.equal((out.html.match(/<p>message \d+<\/p>/g) ?? []).length, 30)
  assert.match(out.html, new RegExp(`<div aria-hidden="true" style="height: ${(300 - 30) * 40}px;?"></div>`))
  const { w, $, logs } = await open(out.html, assets, (w) => {
    w.document.addEventListener('DOMContentLoaded', () => {
      w.__kept = w.document.querySelector('#scroll p')
    })
  })
  assert.deepEqual(w.__events.filter((e) => e.type === 'hydrate').map((e) => [e.adopted, e.reason]), [[true, undefined]])
  assert.equal(w.__kept, $('#scroll p'))
  assert.deepEqual(logs, [])
})

test('refs, actions and {{#key}}: actions run only in the browser, after adoption', async () => {
  const page = `
page Refs

state
  box: null
  id: 1

action
  mark(el, value) {
    el.setAttribute("data-marked", String(value))
    window.__log.push("mark " + value + " " + (typeof document.__count))
    return () => window.__log.push("unmark " + value)
  }

onMount {
  window.__log.push("ref " + (box ? box.id : "none"))
}

template
  <div id="box" bind:this="{{ box }}" use:mark="{{ id }}">box</div>
  {{#key id}}<p id="keyed">{{ id }}</p>{{/key}}
  <button id="next" onclick="{{ id = id + 1 }}">next</button>
`
  const assets = await renderSharedAssets({ components: {}, capabilitiesDir: capsDir })
  const html = await renderPageDocument(page, {}, {
    stylesheets: [], capabilitiesDir: capsDir, headFile: missing, shellFile: missing, loadingFile: missing, assets, layout: null, props: {},
  })
  const readAsset = assetReader(assets)
  const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset })
  assert.equal(out.rendered, true, String(out.error))
  assert.match(out.html, /<div id="box">box<\/div>/, 'actions never run on the server')
  assert.match(out.html, /<p id="keyed">1<\/p>/)
  const { w, $, logs } = await open(out.html, assets, (w) => {
    w.__log = []
    w.document.addEventListener('DOMContentLoaded', () => {
      w.__kept = { box: w.document.querySelector('#box'), keyed: w.document.querySelector('#keyed') }
    })
  })
  assert.deepEqual(w.__events.filter((e) => e.type === 'hydrate').map((e) => [e.adopted, e.reason]), [[true, undefined]])
  assert.equal(w.__kept.box, $('#box'))
  assert.equal(w.__kept.keyed, $('#keyed'))
  assert.equal($('#box').getAttribute('data-marked'), '1')
  assert.ok(w.__log.includes('ref box'), w.__log.join(', '))
  $('#next').click()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal($('#box').getAttribute('data-marked'), '2')
  assert.notEqual($('#keyed'), w.__kept.keyed, 'the keyed content was built again')
  assert.equal($('#keyed').textContent, '2')
  assert.deepEqual(w.__log.filter((l) => /mark/.test(l)).map((l) => l.split(' ').slice(0, 2).join(' ')), ['mark 1', 'unmark 1', 'mark 2'])
  assert.deepEqual(logs, [])
})

test('load: the server renders with the data, the browser adopts it without fetching, then follows the URL', async () => {
  const page = `
page Loads

state
  which: "posts"

load
  posts: GET "/api/posts"
  other: GET \`/api/\${this.which}?from=page\`
  nothing: GET null

template
  <ul>{{#each p in posts.data key p.id}}<li>{{ p.title }}</li>{{/each}}</ul>
  <p id="other">{{ other.status }} {{ other.loading }} {{ other.data.length }}</p>
  <p id="nothing">{{ nothing.loading }} {{ nothing.data }}</p>
  <Count />
  <button id="switch" onclick="{{ which = 'missing' }}">switch</button>
`
  const Count = `component Count

load
  posts: "/api/posts"

template
  <b id="count">{{ posts.loading ? "loading" : posts.data.length }}</b>
`
  const assets = await renderSharedAssets({ components: { Count }, capabilitiesDir: capsDir })
  const html = await renderPageDocument(page, { Count }, {
    stylesheets: [], capabilitiesDir: capsDir, headFile: missing, shellFile: missing, loadingFile: missing, assets, layout: null, props: {},
  })
  const readAsset = assetReader(assets)
  const calls = []
  const loader = apiLoader(calls)
  const out = await renderPageOnServer({
    html,
    url: '/',
    load: (path) => (path === '/api/posts?from=page' ? loader('/api/posts') : loader(path)),
    readAsset,
  })
  assert.equal(out.rendered, true, String(out.error))
  assert.match(out.html, /<li>One<\/li><li>Two<\/li>/, 'the page waited for its load')
  assert.match(out.html, /<p id="other">200 false 2<\/p>/)
  assert.match(out.html, /<p id="nothing">false <\/p>/, 'a null URL loads nothing')
  assert.match(out.html, /<b id="count">2<\/b>/, 'the component rendered from the first pass')
  const { w, $, logs } = await open(out.html, assets, (w) => {
    w.document.addEventListener('DOMContentLoaded', () => {
      w.__kept = { li: w.document.querySelector('li'), count: w.document.querySelector('#count') }
    })
  })
  assert.deepEqual(w.__events.filter((e) => e.type === 'hydrate').map((e) => [e.adopted, e.reason]), [[true, undefined]])
  assert.equal(w.__kept.li, $('li'))
  assert.equal($('#count').textContent, '2')
  assert.deepEqual(w.__fetches, [], 'nothing fetched again')
  // A change of what the URL reads loads it again.
  $('#switch').click()
  await until(() => w.__fetches.length === 1)
  assert.match(w.__fetches[0], /\/api\/missing\?from=page$/)
  await until(() => $('#other').textContent === '200 false 1')
  assert.deepEqual(logs, [])
})

test('persist: the browser adopts the server render, then reads the saved value back and loads again', async () => {
  const page = `
page Filtered

state
  filter: "all" persist

load
  posts: \`/api/posts?f=\${this.filter}\`

template
  <p id="filter">{{ filter }}</p>
  <ul>{{#each p in posts.data key p.id}}<li>{{ p.title }}</li>{{/each}}</ul>
`
  const assets = await renderSharedAssets({ components: {}, capabilitiesDir: capsDir })
  const html = await renderPageDocument(page, {}, {
    stylesheets: [], capabilitiesDir: capsDir, headFile: missing, shellFile: missing, loadingFile: missing, assets, layout: null, props: {},
  })
  const readAsset = assetReader(assets)
  const loader = apiLoader()
  const out = await renderPageOnServer({ html, url: '/', load: (path) => loader(path.split('?')[0]), readAsset })
  assert.equal(out.rendered, true, String(out.error))
  assert.match(out.html, /<p id="filter">all<\/p>/, 'the server renders the initial value')
  const { w, $, logs } = await open(out.html, assets, (w) => {
    w.localStorage.setItem('tylix:Filtered.filter', '"mine"')
    w.document.addEventListener('DOMContentLoaded', () => (w.__kept = w.document.querySelector('#filter')))
  })
  assert.deepEqual(w.__events.filter((e) => e.type === 'hydrate').map((e) => e.adopted), [true], 'no mismatch')
  assert.equal($('#filter'), w.__kept)
  await until(() => $('#filter').textContent === 'mine')
  await until(() => w.__fetches.length === 1)
  assert.match(w.__fetches[0], /\/api\/posts\?f=mine$/)
  await until(() => $('li') && $('li').textContent === 'From the network')
  assert.equal(w.localStorage.getItem('tylix:Filtered.filter'), '"mine"')
  assert.deepEqual(logs, [])
})

test('load stream: the page goes out loading, the answer follows it, and the browser uses it without fetching', async () => {
  const page = `
page Feed

load
  posts: "/api/posts" stream
  now: "/api/now"

template
  <p id="now">{{ now.status }}</p>
  {{#if posts.loading}}<i id="wait">loading</i>{{#else}}<ul>{{#each p in posts.data key p.id}}<li>{{ p.title }}</li>{{/each}}</ul>{{/if}}
`
  const assets = await renderSharedAssets({ components: {}, capabilitiesDir: capsDir })
  const html = await renderPageDocument(page, {}, {
    stylesheets: [], capabilitiesDir: capsDir, headFile: missing, shellFile: missing, loadingFile: missing, assets, layout: null, props: {},
  })
  const readAsset = assetReader(assets)
  const loader = apiLoader()
  const calls = []
  const load = async (path) => {
    calls.push(path)
    if (path === '/api/posts') await new Promise((r) => setTimeout(r, 300))
    return path === '/api/now' ? { status: 200, type: 'application/json', body: '1' } : loader(path)
  }
  const parts = []
  const started = Date.now()
  const out = await renderPageOnServer({ html, url: '/', load, readAsset, onPart: (text) => parts.push({ text, at: Date.now() - started }) })
  assert.equal(out.rendered, true, String(out.error))
  assert.deepEqual(calls.sort(), ['/api/now', '/api/posts'], 'loaded once, in the second pass')
  const pagePart = parts.find((p) => p.text.includes('<div id="app">'))
  assert.match(pagePart.text, /<i id="wait">loading<\/i>/)
  assert.ok(pagePart.at < 250, `the page did not wait for it (${pagePart.at} ms)`)
  const last = parts.at(-1)
  assert.match(last.text, /data-tylix-arrived>\{"blocks":\[\],"loads":\[\["\/api\/posts",200/)
  const { w, $, logs } = await open(out.html, assets)
  assert.deepEqual(w.__events.filter((e) => e.type === 'hydrate').map((e) => e.adopted), [true], 'no mismatch')
  await until(() => $('li'))
  assert.equal($('ul').textContent, 'OneTwo')
  assert.deepEqual(w.__fetches, [], 'the streamed answer, not the network')
  assert.deepEqual(logs, [])
})

test('portal: the server sends only its anchor; the browser adopts the page and builds the content in the target', async () => {
  const page = `
page Toasts

state
  n: 1

template
  <main id="toasts"><p id="n">{{ n }}</p><Portal to="body"><div class="toast" onclick="{{ n++ }}">toast {{ n }}</div></Portal><p>after</p></main>
`
  const assets = await renderSharedAssets({ components: {}, capabilitiesDir: capsDir })
  const html = await renderPageDocument(page, {}, {
    stylesheets: [], capabilitiesDir: capsDir, headFile: missing, shellFile: missing, loadingFile: missing, assets, layout: null, props: {},
  })
  const readAsset = assetReader(assets)
  const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset })
  assert.equal(out.rendered, true, String(out.error))
  assert.match(out.html, /<main id="toasts"><p id="n">1<\/p><!--portal--><p>after<\/p><\/main>/)
  assert.doesNotMatch(out.html, /class="toast"/)
  const { w, $, logs } = await open(out.html, assets, (w) => {
    w.document.addEventListener('DOMContentLoaded', () => (w.__kept = w.document.querySelector('#n')))
  })
  assert.deepEqual(w.__events.filter((e) => e.type === 'hydrate').map((e) => e.adopted), [true], 'no mismatch')
  assert.equal($('#n'), w.__kept)
  const toast = $('.toast')
  assert.equal(toast.parentNode, w.document.body)
  toast.click()
  await until(() => $('#n').textContent === '2' && toast.textContent === 'toast 2')
  assert.deepEqual(logs, [])
})

test('load required: an error answer becomes the page answer, and nothing goes out before it is known', async () => {
  const source = (url) => `
page Post

title "{{ post.ok ? post.data[0].title : 'Post' }}"

load
  post: "${url}" required

template
  <h1>{{ post.ok ? post.data[0].title : "none" }}</h1>
`
  const render = async (url) => {
    const assets = await renderSharedAssets({ components: {}, capabilitiesDir: capsDir })
    const html = await renderPageDocument(source(url), {}, {
      stylesheets: [], capabilitiesDir: capsDir, headFile: missing, shellFile: missing, loadingFile: missing, assets, layout: null, props: {},
    })
    const readAsset = assetReader(assets)
    const parts = []
    const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset, onPart: (text) => parts.push(text) })
    return { out, parts }
  }
  const missingPost = await render('/api/posts/9')
  assert.equal(missingPost.out.rendered, false)
  assert.equal(missingPost.out.status, 404)
  assert.equal(missingPost.out.message, 'Not found')
  assert.deepEqual(missingPost.parts, [], 'not even the top of the document went out')
  const found = await render('/api/posts')
  assert.equal(found.out.rendered, true, String(found.out.error))
  assert.equal(found.parts.length, 1, 'the top goes out with the page')
  assert.match(found.parts[0], /^<!DOCTYPE html>/)
  assert.match(found.parts[0], /<title>One<\/title>/)
  assert.match(found.parts[0], /<h1>One<\/h1>/)
})

test('title and head: the server renders them into the document, after holding back the head', async () => {
  const page = `
page Article

title "{{ post.data ? post.data[0].title : 'none' }} · Blog"

head
  <meta name="description" content="{{ post.data ? post.data.length + ' posts' : '' }}">
  <meta property="og:type" content="article">

load
  post: GET "/api/posts"

template
  <h1>{{ post.data[0].title }}</h1>
`
  const assets = await renderSharedAssets({ components: {}, capabilitiesDir: capsDir })
  const html = await renderPageDocument(page, {}, {
    stylesheets: ['/app.css'], capabilitiesDir: capsDir, headFile: missing, shellFile: missing, loadingFile: missing, assets, layout: null, props: {},
  })
  assert.match(html, /<title>Blog<\/title>/)
  const readAsset = assetReader(assets)
  const parts = []
  const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset, onPart: (text) => parts.push(text) })
  assert.equal(out.rendered, true, String(out.error))
  assert.doesNotMatch(parts[0], /<title>/, 'the title waits for the render')
  assert.match(parts[0], /<meta charset="UTF-8">/)
  assert.match(parts[0], /<link rel="preload" href="\/app.css" as="style">/, 'and the stylesheets')
  assert.match(parts[0], /rel="preload" href="[^"]+" as="script"/, 'the script hints still go early')
  assert.match(out.html, /<title>One · Blog<\/title>/)
  assert.match(out.html, /<!--\$h--><meta name="description" content="2 posts"><meta property="og:type" content="article"><!--\/\$h-->/)
  assert.equal((out.html.match(/<title>/g) || []).length, 1)
  const { w, logs } = await open(out.html, assets)
  assert.deepEqual(w.__events.filter((e) => e.type === 'hydrate').map((e) => [e.adopted, e.reason]), [[true, undefined]])
  assert.equal(w.document.title, 'One · Blog')
  assert.equal(w.document.head.querySelectorAll('meta[property="og:type"]').length, 1, 'the server\'s tags were replaced, not doubled')
  assert.equal(w.document.head.querySelector('meta[name="description"]').getAttribute('content'), '2 posts')
  assert.deepEqual(w.__fetches, [])
  assert.deepEqual(logs.filter((l) => !/Could not load link: "http:\/\/localhost\/app\.css"/.test(l)), [])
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

  // Stopped while the page's own code runs: the limit is named here too.
  const b = await build(`page Busy

const answer = (() => {
  while true {}
})()

template
  <p>{{ answer }}</p>
`, { props: {}, layout: null })
  const busy = await renderPageOnServer({ html: b.html, url: '/', load: apiLoader(), readAsset: b.readAsset, timeoutMs: 150, logger: quiet })
  assert.equal(busy.rendered, false)
  assert.match(busy.error.message, /longer than 150 ms/)

  const notAPage = await renderPageOnServer({ html: '<!DOCTYPE html><p>hi</p>', url: '/', load: apiLoader(), readAsset: t.readAsset })
  assert.equal(notAPage.rendered, false)
  assert.equal(readPageDocument('<p>hi</p>'), null)
})

test('the server renders typed search values from the request URL, and href() with the app routes', async () => {
  const source = `
page Posts

search
  page: { type: 'integer', default: 1, min: 1 }
  sort: ['new', 'top']

template
  <section id="posts"><b>{{ search.page + 1 }}</b><i>{{ search.sort ?? 'none' }}</i><a href="{{ href('posts.$id', { id: 7 }) }}">x</a></section>
`
  const routes = [{ id: 'posts.index', path: '/posts' }, { id: 'posts.$id', path: '/posts/:id' }]
  const assets = await renderSharedAssets({ components: {}, capabilitiesDir: capsDir, routes })
  const html = await renderPageDocument(source, {}, { stylesheets: [], capabilitiesDir: capsDir, headFile: missing, shellFile: missing, loadingFile: missing, assets, layout: null })
  const readAsset = assetReader(assets)
  const out = await renderPageOnServer({ html, url: '/posts?page=4&sort=bogus', load: apiLoader(), readAsset })
  assert.equal(out.rendered, true, String(out.error))
  assert.match(out.html, /<section id="posts"><b>5<\/b><i>none<\/i><a href="\/posts\/7">x<\/a><\/section>/)
})

// ---- one render or two (__tylixServerRender's modes) ----

const Loader = `
component Loader

props
  id: number

load
  post: "/api/posts/{{ id }}"

template
  <i>{{ post.data ? post.data.title : "none" }}</i>
`

async function renderWith(source, { components = {}, mode, answers }) {
  const shared = await renderSharedAssets({ components, capabilitiesDir: capsDir })
  const { html, page } = await renderPageDocumentParts(source, components, {
    stylesheets: [], capabilitiesDir: capsDir, headFile: missing, shellFile: missing, loadingFile: missing, assets: shared, props: {},
  })
  const calls = []
  const out = await renderPageOnServer({
    html,
    url: '/',
    mode,
    readAsset: assetReader({ ...shared, page }),
    load: async (path) => {
      calls.push(path)
      const data = answers[path]
      return data === undefined ? { status: 404, type: 'application/json', body: '{"error":"Not found"}' } : { status: 200, type: 'application/json', body: JSON.stringify(data) }
    },
  })
  assert.ok(out.rendered, String(out.error?.stack ?? out.error))
  return { ...out, calls }
}

const ROWS = { '/api/rows': [{ id: 1, name: 'A', on: true }, { id: 2, name: '<B>', on: false }], '/api/posts/1': { title: 'One' }, '/api/posts/2': { title: 'Two' } }
const MODE_PAGES = [
  {
    name: 'a list from the page\'s own load is rendered once',
    ends: 'direct',
    source: `page P\n\nload\n  rows: "/api/rows"\n\ncomputed\n  count() {\n    return this.rows.data.length\n  }\n\ntemplate\n  <main><h1>{{ count }}</h1><ul>{{#each r in rows.data key r.id}}<li class:on="{{ r.on }}">{{ r.name }}{{#if r.on}}<b>on</b>{{#else}}off{{/if}}</li>{{/each}}</ul><input value="{{ count }}" /><select><option value="1" selected="{{ count == 2 }}">x</option></select></main>\n`,
  },
  {
    name: 'components that load for themselves need both renders',
    ends: 'twice',
    components: { Loader },
    source: `page P\n\nload\n  rows: "/api/rows"\n\ntemplate\n  <main>{{#each r in rows.data key r.id}}<Loader id="{{ r.id }}" />{{/each}}</main>\n`,
  },
  {
    name: 'a capability that starts while rendering needs both renders',
    ends: 'twice',
    source: `page P\n\nuses Posts\n\ntemplate\n  <main>{{ Posts.loaded ? "loaded" : "waiting" }}</main>\n`,
  },
]
for (const { name, ends, source, components, answers = ROWS } of MODE_PAGES) {
  test(`server render: ${name}, with the same document as always`, async () => {
    const answered = { ...answers, '/api/posts': POSTS }
    const first = await renderWith(source, { components, answers: answered })
    const again = await renderWith(source, { components, answers: answered })
    const full = await renderWith(source, { components, answers: answered, mode: 'tracked' })
    assert.equal(first.mode, ends)
    assert.equal(again.mode, ends)
    assert.equal(first.html, full.html)
    assert.equal(again.html, full.html)
    // Starting again asks for nothing twice.
    assert.deepEqual([...first.calls].sort(), [...full.calls].sort())
  })
}

test('server render: a page that writes what it already read is rendered with tracking', async () => {
  const Bump = `\ncomponent Bump\n\nprops\n  box: any\n\ntemplate\n  <i>{{ (box.n = box.n + 1) }}</i>\n`
  const source = `page P\n\nstate\n  box: { n: 1 }\n\ntemplate\n  <main><b>{{ box.n }}</b><Bump box="{{ box }}" /></main>\n`
  const auto = await renderWith(source, { components: { Bump }, answers: {} })
  const full = await renderWith(source, { components: { Bump }, answers: {}, mode: 'tracked' })
  assert.equal(auto.mode, 'tracked')
  assert.equal(auto.html, full.html)
})

test('server render: a timer that throws is logged, not left to end the process', async () => {
  const source = `page P\n\nstate\n  timer: setTimeout(() => { throw new Error("late") }, 1)\n\ntemplate\n  <main>{{#await new Promise((r) => setTimeout(() => r("done"), 60))}}<i>wait</i>{{#then v}}<b>{{ v }}</b>{{/await}}</main>\n`
  const { html, page } = await renderPageDocumentParts(source, {}, {
    stylesheets: [], capabilitiesDir: capsDir, headFile: missing, shellFile: missing, loadingFile: missing, props: {},
  })
  const logged = []
  const out = await renderPageOnServer({
    html,
    url: '/',
    load: apiLoader(),
    readAsset: (src) => (page && src === ASSETS_PATH + page.file ? page.code : null),
    logger: { ...console, error: (...args) => logged.push(args.join(' ')) },
  })
  assert.equal(out.rendered, true, String(out.error?.stack))
  assert.match(out.html, /<b>done<\/b>/)
  assert.ok(logged.some((line) => /a timer failed.*late/.test(line)), logged.join('\n'))
})

test('a value from a visitor stays text inside <noscript> and in JSON-LD', async () => {
  const who = '</script></noscript><img id="evil" src=x onerror="window.__log.push(1)">'
  const source = `
page Home

title "{{ who }}"

props
  who: string

template
  <main><script type="application/ld+json">{{ JSON.stringify({ name: who }) }}</script><noscript>Hello {{ who }}</noscript><p id="who" style:color="{{ 'red; position: fixed' }}">{{ who }}</p></main>
`
  const { assets, html, readAsset } = await build(source, { props: { who }, layout: null })
  const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset })
  assert.equal(out.rendered, true, String(out.error))
  const server = new JSDOM(out.html).window.document
  const { w } = await open(out.html, assets)
  for (const doc of [server, w.document]) {
    assert.equal(doc.getElementById('evil'), null)
    assert.equal(doc.getElementById('who').textContent, who)
    assert.equal(doc.getElementById('who').getAttribute('style'), null)
    assert.equal(JSON.parse(doc.querySelector('script[type="application/ld+json"]').textContent).name, who)
  }
  assert.equal(server.querySelector('noscript').textContent, 'Hello ' + who)
  assert.deepEqual(w.__log, [])
})

test("a title with $' or $& in it is written as it is", async () => {
  const { html, readAsset } = await build('\npage Home\n\ntitle "{{ who }}"\n\nprops\n  who: string\n\ntemplate\n  <main>x</main>\n', { props: { who: "A $' $& $` $$ B" }, layout: null })
  for (const doc of [html, html.replace(/<title>[^]*?<\/title>/, '')]) {
    const out = await renderPageOnServer({ html: doc, url: '/', load: apiLoader(), readAsset })
    assert.equal(out.rendered, true, String(out.error))
    assert.equal(new JSDOM(out.html).window.document.title, "A $' $& $` $$ B")
  }
})

// Shared components are in the app file, not in the page's script.
test('{{@html}} with sanitizeHtml() and trusted() in a shared component, on the server and in the browser', async () => {
  const Article = `
component Article

props
  body: string

computed
  short() {
    return sanitizeHtml(this.body).slice(0, 8)
  }

template
  <article>{{@html sanitizeHtml(body)}}<aside>{{@html trusted("<i>own</i>")}}</aside><small>{{ short }}</small></article>
`
  const source = `
page Home

state
  body: "<b onclick='x()'>clean</b>"

template
  <main><button onclick="{{ body = '<b onclick=1>new</b>' }}">change</button><Article body="{{ body }}" /></main>
`
  const components = { Article }
  const options = { stylesheets: [], capabilitiesDir: missing, headFile: missing, shellFile: missing, loadingFile: missing }
  const shared = await renderSharedAssets({ components, capabilitiesDir: missing })
  const { html, page } = await renderPageDocumentParts(source, components, { ...options, assets: shared })
  const assets = { ...shared, page }
  const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset: assetReader(assets) })
  assert.equal(out.rendered, true, String(out.error))
  const server = new JSDOM(out.html).window.document
  const { w, logs } = await open(out.html, assets)
  const shows = (doc, text) => {
    assert.equal(doc.querySelector('article b')?.outerHTML, `<b>${text}</b>`)
    assert.equal(doc.querySelector('article aside i')?.outerHTML, '<i>own</i>')
    assert.equal(doc.querySelector('article small').textContent, `<b>${text}</b>`.slice(0, 8))
  }
  shows(server, 'clean')
  shows(w.document, 'clean')
  w.document.querySelector('button').click()
  await until(() => w.document.querySelector('article b')?.textContent === 'new')
  shows(w.document, 'new')
  assert.deepEqual(logs, [])
  // Apps that don't use them don't pay for them.
  assert.doesNotMatch((await renderSharedAssets({ components: { Card }, capabilitiesDir: missing })).app.code, /__tylixHtml = /)
})

test("an app/useApi helper called trusted() is the one a shared component calls", async () => {
  const Note = 'component Note\n\ntemplate\n  <p id="note">{{@html trusted("a")}}</p>\n'
  const shared = await renderSharedAssets({ components: { Note }, capabilitiesDir: missing, apiHelpers: 'function trusted(html) { return "<u>" + html + "</u>" }' })
  const { html, page } = await renderPageDocumentParts('page Home\n\ntemplate\n  <main><Note /></main>\n', { Note }, { stylesheets: [], capabilitiesDir: missing, headFile: missing, shellFile: missing, loadingFile: missing, assets: shared })
  const assets = { ...shared, page }
  const out = await renderPageOnServer({ html, url: '/', load: apiLoader(), readAsset: assetReader(assets) })
  const { w, logs } = await open(out.html, assets)
  assert.equal(w.document.querySelector('#note u')?.textContent, 'a')
  assert.deepEqual(logs, [])
})
