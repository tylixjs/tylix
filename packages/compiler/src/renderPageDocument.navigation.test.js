import { test } from 'node:test'
import assert from 'node:assert/strict'
import jsdom from 'jsdom'
const { JSDOM, requestInterceptor, VirtualConsole } = jsdom
import { renderPageDocument, renderSharedAssets, ASSETS_PATH } from './renderPageDocument.js'

const missing = '/nonexistent'
const base = { stylesheets: [], capabilitiesDir: missing, headFile: missing, shellFile: missing, loadingFile: missing, loadingBar: false, loadingScreen: false }

const Badge = `
component Badge

props
  label: string

onDestroy {
  window.__log.push("badge destroyed " + this.label)
}

template
  <span class="badge">{{ label }}</span>
`

const Layout = `
component Shell

state
  clicks: 0

template
  <div class="shell">
    <nav>
      <a id="to-a" href="/a">A</a>
      <a id="to-b" href="/b">B</a>
      <a id="to-c" href="/c">C</a>
      <a id="to-file" href="/report.pdf">file</a>
      <a id="to-slow" href="/slow">slow</a>
      <a id="to-plain" href="/plain">plain</a>
      <button id="bump" onclick="{{ clicks = clicks + 1 }}">{{ clicks }}</button>
    </nav>
    <main data-tylix-slot="true"></main>
  </div>
`

const PageA = `
page PageA

title "Page A"

state
  n: 1

onDestroy {
  window.__log.push("A destroyed")
}

template
  <section id="a">A <Badge label="a" /> <button id="inc" onclick="{{ n = n + 1 }}">{{ n }}</button></section>

style
  #a { color: red; }
`

const PageB = `
page PageB

title "Page B"

props
  id: string

onMount {
  window.__log.push("B mounted " + this.id)
}

template
  <section id="b">B {{ id }} <Badge label="b" /></section>
`

const Slow = `
page Slow

title "Slow"

onMount async {
  window.__log.push("slow mount started")
  await new Promise((resolve) => setTimeout(resolve, 200))
  window.__log.push("slow mounted")
}

template
  <section id="slow">slow</section>
`

const Plain = `
page Plain

title "Plain"

template
  <section id="plain">no layout</section>
`

// Serves the asset files and the pages; `pages` maps a path to its HTML.
function site(assets) {
  const files = new Map([
    [ASSETS_PATH + assets.runtime.file, assets.runtime.code],
    [ASSETS_PATH + assets.app.file, assets.app.code],
  ])
  return {
    interceptors: [
      requestInterceptor((request) => {
        const code = files.get(new URL(request.url).pathname)
        return code === undefined
          ? new Response('not found', { status: 404 })
          : new Response(code, { headers: { 'Content-Type': 'text/javascript' } })
      }),
    ],
  }
}

async function open(html, { assets, pages }) {
  const virtualConsole = new VirtualConsole()
  const errors = []
  const reloads = []
  virtualConsole.on('jsdomError', (err) => {
    if (/navigation/i.test(err.message)) reloads.push(err.message)
    else errors.push(err)
  })
  virtualConsole.on('error', (...args) => errors.push(args.join(' ')))
  const dom = new JSDOM(html.replace('<head>', '<head><script>window.__log = []</script>'), {
    runScripts: 'dangerously',
    resources: site(assets),
    url: 'http://localhost/a',
    pretendToBeVisual: true,
    virtualConsole,
    beforeParse(window) {
      window.__scrolls = []
      window.scrollTo = (x, y) => window.__scrolls.push(y)
      window.matchMedia = () => ({ matches: false })
      // A stand-in View Transitions API and devtools hook, recording calls.
      window.__transitions = 0
      window.document.startViewTransition = (update) => {
        window.__transitions++
        return { updateCallbackDone: Promise.resolve().then(update) }
      }
      window.__hookEvents = []
      window.__TYLIX_DEVTOOLS_HOOK__ = {
        register() {},
        attach() {},
        unregister(instance) {
          window.__hookEvents.push({ type: 'unregister', name: instance.constructor.name })
        },
        navigation(event) {
          window.__hookEvents.push(event)
        },
      }
      window.HTMLElement.prototype.scrollIntoView = () => {}
      window.fetch = async (href, init) => {
        const url = new URL(href, 'http://localhost')
        window.__fetches = (window.__fetches || 0) + 1
        window.__lastHeaders = init && init.headers
        const body = pages[url.pathname]
        return {
          url: url.href,
          headers: { get: () => (body === undefined ? 'text/plain' : 'text/html; charset=utf-8') },
          text: async () => body ?? 'not found',
        }
      }
    },
  })
  await until(() => dom.window.document.querySelector('#app').children.length > 0)
  return { dom, errors, reloads }
}

