import { test } from 'node:test'
import assert from 'node:assert/strict'
import jsdom from 'jsdom'
const { JSDOM, requestInterceptor } = jsdom
import { renderPageDocumentParts, renderSharedAssets, ASSETS_PATH } from './renderPageDocument.js'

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

const routes = [
  { id: 'index', path: '/' },
  { id: 'posts.index', path: '/posts', search: { page: { type: 'integer', default: 1, min: 1 }, status: { type: 'string', oneOf: ['draft', 'published'] } } },
  { id: 'posts.$id', path: '/posts/:id' },
]

const Posts = `
page Posts

search
  page: { type: 'integer', default: 1, min: 1 }
  status: ['draft', 'published']
  tag: 'string[]'

action
  next() {
    this.setSearch({ page: this.search.page + 1 })
  }
  clear() {
    this.setSearch({ status: null, tag: [] }, { replace: true })
  }
  open() {
    navigateTo({ to: 'posts.$id', params: { id: 7 }, hash: 'top' })
  }
  home() {
    navigateTo('index')
  }

template
  <section>
    <span id="page">{{ search.page }}</span>
    <span id="type">{{ typeof search.page }}</span>
    <span id="status">{{ search.status ?? 'any' }}</span>
    <span id="tags">{{ search.tag.join(',') }}</span>
    <span id="errors">{{ Object.keys(searchErrors).join(',') }}</span>
    <a id="link" href="{{ href('posts.$id', { id: 7 }) }}">post</a>
    <a id="paged" href="{{ href('posts.index', {}, { page: 3, status: 'draft' }) }}">page 3</a>
    <button id="next" onclick="{{ next }}">next</button>
    <button id="clear" onclick="{{ clear }}">clear</button>
    <button id="open" onclick="{{ open }}">open</button>
    <button id="home" onclick="{{ home }}">home</button>
  </section>
`

function site(assets) {
  const files = new Map(assets ? [
    [ASSETS_PATH + assets.runtime.file, assets.runtime.code],
    [ASSETS_PATH + assets.app.file, assets.app.code],
  ] : [])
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

async function open(html, url, assets) {
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    resources: site(assets),
    url,
    beforeParse(window) {
      window.__navigations = []
      window.__tylixTestNavigate = (href, options) => window.__navigations.push([href.replace('http://localhost', ''), options.replace === true])
    },
  })
  const start = Date.now()
  while (!dom.window.document.querySelector('#page')) {
    if (Date.now() - start > 2000) throw new Error('timed out waiting for the page')
    await new Promise((r) => setTimeout(r, 5))
  }
  return dom
}

const text = (dom, id) => dom.window.document.getElementById(id).textContent
const click = (dom, id) => dom.window.document.getElementById(id).click()

for (const mode of ['inline', 'assets']) {
  for (const engine of ['classic', 'router']) {
    test(`search values, setSearch, href and route IDs [${mode}, ${engine}]`, async () => {
      let html
      let assets = null
      if (mode === 'inline') {
        html = await renderPageDocument(Posts, {}, { ...base, routes, navigationEngine: engine })
      } else {
        assets = await renderSharedAssets({ capabilitiesDir: missing, navigationEngine: engine, routes })
        html = await renderPageDocument(Posts, {}, { ...base, assets })
      }
      const dom = await open(html, 'http://localhost/posts?page=2&status=bogus&tag=a&tag=b', assets)

      assert.equal(text(dom, 'page'), '2')
      assert.equal(text(dom, 'type'), 'number')
      // A value outside the rule falls back and is reported.
      assert.equal(text(dom, 'status'), 'any')
      assert.equal(text(dom, 'errors'), 'status')
      assert.equal(text(dom, 'tags'), 'a,b')

      const doc = dom.window.document
      assert.equal(doc.getElementById('link').getAttribute('href'), '/posts/7')
      // The target's rules leave the default out.
      assert.equal(doc.getElementById('paged').getAttribute('href'), '/posts?page=3&status=draft')

      click(dom, 'next')
      click(dom, 'clear')
      click(dom, 'open')
      click(dom, 'home')
      await new Promise((r) => setTimeout(r, 0))
      assert.deepEqual(dom.window.__navigations, [
        ['/posts?page=3&tag=a&tag=b', false],
        // page 2 stays; status removed; an empty list and page 1's default are left out.
        ['/posts?page=2', true],
        ['/posts/7#top', false],
        ['/', false],
      ])

      // href() is on window too, and a route ID without its params says so.
      assert.equal(dom.window.href('posts.index', {}, { page: 1 }), '/posts')
      assert.throws(() => dom.window.href('posts.$id'), /href\("posts\.\$id"\) needs "id"/)
      // A string that isn't a route ID is a URL, as before.
      assert.equal(dom.window.href('/elsewhere', null, { q: 'x y' }), '/elsewhere?q=x+y')
      dom.window.close()
    })
  }
}

test('a page without routes: href() passes URLs through, navigateTo() takes paths as before', async () => {
  const html = await renderPageDocument(Posts, {}, base)
  const dom = await open(html, 'http://localhost/posts', null)
  assert.equal(text(dom, 'page'), '1')
  assert.equal(text(dom, 'errors'), '')
  assert.equal(dom.window.href('/posts', null, { page: 2 }), '/posts?page=2')
  dom.window.close()
})

test('the search section is checked when the page compiles, naming the file line', async () => {
  const compile = (section) => renderPageDocument(`page P\n\nsearch\n${section}\n\ntemplate\n  <p></p>\n`, {}, base)
  await assert.rejects(compile(`  page: 'int'`), /unknown type "int".*\(line 4\)/)
  await assert.rejects(compile(`  page: 'integer'\n  page: 'string'`), /search page \(line 5\) is declared twice/)
  await assert.rejects(compile(`  page: someVariable`), /search page at line 4: a rule is plain data/)
  await assert.rejects(compile(`  page: { type: 'integer', default: 0, min: 1 }`), /default 0 breaks the rule.*\(line 4\)/)
  // A page's own `search` state and the section can't both be there.
  await assert.rejects(
    renderPageDocument(`page P\n\nstate\n  search: ''\n\nsearch\n  q: 'string'\n\ntemplate\n  <p></p>\n`, {}, base),
    /"search" is declared as both a state field and part of the search section/,
  )
})

test('a page without a search section keeps `search` free for its own state', async () => {
  const source = `page P\n\nstate\n  search: 'abc'\n\ntemplate\n  <p id="page">{{ search }}</p>\n`
  const dom = await open(await renderPageDocument(source, {}, base), 'http://localhost/?search=zzz', null)
  assert.equal(text(dom, 'page'), 'abc')
  dom.window.close()
})

test('a component has no search section: the page reads it and passes props', async () => {
  const Card = `component Card\n\nsearch\n  page: 'integer'\n\ntemplate\n  <p>{{ search.page }}</p>\n`
  const source = `page P\n\ntemplate\n  <Card />\n`
  await assert.rejects(renderPageDocument(source, { Card }, base), /a component has no search section/)
})
