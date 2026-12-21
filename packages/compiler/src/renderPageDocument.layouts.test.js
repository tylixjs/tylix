import { test } from 'node:test'
import assert from 'node:assert/strict'
import jsdom from 'jsdom'
const { JSDOM, requestInterceptor, VirtualConsole } = jsdom
import { renderPageDocumentParts, renderSharedAssets, ASSETS_PATH } from './renderPageDocument.js'
import { renderPageOnServer } from './ssr/renderOnServer.js'
import { describeLayout } from './describePage.js'

// Every page's own script file by URL path (named by its content, so pages
// never clash); the fake site serves them with the shared files.
const pageFiles = new Map()
async function renderPageDocument(...args) {
  const { html, page } = await renderPageDocumentParts(...args)
  if (page) pageFiles.set(ASSETS_PATH + page.file, page.code)
  return html
}

const missing = '/nonexistent'
const base = { stylesheets: [], capabilitiesDir: missing, headFile: missing, shellFile: missing, loadingFile: missing, loadingBar: false, loadingScreen: false }

// The app's layout, a section's layout inside it, and pages.
const Root = `
component Root

state
  clicks: 0

onMount {
  window.__log.push("root mounted")
}

onDestroy {
  window.__log.push("root destroyed")
}

template
  <div class="root">
    <nav>
      <a id="to-a" href="/a">A</a>
      <a id="to-b" href="/b">B</a>
      <a id="to-plain" href="/plain">plain</a>
      <button id="bump" onclick="{{ clicks = clicks + 1 }}">{{ clicks }}</button>
    </nav>
    <main data-tylix-slot="true"></main>
  </div>
`

const Dash = `
component Dash

meta
  nested true

onMount {
  window.__log.push("dash mounted")
}

onDestroy {
  window.__log.push("dash destroyed")
}

template
  <section class="dash"><aside>menu</aside><div class="inner" data-tylix-slot="true"></div></section>
`

const page = (name, id) => `
page ${name}

onDestroy {
  window.__log.push("${name} destroyed")
}

template
  <p id="${id}">${name}</p>
`

function site(assets) {
  const files = new Map([
    [ASSETS_PATH + assets.runtime.file, assets.runtime.code],
    [ASSETS_PATH + assets.app.file, assets.app.code],
  ])
  return {
    interceptors: [
      requestInterceptor((request) => {
        const pathname = new URL(request.url).pathname
        const code = files.get(pathname) ?? pageFiles.get(pathname)
        return code === undefined ? new Response('not found', { status: 404 }) : new Response(code, { headers: { 'Content-Type': 'text/javascript' } })
      }),
    ],
  }
}

async function until(check, ms = 2000) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 5))
  }
}

async function open(html, url, { assets, pages }) {
  const errors = []
  const virtualConsole = new VirtualConsole()
  virtualConsole.on('jsdomError', (err) => {
    if (!/navigation/i.test(err.message)) errors.push(err.message)
  })
  virtualConsole.on('error', (...a) => errors.push(a.join(' ')))
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    resources: site(assets),
    url,
    pretendToBeVisual: true,
    virtualConsole,
    beforeParse(w) {
      w.__log = []
      w.scrollTo = () => {}
      w.matchMedia = () => ({ matches: false })
      w.HTMLElement.prototype.scrollIntoView = () => {}
      w.fetch = async (href) => {
        const target = new URL(href, 'http://localhost')
        const body = pages[target.pathname]
        return { url: target.href, headers: { get: () => (body === undefined ? 'text/plain' : 'text/html; charset=utf-8') }, text: async () => body ?? 'not found' }
      }
    },
  })
  await until(() => dom.window.document.querySelector('#app [id]'))
  return { dom, errors }
}

const click = (dom, selector) =>
  dom.window.document.querySelector(selector).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))

test('describeLayout: `nested true` in a layout`s meta section', () => {
  assert.equal(describeLayout(Dash).nested, true)
  assert.equal(describeLayout(Root).nested, false)
  assert.equal(describeLayout('<template><div data-tylix-slot></div></template>').nested, false)
})