async function until(check, ms = 2000) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 5))
  }
}

const click = (dom, selector) =>
  dom.window.document.querySelector(selector).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))

async function app({ navigation = true, viewTransitions = false } = {}) {
  const assets = await renderSharedAssets({ components: { Badge }, capabilitiesDir: missing })
  const options = { ...base, assets, navigation, viewTransitions, layout: Layout }
  const pages = {
    '/a': await renderPageDocument(PageA, { Badge }, options),
    '/b': await renderPageDocument(PageB, { Badge }, { ...options, props: { id: '7' } }),
    '/slow': await renderPageDocument(Slow, { Badge }, options),
    '/plain': await renderPageDocument(Plain, { Badge }, { ...options, layout: null }),
    // Built from different files (another deploy): needs a reload.
    '/c': (await renderPageDocument(PageB, { Badge }, { ...options, props: { id: 'c' } })).replace(
      assets.app.file,
      'app.000000000000.js',
    ),
  }
  return { assets, pages, options }
}

test('with assets the runtime and the app are script files and only the page is inline', async () => {
  const { assets, pages } = await app()
  const html = pages['/a']
  assert.match(assets.runtime.file, /^runtime\.[0-9a-f]{12}\.js$/)
  assert.match(assets.app.file, /^app\.[0-9a-f]{12}\.js$/)
  assert.ok(html.includes(`<script src="${ASSETS_PATH}${assets.runtime.file}" data-tylix-asset="runtime"></script>`))
  assert.ok(html.includes(`<script src="${ASSETS_PATH}${assets.app.file}" data-tylix-asset="app"></script>`))
  const inline = html.slice(html.indexOf('<script data-tylix-page>'))
  // Neither the runtime nor the shared component is repeated in the page.
  assert.ok(!inline.includes('function eachBlock'))
  assert.ok(!inline.includes('__S0_Badge'))
  assert.ok(assets.app.code.includes('__S0_Badge'))
  assert.ok(html.includes('<style data-tylix-style>'))
})

test('the app file hash follows its contents; the runtime hash does not change with the app', async () => {
  const one = await renderSharedAssets({ components: { Badge }, capabilitiesDir: missing })
  const two = await renderSharedAssets({ components: { Badge: Badge.replace('badge', 'pill') }, capabilitiesDir: missing })
  assert.notEqual(one.app.hash, two.app.hash)
  assert.equal(one.runtime.hash, two.runtime.hash)
})

test('a page mounts from the shared files, and a component it imports differently is its own', async () => {
  const { assets, options } = await app()
  const Other = Badge.replace('class="badge"', 'class="badge other"')
  const html = await renderPageDocument(PageA, { Badge: Other }, options)
  assert.ok(html.slice(html.indexOf('<script data-tylix-page>')).includes('__C0_Badge'))
  const { dom, errors } = await open(html, { assets, pages: {} })
  await until(() => dom.window.document.querySelector('.badge'))
  assert.ok(dom.window.document.querySelector('.badge.other'))
  assert.deepEqual(errors, [])
})

