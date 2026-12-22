import { test } from 'node:test'
import assert from 'node:assert/strict'
import jsdom from 'jsdom'
const { JSDOM, requestInterceptor, VirtualConsole } = jsdom
import { renderPageDocumentParts, renderSharedAssets, ASSETS_PATH } from './renderPageDocument.js'

// Every page's own script file by URL path (named by its content, so pages
// never clash); the fake site serves them with the shared files.
const pageFiles = new Map()
// The page's own code: the file its <script src data-tylix-page> names.
function pageCode(html) {
  const src = /<script src="([^"]+)" data-tylix-page[^>]*><\/script>/.exec(html)?.[1]
  assert.ok(src, 'the page script is a file')
  return pageFiles.get(src)
}
async function renderPageDocument(...args) {
  const { html, page } = await renderPageDocumentParts(...args)
  if (page) pageFiles.set(ASSETS_PATH + page.file, page.code)
  return html
}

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
        const pathname = new URL(request.url).pathname
        const code = files.get(pathname) ?? pageFiles.get(pathname)
        return code === undefined
          ? new Response('not found', { status: 404 })
          : new Response(code, { headers: { 'Content-Type': 'text/javascript' } })
      }),
    ],
  }
}

async function open(html, { assets, pages, before }) {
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
      before?.(window)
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

async function app({ navigation = true, viewTransitions = false, engine = 'classic' } = {}) {
  const assets = await renderSharedAssets({ components: { Badge }, capabilitiesDir: missing, navigationEngine: engine })
  const options = { ...base, assets, navigation, viewTransitions, layout: Layout }
  const pages = {
    '/a': await renderPageDocument(PageA, { Badge }, options),
    '/b': await renderPageDocument(PageB, { Badge }, { ...options, props: { id: '7' } }),
    '/slow': await renderPageDocument(Slow, { Badge }, options),
    '/plain': await renderPageDocument(Plain, { Badge }, { ...options, layout: null }),
    // Page B again: the same title.
    '/b2': await renderPageDocument(PageB, { Badge }, { ...options, props: { id: '8' } }),
    // Built from different files (another deploy): needs a reload.
    '/c': (await renderPageDocument(PageB, { Badge }, { ...options, props: { id: 'c' } })).replace(
      assets.app.file,
      'app.000000000000.js',
    ),
  }
  return { assets, pages, options }
}

// Each navigation test runs on both engines (navigation.engine): the
// router engine (@tylix/router/native) keeps everything the classic one
// does.
const ENGINES = ['classic', 'router']
function both(name, fn) {
  for (const engine of ENGINES) test(`${name} [${engine}]`, () => fn(engine))
}

both('with assets the runtime, the app and the page are script files', async (engine) => {
  const { assets, pages } = await app({ engine })
  const html = pages['/a']
  assert.match(assets.runtime.file, /^runtime\.[0-9a-f]{12}\.js$/)
  assert.match(assets.app.file, /^app\.[0-9a-f]{12}\.js$/)
  assert.ok(html.includes(`<script src="${ASSETS_PATH}${assets.runtime.file}" data-tylix-asset="runtime"></script>`))
  assert.ok(html.includes(`<script src="${ASSETS_PATH}${assets.app.file}" data-tylix-asset="app"></script>`))
  assert.ok(!html.includes('<script data-tylix-page>'))
  const inline = pageCode(html)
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
  // The engine is in the runtime file: one file per engine. The router
  // engine is the default since 3.0.
  const router = await renderSharedAssets({ components: { Badge }, capabilitiesDir: missing, navigationEngine: 'router' })
  assert.equal(router.runtime.hash, one.runtime.hash)
  const classic = await renderSharedAssets({ components: { Badge }, capabilitiesDir: missing, navigationEngine: 'classic' })
  assert.notEqual(classic.runtime.hash, one.runtime.hash)
  assert.equal(classic.app.hash, one.app.hash)
  await assert.rejects(renderSharedAssets({ capabilitiesDir: missing, navigationEngine: 'fast' }), /navigation\.engine must be "classic" or "router", got "fast"/)
})

both('a page mounts from the shared files, and a component it imports differently is its own', async (engine) => {
  const { assets, options } = await app({ engine })
  const Other = Badge.replace('class="badge"', 'class="badge other"')
  const html = await renderPageDocument(PageA, { Badge: Other }, options)
  assert.ok(pageCode(html).includes('__C0_Badge'))
  const { dom, errors } = await open(html, { assets, pages: {} })
  await until(() => dom.window.document.querySelector('.badge'))
  assert.ok(dom.window.document.querySelector('.badge.other'))
  assert.deepEqual(errors, [])
})

both('a link swaps the page, keeps the layout and destroys the old page', async (engine) => {
  const { assets, pages } = await app({ engine })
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

both('a page from other asset files, or a link to a file, loads normally', async (engine) => {
  const { assets, pages } = await app({ engine })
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

both('without navigation, links are left to the browser', async (engine) => {
  const { assets, pages } = await app({ engine, navigation: false })
  const { dom, reloads } = await open(pages['/a'], { assets, pages })
  click(dom, '#to-b')
  await until(() => reloads.length === 1)
  assert.equal(dom.window.__fetches, undefined)
})

both('modified clicks and links with target are left to the browser', async (engine) => {
  const { assets, pages } = await app({ engine })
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

both('the new page is scrolled into place before its onMount finishes', async (engine) => {
  const { assets, pages } = await app({ engine })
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

both('a page without the layout replaces it, and the layout comes back after', async (engine) => {
  const { assets, pages } = await app({ engine })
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

both('tylix:beforenavigate can keep the page; tylix:navigate follows a page change', async (engine) => {
  const { assets, pages } = await app({ engine })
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

both('navigateTo with replace swaps the page without a new history entry', async (engine) => {
  const { assets, pages } = await app({ engine })
  const { dom } = await open(pages['/a'], { assets, pages })
  const length = dom.window.history.length
  dom.window.navigateTo('/b', { replace: true })
  await until(() => dom.window.document.querySelector('#b'))
  assert.equal(dom.window.location.pathname, '/b')
  assert.equal(dom.window.history.length, length)
})

both('with viewTransitions the swap runs in a view transition', async (engine) => {
  const { assets, pages } = await app({ engine, viewTransitions: true })
  const { dom, errors } = await open(pages['/a'], { assets, pages })
  assert.equal(dom.window.__transitions, 0, 'not on the first load')
  click(dom, '#to-b')
  await until(() => dom.window.document.querySelector('#b'))
  assert.equal(dom.window.__transitions, 1)
  assert.deepEqual(errors, [])

  const plain = await app({ engine })
  const other = await open(plain.pages['/a'], { assets: plain.assets, pages: plain.pages })
  click(other.dom, '#to-b')
  await until(() => other.dom.window.document.querySelector('#b'))
  assert.equal(other.dom.window.__transitions, 0, 'off unless asked for')
})

both('the devtools hear about page changes, full loads and destroyed instances', async (engine) => {
  const { assets, pages } = await app({ engine })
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

both('title and head tags follow client navigation: set by each page, removed with it', async (engine) => {
  const { assets, options } = await app({ engine })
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

// ---- the router engine only (navigation.engine: "router") ----

const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms))

test('router engine: navigateTo resolves to its status', async () => {
  const { assets, pages } = await app({ engine: 'router' })
  const { dom, errors } = await open(pages['/a'], { assets, pages })
  const { window } = dom
  const done = await window.navigateTo('/b')
  assert.deepEqual({ ...done }, { status: 'completed', url: 'http://localhost/b' })
  assert.ok(window.document.querySelector('#b'))

  let cancel = true
  window.addEventListener('tylix:beforenavigate', (e) => cancel && e.preventDefault())
  assert.equal((await window.navigateTo('/a')).status, 'cancelled')
  cancel = false

  // The server answered for another URL.
  const fetchPage = window.fetch
  window.fetch = async (href, init) => {
    const res = await fetchPage(href === '/moved' || href.endsWith('/moved') ? '/a' : href, init)
    return res
  }
  const moved = await window.navigateTo('/moved')
  assert.equal(moved.status, 'redirected')
  assert.equal(window.location.pathname, '/a')
  window.fetch = fetchPage

  // Another build: handed to a normal load.
  const other = await window.navigateTo('/c')
  assert.equal(other.status, 'reloaded')
  assert.match(other.reason, /another app file/)
  assert.deepEqual(errors, [])
})

test('router engine: a newer navigation supersedes one in flight and aborts its request', async () => {
  const { assets, pages } = await app({ engine: 'router' })
  const { dom, errors } = await open(pages['/a'], { assets, pages })
  const { window } = dom
  const fetchPage = window.fetch
  const signals = []
  window.fetch = async (href, init) => {
    signals.push(init.signal)
    if (href.endsWith('/b')) await settle(80)
    return fetchPage(href, init)
  }
  const first = window.navigateTo('/b')
  const second = window.navigateTo('/plain')
  assert.equal((await second).status, 'completed')
  assert.equal((await first).status, 'superseded')
  assert.equal(signals[0].aborted, true)
  assert.equal(window.location.pathname, '/plain')
  assert.ok(window.document.querySelector('#plain'))
  assert.equal(window.document.querySelector('#b'), null)
  assert.deepEqual(errors, [])
})

test('router engine: a leave guard blocks links, navigateTo, back and closing the tab', async () => {
  const { assets, pages } = await app({ engine: 'router' })
  const { dom, errors } = await open(pages['/a'], { assets, pages })
  const { window } = dom
  await window.navigateTo('/b')
  const seen = []
  const unblock = window.router.block((info) => {
    seen.push([info.trigger, info.url && new URL(info.url).pathname])
    return true
  })
  const before = window.__fetches

  click(dom, '#to-a')
  await settle()
  const blocked = await window.navigateTo('/a')
  assert.equal(blocked.status, 'blocked')
  assert.equal(window.__fetches, before, 'nothing fetched')
  assert.ok(window.document.querySelector('#b'))

  // Back: the address goes back to /b, the page stays.
  window.history.back()
  await until(() => seen.some(([trigger]) => trigger === 'back-forward'))
  await until(() => window.location.pathname === '/b')
  await settle()
  assert.equal(window.location.pathname, '/b')
  assert.ok(window.document.querySelector('#b'))

  const unload = new window.Event('beforeunload', { cancelable: true })
  window.dispatchEvent(unload)
  assert.equal(unload.defaultPrevented, true)
  assert.deepEqual(seen.map(([trigger]) => trigger), ['link', 'code', 'back-forward', 'unload'])

  // retry() goes past the guard.
  assert.equal((await blocked.retry()).status, 'completed')
  assert.ok(window.document.querySelector('#a'))
  unblock()
  const free = new window.Event('beforeunload', { cancelable: true })
  window.dispatchEvent(free)
  assert.equal(free.defaultPrevented, false)
  assert.deepEqual(errors, [])
})

test('router engine: focus moves to the new page, and router.state follows in templates', async () => {
  const assets = await renderSharedAssets({ components: { Badge }, capabilitiesDir: missing, navigationEngine: 'router' })
  const StatusLayout = Layout.replace('<main data-tylix-slot="true"></main>', '<p id="status">{{ router.state.status }}</p><main data-tylix-slot="true"></main>')
  const Heading = `
page Heading

title "Heading"

template
  <section id="heading"><h1>Hello</h1></section>
`
  const options = { ...base, assets, navigation: true, layout: StatusLayout }
  const pages = {
    '/a': await renderPageDocument(PageA, { Badge }, options),
    '/b': await renderPageDocument(PageB, { Badge }, { ...options, props: { id: '7' } }),
    '/plain': await renderPageDocument(Heading, { Badge }, options),
  }
  const { dom, errors } = await open(pages['/a'], { assets, pages })
  const { window } = dom
  const doc = window.document
  assert.equal(doc.querySelector('#status').textContent, 'idle')
  const fetchPage = window.fetch
  let release
  window.fetch = async (href, init) => {
    await new Promise((r) => (release = r))
    return fetchPage(href, init)
  }
  const going = window.navigateTo('/plain')
  await until(() => release)
  assert.equal(doc.querySelector('#status').textContent, 'loading')
  assert.equal(window.router.state.to, 'http://localhost/plain')
  release()
  await going
  assert.equal(doc.querySelector('#status').textContent, 'idle')
  assert.equal(doc.activeElement, doc.querySelector('#heading h1'), 'the first heading')
  assert.equal(doc.activeElement.getAttribute('tabindex'), '-1')

  window.fetch = fetchPage
  await window.navigateTo('/b')
  // No heading: the layout's slot, the page's container.
  assert.equal(doc.activeElement, doc.querySelector('main[data-tylix-slot]'))
  assert.equal(doc.getElementById('tylix-route-announcer').textContent, 'Page B')
  assert.deepEqual(errors, [])
})

test('router engine: tylix:navigateerror reports a failed request; transition: false skips the View Transition', async () => {
  const { assets, pages } = await app({ engine: 'router', viewTransitions: true })
  const { dom, reloads } = await open(pages['/a'], { assets, pages })
  const { window } = dom
  const failures = []
  window.addEventListener('tylix:navigateerror', (e) => failures.push(e.detail))

  await window.router.navigate({ to: '/b', transition: false })
  assert.equal(window.__transitions, 0)
  await window.router.navigate('/a')
  assert.equal(window.__transitions, 1)

  window.fetch = async () => {
    throw new TypeError('offline')
  }
  const result = await window.navigateTo('/b')
  assert.equal(result.status, 'reloaded')
  assert.equal(result.reason, 'the request failed')
  assert.equal(failures.length, 1)
  assert.equal(new URL(failures[0].url).pathname, '/b')
  assert.equal(new URL(failures[0].from).pathname, '/a')
  assert.equal(failures[0].trigger, 'code')
  assert.equal(failures[0].error.message, 'offline')
  await until(() => reloads.length === 1)
})

// ---- resilience (RT5) ----

test('router engine: another build fires tylix:updateavailable before the full load', async () => {
  const { assets, pages } = await app({ engine: 'router' })
  const { dom, reloads } = await open(pages['/a'], { assets, pages })
  const updates = []
  dom.window.addEventListener('tylix:updateavailable', (e) => updates.push(e.detail))
  const result = await dom.window.navigateTo('/c')
  assert.equal(result.status, 'reloaded')
  assert.equal(updates.length, 1)
  assert.equal(new URL(updates[0].url).pathname, '/c')
  assert.match(updates[0].reason, /another app file/)
  await until(() => reloads.length === 1)
})

test('router engine: a 503 or an offline browser asks tylix:navigateerror first; cancelling it keeps the page', async () => {
  const { assets, pages } = await app({ engine: 'router' })
  const { dom, reloads } = await open(pages['/a'], { assets, pages })
  const { window } = dom
  const failures = []
  let handle = true
  window.addEventListener('tylix:navigateerror', (e) => {
    failures.push(e.detail)
    if (handle) e.preventDefault()
  })
  window.fetch = async (href) => ({
    url: new URL(href, 'http://localhost').href,
    status: 503,
    headers: { get: (name) => (name.toLowerCase() === 'retry-after' ? '120' : 'text/html') },
    text: async () => '<h1>Back soon</h1>',
  })
  const down = await window.navigateTo('/b')
  assert.equal(down.status, 'failed')
  assert.equal(failures[0].status, 503)
  assert.equal(failures[0].retryAfter, '120')
  assert.match(failures[0].error.message, /maintenance/)
  assert.ok(window.document.querySelector('#a'), 'the page stays')
  assert.equal(window.location.pathname, '/a')

  Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => false })
  window.fetch = async () => {
    throw new TypeError('Failed to fetch')
  }
  const offline = await window.navigateTo('/b')
  assert.equal(offline.status, 'failed')
  assert.equal(offline.reason, 'the browser is offline')
  assert.equal(failures[1].offline, true)
  assert.equal(failures[1].status, 0)
  assert.equal(reloads.length, 0)

  // Nobody handles it: the browser loads the URL (and shows its own page).
  handle = false
  assert.equal((await window.navigateTo('/b')).status, 'reloaded')
  await until(() => reloads.length === 1)
  assert.ok(window.__hookEvents.some((e) => e.type === 'failed'))
})

test('router engine: prefetch keeps at most 20 pages, and hover prefetch backs off with Save-Data', async () => {
  const { assets, pages } = await app({ engine: 'router' })
  const { dom } = await open(pages['/a'], { assets, pages })
  const { window } = dom
  const count = () => window.__fetches || 0
  for (let i = 0; i < 25; i++) window.router.prefetch(`/p${i}`)
  assert.equal(count(), 25)
  window.router.prefetch('/p24')
  assert.equal(count(), 25, 'still kept')
  window.router.prefetch('/p0')
  assert.equal(count(), 26, 'the oldest went')

  const hover = () => window.document.querySelector('#to-b').dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }))
  Object.defineProperty(window.navigator, 'connection', { configurable: true, value: { saveData: true, effectiveType: '4g' } })
  hover()
  await settle(100)
  assert.equal(count(), 26)
  Object.defineProperty(window.navigator, 'connection', { configurable: true, value: { saveData: false, effectiveType: 'slow-2g' } })
  hover()
  await settle(100)
  assert.equal(count(), 26)
  Object.defineProperty(window.navigator, 'connection', { configurable: true, value: { saveData: false, effectiveType: '4g' } })
  hover()
  await until(() => count() === 27)
})

// ---- guards (RT5, contract/pages/guards.md) ----

// window.fetch answering `routes` first: { [path]: { status, json } } or a
// function (init) -> that; anything else goes to the pages.
function withRoutes(window, routes) {
  const pagesFetch = window.fetch
  const calls = []
  window.fetch = async (href, init = {}) => {
    const url = new URL(href, 'http://localhost')
    calls.push(`${init.method || 'GET'} ${url.pathname}${url.search}`)
    let answer = routes[url.pathname]
    if (typeof answer === 'function') answer = answer(init)
    if (!answer) return pagesFetch(href, init)
    return {
      ok: answer.status < 300,
      url: url.href,
      status: answer.status,
      headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null) },
      json: async () => answer.json,
      text: async () => JSON.stringify(answer.json),
    }
  }
  return calls
}

test('router engine: a guard\'s 401 refreshes once, then goes to the login page without a reload', async () => {
  const { assets, pages } = await app({ engine: 'router' })
  pages['/login'] = pages['/plain']
  const { dom, reloads, errors } = await open(pages['/a'], { assets, pages })
  const { window } = dom
  const before = []
  window.addEventListener('tylix:beforenavigate', (e) => before.push(new URL(e.detail.url).pathname))
  const calls = withRoutes(window, {
    '/admin': { status: 401, json: { error: 'Not authenticated.', guard: 'login', redirect: '/login?next=%2Fadmin%3Ftab%3D2' } },
    '/api/auth/refresh': { status: 401, json: { error: 'Not authenticated.' } },
  })
  const result = await window.navigateTo('/admin?tab=2')
  assert.equal(result.status, 'redirected')
  assert.equal(window.location.pathname + window.location.search, '/login?next=%2Fadmin%3Ftab%3D2')
  assert.ok(window.document.querySelector('#plain'))
  assert.deepEqual(calls, ['GET /admin?tab=2', 'POST /api/auth/refresh', 'GET /login?next=%2Fadmin%3Ftab%3D2'])
  assert.deepEqual(before, ['/admin'], 'one navigation for the visitor')
  assert.equal(reloads.length, 0)
  // Back goes to the page before, not to the guarded one.
  window.history.back()
  await until(() => window.document.querySelector('#a'))
  assert.deepEqual(errors, [])
})

test('router engine: after a refresh renews the session, the guarded page is asked for again', async () => {
  const { assets, pages } = await app({ engine: 'router' })
  const { dom, reloads } = await open(pages['/a'], { assets, pages })
  const { window } = dom
  let signedIn = false
  const calls = withRoutes(window, {
    '/b': () => (signedIn ? null : { status: 401, json: { guard: 'login', redirect: '/login?next=%2Fb' } }),
    '/api/auth/refresh': () => {
      signedIn = true
      return { status: 200, json: { ok: true } }
    },
  })
  const result = await window.navigateTo('/b')
  assert.equal(result.status, 'completed')
  assert.ok(window.document.querySelector('#b'))
  assert.deepEqual(calls, ['GET /b', 'POST /api/auth/refresh', 'GET /b'])
  assert.equal(reloads.length, 0)
})

test('router engine: a guard\'s 403 shows the forbidden screen at the page\'s address', async () => {
  const { assets, pages } = await app({ engine: 'router' })
  const { dom, reloads, errors } = await open(pages['/a'], { assets, pages })
  const { window } = dom
  withRoutes(window, {
    '/admin': { status: 403, json: { error: "You don't have access to this page.", guard: 'forbidden', required: ['posts.delete'] } },
  })
  const navigated = []
  window.addEventListener('tylix:navigate', (e) => navigated.push(new URL(e.detail.url).pathname))
  const result = await window.navigateTo('/admin')
  assert.equal(result.status, 'blocked')
  assert.equal(result.reason, 'forbidden')
  assert.equal(window.location.pathname, '/admin')
  const doc = window.document
  assert.match(doc.querySelector('#app [role="alert"]').textContent, /Needs: posts\.delete/)
  assert.equal(doc.querySelector('.shell'), null, 'the page and its layout went')
  assert.ok(window.__log.includes('A destroyed'))
  assert.equal(doc.title, 'You don’t have access to this page')
  assert.deepEqual(navigated, ['/admin'])
  assert.equal(reloads.length, 0)

  // And on to a page again.
  await window.navigateTo('/b')
  assert.ok(doc.querySelector('#b'))
  assert.ok(doc.querySelector('.shell'))
  assert.deepEqual(errors, [])
})

// ---- route data (RT5, contract/pages/navigation-data.md) ----

test('router engine: with ssr, a navigation answers the page\'s loads from /_tylix/nav', async () => {
  const { assets, pages, options } = await app({ engine: 'router' })
  const Item = `
page Item

title "Item"

load
  item: "/api/item"

template
  <p id="item">{{ item.ok ? item.data.name : "no" }}</p>
`
  pages['/item'] = await renderPageDocument(Item, { Badge }, options)
  const { dom, errors } = await open(pages['/a'], { assets, pages })
  const { window } = dom
  const calls = withRoutes(window, {
    '/_tylix/nav': { status: 200, json: { page: 'Item', loads: [['/api/item', 200, 'application/json', '{"name":"from nav"}', 1]] } },
    '/api/item': { status: 200, json: { name: 'from the network' } },
  })
  // Without ssr: no /_tylix/nav, the page loads its own data.
  await window.navigateTo('/item')
  await until(() => window.document.querySelector('#item')?.textContent === 'from the network')
  assert.deepEqual(calls.splice(0), ['GET /item', 'GET /api/item'])

  await window.navigateTo('/a')
  calls.length = 0
  // As after a server-rendered first page.
  window.eval('__tylixServerRendered = true')
  await window.navigateTo('/item?x=1')
  await until(() => window.document.querySelector('#item')?.textContent === 'from nav')
  assert.deepEqual(calls, ['GET /item?x=1', 'GET /_tylix/nav?url=%2Fitem%3Fx%3D1'])

  // A hover prefetch doesn't ask for data.
  calls.length = 0
  window.router.prefetch('/b')
  await settle()
  assert.deepEqual(calls, ['GET /b'])
  assert.deepEqual(errors, [])
})

test('router engine: with ssr, a navigation that uses a prefetched page still gets its loads from /_tylix/nav', async () => {
  const { assets, pages, options } = await app({ engine: 'router' })
  const Item = `
page Item

title "Item"

load
  item: "/api/item"

template
  <p id="item">{{ item.ok ? item.data.name : "no" }}</p>
`
  pages['/item'] = await renderPageDocument(Item, { Badge }, options)
  const { dom, errors } = await open(pages['/a'], { assets, pages })
  const { window } = dom
  const calls = withRoutes(window, {
    '/_tylix/nav': { status: 200, json: { page: 'Item', loads: [['/api/item', 200, 'application/json', '{"name":"from nav"}', 1]] } },
    '/api/item': { status: 200, json: { name: 'from the network' } },
  })
  // Without ssr the prefetched page is used as it is, and the page loads
  // its own data.
  window.router.prefetch('/item')
  await settle()
  assert.deepEqual(calls.splice(0), ['GET /item'])
  await window.navigateTo('/item')
  await until(() => window.document.querySelector('#item')?.textContent === 'from the network')
  assert.deepEqual(calls.splice(0), ['GET /api/item'])

  // With ssr the hover still fetches the page only; the click adds the
  // data, and the page isn't fetched a second time.
  await window.navigateTo('/a')
  calls.length = 0
  window.eval('__tylixServerRendered = true')
  window.router.prefetch('/item?x=1')
  await settle()
  assert.deepEqual(calls.splice(0), ['GET /item?x=1'])
  await window.navigateTo('/item?x=1')
  await until(() => window.document.querySelector('#item')?.textContent === 'from nav')
  assert.deepEqual(calls, ['GET /_tylix/nav?url=%2Fitem%3Fx%3D1'])
  assert.deepEqual(errors, [])
})

test('the router engine announces a page with the same title as the last one again', async () => {
  const { assets, pages } = await app({ engine: 'router' })
  const { dom, errors } = await open(pages['/a'], { assets, pages })
  const { document } = dom.window
  click(dom, '#to-b')
  await until(() => document.querySelector('#b'))
  const region = document.getElementById('tylix-route-announcer')
  await until(() => region.textContent === 'Page B')
  const heard = []
  new dom.window.MutationObserver(() => heard.push(region.textContent)).observe(region, { childList: true, characterData: true, subtree: true })
  const link = document.createElement('a')
  link.href = '/b2'
  link.id = 'to-b2'
  document.body.append(link)
  click(dom, '#to-b2')
  await until(() => dom.window.location.pathname === '/b2' && heard.includes('Page B'))
  assert.deepEqual(heard, ['', 'Page B'])
  assert.deepEqual(errors, [])
})

// Every observed link is in view until the test says otherwise.
function linksInView(window) {
  window.__observed = 0
  window.IntersectionObserver = class {
    constructor(callback) {
      this.callback = callback
      window.__scrollAway = () => this.links?.forEach((target) => callback([{ target, isIntersecting: false }]))
    }
    observe(target) {
      window.__observed++
      ;(this.links ??= new Set()).add(target)
      window.setTimeout(() => this.callback([{ target, isIntersecting: true }]), 0)
    }
    unobserve(target) {
      this.links?.delete(target)
    }
    disconnect() {
      this.links?.clear()
    }
  }
}
const inView = (window) => window.__hookEvents.filter((e) => e.type === 'prefetch' && e.inView).map((e) => new URL(e.url).pathname)

test('router engine: pages whose links stay in view are fetched once, before the click', async () => {
  const { assets, pages } = await app({ engine: 'router' })
  const { dom } = await open(pages['/a'], { assets, pages, before: linksInView })
  const { window } = dom
  await until(() => inView(window).includes('/b'))
  const fetched = inView(window)
  assert.equal(new Set(fetched).size, fetched.length, 'each page once')
  assert.ok(!fetched.includes('/a'), 'not the page on screen')
  const before = window.__fetches
  click(dom, '#to-b')
  await until(() => window.document.querySelector('#b'))
  await until(() => window.__hookEvents.some((e) => e.type === 'navigate'))
  assert.equal(window.__hookEvents.find((e) => e.type === 'navigate').prefetched, true)
  assert.equal(window.__fetches, before, 'the click used it')
})

test('router engine: links that scroll past, Save-Data and prefetch: "hover" fetch nothing ahead', async () => {
  const { assets, pages, options } = await app({ engine: 'router' })
  const past = await open(pages['/a'], { assets, pages, before: linksInView })
  await until(() => past.dom.window.__observed > 0)
  await settle(20)
  past.dom.window.__scrollAway()
  await settle(300)
  assert.deepEqual(inView(past.dom.window), [])

  const saving = await open(pages['/a'], {
    assets,
    pages,
    before(window) {
      linksInView(window)
      Object.defineProperty(window.navigator, 'connection', { value: { saveData: true } })
    },
  })
  const hoverOnly = await open(await renderPageDocument(PageA, { Badge }, { ...options, prefetch: 'hover' }), { assets, pages, before: linksInView })
  await settle(450)
  assert.deepEqual([inView(saving.dom.window), inView(hoverOnly.dom.window)], [[], []])
  assert.equal(hoverOnly.dom.window.__observed, 0)
})

test('router engine: at most 10 pages per page are fetched for links in view', async () => {
  const { assets, pages } = await app({ engine: 'router' })
  const { dom } = await open(pages['/a'], {
    assets,
    pages,
    before(window) {
      linksInView(window)
      window.addEventListener('DOMContentLoaded', () => {
        for (let i = 0; i < 30; i++) window.document.body.insertAdjacentHTML('beforeend', `<a href="/many/${i}">x</a>`)
      })
    },
  })
  await until(() => inView(dom.window).length >= 10)
  await settle(100)
  assert.equal(inView(dom.window).length, 10)
})