for (const engine of ['classic', 'router']) {
  test(`nested layouts: the outer one stays mounted while the inner one comes and goes [${engine}]`, async () => {
    const assets = await renderSharedAssets({ components: {}, capabilitiesDir: missing, navigationEngine: engine })
    const options = { ...base, assets, navigation: true }
    const pages = {
      '/a': await renderPageDocument(page('PageA', 'a'), {}, { ...options, layout: [{ source: Root, file: '_layout.tyx' }, { source: Dash, file: 'dash/_layout.tyx' }] }),
      '/b': await renderPageDocument(page('PageB', 'b'), {}, { ...options, layout: [Root, Dash] }),
      '/plain': await renderPageDocument(page('Plain', 'plain'), {}, { ...options, layout: Root }),
    }
    const { dom, errors } = await open(pages['/a'], 'http://localhost/a', { assets, pages })
    const doc = dom.window.document
    const w = dom.window
    // Root, then Dash inside its slot, then the page inside Dash's.
    assert.ok(doc.querySelector('.root main > .dash .inner > #a'), doc.querySelector('#app').innerHTML)
    assert.deepEqual(w.__log, ['root mounted', 'dash mounted'])

    click(dom, '#bump')
    await until(() => doc.querySelector('#bump').textContent === '1')
    const dash = doc.querySelector('.dash')

    // Both layouts are shared: only the page changes.
    click(dom, '#to-b')
    await until(() => doc.querySelector('#b'))
    assert.equal(doc.querySelector('.dash'), dash)
    assert.ok(doc.querySelector('.root main > .dash .inner > #b'))
    assert.deepEqual(w.__log.slice(2), ['PageA destroyed'])

    // Only Root is shared: Dash goes, Root keeps its state.
    click(dom, '#to-plain')
    await until(() => doc.querySelector('#plain'))
    assert.equal(doc.querySelector('.dash'), null)
    assert.ok(doc.querySelector('.root main > #plain'))
    assert.equal(doc.querySelector('#bump').textContent, '1')
    assert.deepEqual(w.__log.slice(3), ['PageB destroyed', 'dash destroyed'])

    // And back: a new Dash inside the same Root.
    click(dom, '#to-a')
    await until(() => doc.querySelector('#a'))
    assert.ok(doc.querySelector('.root main > .dash .inner > #a'))
    assert.equal(doc.querySelector('#bump').textContent, '1')
    assert.deepEqual(w.__log.slice(5), ['Plain destroyed', 'dash mounted'])
    assert.equal(doc.querySelectorAll('.root').length, 1)
    assert.deepEqual(errors, [])
    dom.window.close()
  })
}

// A page whose template has more than one root node (or starts with an
// {{#if}}) renders as a fragment, which empties once it is inserted.
const fragmentPage = (name, id) => `
page ${name}

state
  ready: false

onMount {
  this.ready = true
}

template
{{#if ready}}
  <p id="${id}">${name}</p>
{{/if}}
  <p id="${id}-tail">tail</p>
`

for (const engine of ['classic', 'router']) {
  test(`a page with several root nodes shows up between pages that share every layout [${engine}]`, async () => {
    const assets = await renderSharedAssets({ components: {}, capabilitiesDir: missing, navigationEngine: engine })
    const options = { ...base, assets, navigation: true }
    const pages = {
      '/a': await renderPageDocument(page('PageA', 'a'), {}, { ...options, layout: Root }),
      '/b': await renderPageDocument(fragmentPage('PageB', 'b'), {}, { ...options, layout: Root }),
      '/plain': await renderPageDocument(fragmentPage('Plain', 'plain'), {}, { ...options, layout: [Root, Dash] }),
    }
    const { dom, errors } = await open(pages['/a'], 'http://localhost/a', { assets, pages })
    const doc = dom.window.document
    const root = doc.querySelector('.root')

    // Root is kept and the page is a fragment.
    click(dom, '#to-b')
    await until(() => doc.querySelector('#b'))
    assert.equal(doc.querySelector('.root'), root)
    assert.ok(doc.querySelector('.root main > #b-tail'), doc.querySelector('main').innerHTML)
    assert.equal(doc.querySelector('#a'), null)

    // A fragment page inside a new nested layout, under the kept Root.
    click(dom, '#to-plain')
    await until(() => doc.querySelector('#plain'))
    assert.ok(doc.querySelector('.root main > .dash .inner > #plain-tail'))
    assert.equal(doc.querySelector('#b'), null)

    // And back to the fragment page from a page that is one too.
    click(dom, '#to-b')
    await until(() => doc.querySelector('#b'))
    assert.ok(doc.querySelector('.root main > #b-tail'))
    assert.equal(doc.querySelector('.dash'), null)
    assert.deepEqual(errors, [])
    dom.window.close()
  })
}