test('a link swaps the page, keeps the layout and destroys the old page', async () => {
  const { assets, pages } = await app()
  const { dom, errors } = await open(pages['/a'], { assets, pages })
  const { document } = dom.window
  const shell = document.querySelector('.shell')
  click(dom, '#bump')
  assert.equal(document.querySelector('#bump').textContent, '1')

  click(dom, '#to-b')
  await until(() => document.querySelector('#b'))
  assert.equal(document.querySelector('#a'), null)
  assert.equal(document.querySelector('.shell'), shell, 'the layout stays mounted')
  assert.equal(document.querySelector('#bump').textContent, '1', 'layout state survives')
  assert.equal(document.title, 'Page B')
  assert.equal(dom.window.location.pathname, '/b')
  assert.equal(document.querySelector('#b').textContent.trim().replace(/\s+/g, ' '), 'B 7 b')
  assert.equal(dom.window.__lastHeaders.Accept, 'text/html')
  assert.equal(document.querySelector('style[data-tylix-style]'), null, 'page B has no style')
  await until(() => dom.window.__log.includes('B mounted 7'))
  assert.deepEqual([...dom.window.__log], ['badge destroyed a', 'A destroyed', 'B mounted 7'])
  assert.equal(document.getElementById('tylix-route-announcer').textContent, 'Page B')

  // Back: page A again, with its style.
  dom.window.history.back()
  await until(() => document.querySelector('#a'))
  assert.equal(document.title, 'Page A')
  assert.match(document.querySelector('style[data-tylix-style]').textContent, /color: red/)
  click(dom, '#inc')
  assert.equal(document.querySelector('#inc').textContent, '2')
  assert.deepEqual(errors, [])
})

test('a page from other asset files, or a link to a file, loads normally', async () => {
  const { assets, pages } = await app()
  const { dom, reloads } = await open(pages['/a'], { assets, pages })
  click(dom, '#to-c')
  await until(() => reloads.length === 1)
  assert.ok(dom.window.document.querySelector('#a'), 'the page stays until the reload')

  const before = dom.window.__fetches || 0
  click(dom, '#to-file')
  // Not intercepted: left to the browser (jsdom reports it cannot navigate).
  await until(() => reloads.length === 2)
  assert.equal(dom.window.__fetches || 0, before)
})

test('without navigation, links are left to the browser', async () => {
  const { assets, pages } = await app({ navigation: false })
  const { dom, reloads } = await open(pages['/a'], { assets, pages })
  click(dom, '#to-b')
  await until(() => reloads.length === 1)
  assert.equal(dom.window.__fetches, undefined)
})

test('modified clicks and links with target are left to the browser', async () => {
  const { assets, pages } = await app()
  const { dom } = await open(pages['/a'], { assets, pages })
  const link = dom.window.document.querySelector('#to-b')
  const ctrl = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ctrlKey: true })
  link.dispatchEvent(ctrl)
  link.setAttribute('target', '_blank')
  const plain = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
  link.dispatchEvent(plain)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(dom.window.__fetches, undefined)
  assert.ok(dom.window.document.querySelector('#a'))
})

test('the new page is scrolled into place before its onMount finishes', async () => {
  const { assets, pages } = await app()
  const { dom, errors } = await open(pages['/a'], { assets, pages })
  dom.window.__scrolls.length = 0
  click(dom, '#to-slow')
  await until(() => dom.window.document.querySelector('#slow'))
  await until(() => dom.window.__log.includes('slow mount started'))
  assert.deepEqual([...dom.window.__scrolls], [0])
  assert.ok(!dom.window.__log.includes('slow mounted'))
  await until(() => dom.window.__log.includes('slow mounted'))
  assert.deepEqual(errors, [])
})

test('a page without the layout replaces it, and the layout comes back after', async () => {
  const { assets, pages } = await app()
  const { dom, errors } = await open(pages['/a'], { assets, pages })
  const { document } = dom.window
  click(dom, '#bump')
  click(dom, '#to-plain')
  await until(() => document.querySelector('#plain'))
  assert.equal(document.querySelector('.shell'), null)
  assert.equal(document.title, 'Plain')
  dom.window.history.back()
  await until(() => document.querySelector('#a'))
  // A new layout: its state starts over.
  assert.equal(document.querySelector('#bump').textContent, '0')
  assert.equal(document.querySelectorAll('.shell').length, 1)
  assert.deepEqual(errors, [])
})