test('nested layouts render on the server and the browser adopts them', async () => {
  const assets = await renderSharedAssets({ components: {}, capabilitiesDir: missing })
  const html = await renderPageDocument(page('PageA', 'a'), {}, { ...base, assets, layout: [Root, Dash] })
  const readAsset = (src) => (src === ASSETS_PATH + assets.runtime.file ? assets.runtime.code : src === ASSETS_PATH + assets.app.file ? assets.app.code : (pageFiles.get(src) ?? null))
  const out = await renderPageOnServer({ html, url: '/a', load: async () => ({ status: 404, type: 'application/json', body: '{}' }), readAsset })
  assert.equal(out.rendered, true, String(out.error))
  assert.match(out.html, /<div class="root">.*<main data-tylix-slot="true"><section class="dash"><aside>menu<\/aside><div class="inner" data-tylix-slot="true"><p id="a">PageA<\/p><\/div><\/section><\/main>/s)

  const events = []
  const virtualConsole = new VirtualConsole()
  const dom = new JSDOM(out.html, {
    runScripts: 'dangerously',
    resources: site(assets),
    url: 'http://localhost/a',
    pretendToBeVisual: true,
    virtualConsole,
    beforeParse(w) {
      w.__log = []
      w.matchMedia = () => ({ matches: false })
      w.__TYLIX_DEVTOOLS_HOOK__ = { register() {}, attach() {}, unregister() {}, navigation: (e) => events.push(e) }
      w.document.addEventListener('DOMContentLoaded', () => {
        w.__serverDash = w.document.querySelector('.dash')
      })
    },
  })
  await until(() => events.some((e) => e.type === 'hydrate'))
  await new Promise((r) => setTimeout(r, 20))
  const hydrate = events.find((e) => e.type === 'hydrate')
  assert.equal(hydrate.adopted, true, hydrate.reason)
  assert.equal(dom.window.document.querySelector('.dash'), dom.window.__serverDash)
  assert.deepEqual(dom.window.__log, ['root mounted', 'dash mounted'])
  dom.window.close()
})

test('a layout that does not compile is named by its file', async () => {
  await assert.rejects(
    renderPageDocument(page('PageA', 'a'), {}, { ...base, layout: [{ source: Root, file: '_layout.tyx' }, { source: 'component Dash\n\ntemplate\n  <div>{{ a b }}</div>\n', file: 'dash/_layout.tyx' }] }),
    /In dash\/_layout\.tyx: /,
  )
})