test('tylix:beforenavigate can keep the page; tylix:navigate follows a page change', async () => {
  const { assets, pages } = await app()
  const { dom, errors } = await open(pages['/a'], { assets, pages })
  const { window } = dom
  const seen = []
  let block = true
  window.addEventListener('tylix:beforenavigate', (e) => {
    seen.push(['before', new URL(e.detail.url).pathname, e.detail.trigger, e.cancelable])
    if (block) e.preventDefault()
  })
  window.addEventListener('tylix:navigate', (e) => seen.push(['after', new URL(e.detail.url).pathname, new URL(e.detail.from).pathname]))
  click(dom, '#to-b')
  await new Promise((r) => setTimeout(r, 30))
  assert.ok(window.document.querySelector('#a'), 'cancelled: still on A')
  assert.equal(window.__fetches, undefined, 'nothing fetched')
  block = false
  click(dom, '#to-b')
  await until(() => seen.some(([kind]) => kind === 'after'))
  window.history.back()
  await until(() => window.document.querySelector('#a'))
  await until(() => seen.filter(([kind]) => kind === 'after').length === 2)
  assert.deepEqual(seen, [
    ['before', '/b', 'link', true],
    ['before', '/b', 'link', true],
    ['after', '/b', '/a'],
    ['before', '/a', 'back-forward', false],
    ['after', '/a', '/b'],
  ])
  assert.deepEqual(errors, [])
})

test('navigateTo with replace swaps the page without a new history entry', async () => {
  const { assets, pages } = await app()
  const { dom } = await open(pages['/a'], { assets, pages })
  const length = dom.window.history.length
  dom.window.navigateTo('/b', { replace: true })
  await until(() => dom.window.document.querySelector('#b'))
  assert.equal(dom.window.location.pathname, '/b')
  assert.equal(dom.window.history.length, length)
})

test('with viewTransitions the swap runs in a view transition', async () => {
  const { assets, pages } = await app({ viewTransitions: true })
  const { dom, errors } = await open(pages['/a'], { assets, pages })
  assert.equal(dom.window.__transitions, 0, 'not on the first load')
  click(dom, '#to-b')
  await until(() => dom.window.document.querySelector('#b'))
  assert.equal(dom.window.__transitions, 1)
  assert.deepEqual(errors, [])

  const plain = await app()
  const other = await open(plain.pages['/a'], { assets: plain.assets, pages: plain.pages })
  click(other.dom, '#to-b')
  await until(() => other.dom.window.document.querySelector('#b'))
  assert.equal(other.dom.window.__transitions, 0, 'off unless asked for')
})

test('the devtools hear about page changes, full loads and destroyed instances', async () => {
  const { assets, pages } = await app()
  const { dom, reloads } = await open(pages['/a'], { assets, pages })
  const events = () => dom.window.__hookEvents.map((e) => ({ ...e }))
  click(dom, '#to-b')
  await until(() => events().some((e) => e.type === 'navigate'))
  const navigate = events().find((e) => e.type === 'navigate')
  assert.equal(new URL(navigate.url).pathname, '/b')
  assert.equal(navigate.trigger, 'link')
  assert.equal(typeof navigate.ms, 'number')
  // Page A and its Badge left the devtools tree.
  assert.deepEqual(
    events().filter((e) => e.type === 'unregister').map((e) => e.name).sort(),
    ['PageA', '__S0_Badge'],
  )
  click(dom, '#to-c')
  await until(() => reloads.length === 1)
  const reload = events().find((e) => e.type === 'reload')
  assert.match(reload.reason, /another app file/)
})

test('title and head tags follow client navigation: set by each page, removed with it', async () => {
  const { assets, options } = await app()
  const Tagged = `
page Tagged

title "{{ name }} · Site"

head
  <meta name="description" content="About {{ name }}">

state
  name: "Ada"

template
  <section id="tagged">{{ name }}</section>
`
  const pages = {
    '/a': await renderPageDocument(Tagged, { Badge }, options),
    '/b': await renderPageDocument(PageB, { Badge }, { ...options, props: { id: '7' } }),
  }
  const { dom, errors } = await open(pages['/a'], { assets, pages })
  const doc = dom.window.document
  const description = () => Array.from(doc.head.querySelectorAll('meta[name="description"]'), (m) => m.getAttribute('content'))
  assert.equal(doc.title, 'Ada · Site')
  assert.deepEqual(description(), ['About Ada'])
  click(dom, '#to-b')
  await until(() => doc.querySelector('#b'))
  assert.equal(doc.title, 'Page B')
  assert.deepEqual(description(), [], 'the last page\'s tags went with it')
  click(dom, '#to-a')
  await until(() => doc.querySelector('#tagged'))
  assert.equal(doc.title, 'Ada · Site')
  assert.deepEqual(description(), ['About Ada'])
  assert.deepEqual(errors, [])
})