// A page folder's _loading.tyx: pages compiled with the same loading page
// keep its instance across a navigation; another one replaces it.
for (const engine of ['classic', 'router']) {
  test(`loading pages: kept between pages that share one, replaced for another [${engine}]`, async () => {
    const { default: fs } = await import('node:fs/promises')
    const { default: os } = await import('node:os')
    const { default: path } = await import('node:path')
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-loading-'))
    const loading = (cls) => `component Loading\n\nonDestroy {\n  window.__log.push("${cls} destroyed")\n}\n\ntemplate\n  <div class="${cls}"></div>\n`
    await fs.writeFile(path.join(dir, 'loading.tyx'), loading('main-loading'))
    await fs.writeFile(path.join(dir, '_loading.tyx'), loading('admin-loading'))
    try {
      const assets = await renderSharedAssets({ components: {}, capabilitiesDir: missing, navigationEngine: engine })
      const options = { ...base, assets, navigation: true, layout: Root }
      const pages = {
        '/a': await renderPageDocument(page('PageA', 'a'), {}, { ...options, loadingFile: path.join(dir, 'loading.tyx') }),
        '/b': await renderPageDocument(page('PageB', 'b'), {}, { ...options, loadingFile: path.join(dir, 'loading.tyx') }),
        '/plain': await renderPageDocument(page('Plain', 'plain'), {}, { ...options, loadingFile: path.join(dir, '_loading.tyx') }),
      }
      const { dom, errors } = await open(pages['/a'], 'http://localhost/a', { assets, pages })
      const doc = dom.window.document
      const w = dom.window
      await until(() => doc.querySelector('.main-loading'))
      const first = doc.querySelector('.main-loading')

      click(dom, '#to-b')
      await until(() => doc.querySelector('#b'))
      assert.equal(doc.querySelector('.main-loading'), first)

      click(dom, '#to-plain')
      await until(() => doc.querySelector('#plain'))
      assert.equal(doc.querySelector('.main-loading'), null)
      assert.ok(doc.querySelector('.admin-loading'))
      assert.ok(w.__log.includes('main-loading destroyed'))

      click(dom, '#to-a')
      await until(() => doc.querySelector('#a'))
      assert.equal(doc.querySelector('.admin-loading'), null)
      assert.equal(doc.querySelectorAll('.main-loading').length, 1)
      assert.deepEqual(errors, [])
      dom.window.close()
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
}

// The devtools hook (runtime/devtoolsHook.js) sees the route table, the
// page's route with its layouts, and per-navigation timings.
const hookSource = (await import('node:fs')).readFileSync(new URL('./runtime/devtoolsHook.js', import.meta.url), 'utf-8')
for (const engine of ['classic', 'router']) {
  test(`devtools: the route table, the current route and its layouts [${engine}]`, async () => {
    const routes = [
      { id: 'a', path: '/a', source: 'app/pages/a.tyx' },
      { id: 'b', path: '/b', source: 'app/pages/b.tyx' },
    ]
    const assets = await renderSharedAssets({ components: {}, capabilitiesDir: missing, navigationEngine: engine, routes })
    const options = { ...base, assets, navigation: true }
    const layout = [{ source: Root, file: '_layout.tyx' }, { source: Dash, file: 'dash/_layout.tyx' }]
    const pages = {
      '/a': await renderPageDocument(page('PageA', 'a'), {}, { ...options, layout, route: { id: 'a', path: '/a', layouts: ['app/pages/_layout.tyx', 'app/pages/dash/_layout.tyx'] } }),
      '/b': await renderPageDocument(page('PageB', 'b'), {}, { ...options, layout: Root, route: { id: 'b', path: '/b', layouts: ['app/pages/_layout.tyx'] } }),
    }
    const html = pages['/a'].replace('<head>', `<head><script>${hookSource}</script>`)
    const { dom, errors } = await open(html, 'http://localhost/a', { assets, pages })
    const live = dom.window.__TYLIX_DEVTOOLS_HOOK__
    // Plain objects, out of the page's realm.
    const hook = { snapshot: () => JSON.parse(JSON.stringify(live.snapshot())) }
    let router = hook.snapshot().router
    assert.deepEqual(router.routes, [{ id: 'a', path: '/a' }, { id: 'b', path: '/b' }])
    assert.deepEqual(router.current, { id: 'a', path: '/a', layouts: ['app/pages/_layout.tyx', 'app/pages/dash/_layout.tyx'] })

    click(dom, '#to-b')
    await until(() => dom.window.document.querySelector('#b'))
    await until(() => hook.snapshot().router.current?.id === 'b')
    router = hook.snapshot().router
    assert.deepEqual(router.current.layouts, ['app/pages/_layout.tyx'])
    assert.equal(router.prefetch.navigations, 1)
    const nav = hook.snapshot().navigations.find((e) => e.type === 'navigate')
    assert.equal(nav.route.id, 'b')
    if (engine === 'router') assert.deepEqual(Object.keys(nav.timings), ['fetch', 'prepare', 'show'])
    assert.deepEqual(errors, [])
    dom.window.close()
  })
}
