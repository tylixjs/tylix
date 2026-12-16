// `load` sections: data a page or component GETs from the API
// (loadOf in runtime/reactive.js). Server rendering and adoption are in
// ssr/renderOnServer.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { compileComponent as compileSfc } from '../compileComponent.js'
import { typecheckPage } from '../typecheckPage.js'
import { renderPageDocument } from '../renderPageDocument.js'
import { destroyInstance } from '../runtime/reactive.js'

function compileComponent(source, name) {
  const [head, markup] = source.split('\ntemplate\n')
  const script = head.replace(/^component \w+\n/, '')
  return compileSfc(`<script>\n${script}\n</script>\n<template>\n${markup}\n</template>`, name)
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

// fetch, answering from `routes` (path -> { status, body, delay }).
function fakeFetch(routes) {
  const sent = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    sent.push(String(url))
    const route = routes[String(url)] ?? { status: 404, body: { error: 'Not found' } }
    if (route.delay) await tick(route.delay)
    if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError')
    return new Response(JSON.stringify(route.body), { status: route.status ?? 200, headers: { 'content-type': 'application/json' } })
  }
  return { sent, restore: () => (globalThis.fetch = original) }
}

const SEARCH = `component Search

state
  q: "a"

load
  results: GET \`/api/search?q=\${this.q}\`

template
  <p id="out">{{ results.loading ? "…" : "" }}{{ results.data ? results.data.length : "none" }}</p>
`

function mount(source = SEARCH) {
  const { window } = new JSDOM()
  const compiled = compileComponent(source, 'Search')
  const { node, instance } = compiled.mount(window.document)
  window.document.body.appendChild(node)
  return { document: window.document, instance }
}

test('a component renders at once, loading, then shows the data', async () => {
  const api = fakeFetch({ '/api/search?q=a': { body: [1, 2, 3] } })
  try {
    const { document, instance } = mount()
    assert.equal(instance.results.loading, true)
    assert.equal(document.getElementById('out').textContent, '…none')
    await instance.__ready()
    assert.deepEqual(api.sent, ['/api/search?q=a'])
    assert.equal(document.getElementById('out').textContent, '3')
    assert.equal(instance.results.ok, true)
    assert.equal(instance.results.status, 200)
    assert.equal(instance.results.error, null)
    await instance.__ready()
    assert.equal(api.sent.length, 1, 'ready does not load twice')
  } finally {
    api.restore()
  }
})

test('once mounted, a change of what the URL reads loads again; an older answer is dropped', async () => {
  const api = fakeFetch({
    '/api/search?q=a': { body: [1] },
    '/api/search?q=ab': { body: [1, 2], delay: 30 },
    '/api/search?q=abc': { body: [1, 2, 3] },
  })
  try {
    const { document, instance } = mount()
    await instance.__ready()
    instance.__onMount()
    instance.q = 'ab'
    await tick()
    assert.equal(instance.results.loading, true)
    assert.equal(document.getElementById('out').textContent, '…1', 'the last data stays while loading')
    instance.q = 'abc'
    await tick(60)
    assert.deepEqual(api.sent, ['/api/search?q=a', '/api/search?q=ab', '/api/search?q=abc'])
    assert.equal(document.getElementById('out').textContent, '3', 'the slow answer to q=ab did not win')
  } finally {
    api.restore()
  }
})

test('refresh() loads the same URL again; a failure sets error and status', async () => {
  const routes = { '/api/search?q=a': { body: [1] } }
  const api = fakeFetch(routes)
  try {
    const { instance } = mount()
    await instance.__ready()
    routes['/api/search?q=a'] = { status: 500, body: { error: 'Database is down' } }
    const pending = instance.results.refresh()
    assert.equal(instance.results.loading, true)
    await pending
    assert.equal(api.sent.length, 2)
    assert.equal(instance.results.ok, false)
    assert.equal(instance.results.status, 500)
    assert.equal(instance.results.error, 'Database is down')
    assert.equal(instance.results.loading, false)
  } finally {
    api.restore()
  }
})

test('a URL of null loads nothing, until it becomes one', async () => {
  const api = fakeFetch({ '/api/posts/7': { body: { id: 7 } } })
  try {
    const { instance } = mount(`component Post

state
  id: null

load
  post: GET this.id ? \`/api/posts/\${this.id}\` : null

template
  <p>{{ post.data ? post.data.id : "-" }}</p>
`)
    assert.equal(instance.post.loading, false)
    await instance.__ready()
    assert.deepEqual(api.sent, [])
    instance.__onMount()
    instance.id = 7
    await tick(5)
    assert.deepEqual(api.sent, ['/api/posts/7'])
    assert.deepEqual(instance.post.data, { id: 7 })
    instance.id = null
    await tick()
    assert.equal(instance.post.data, null, 'back to nothing')
  } finally {
    api.restore()
  }
})

test('a page awaits its loads before it renders', async () => {
  const html = await renderPageDocument(`page P

load
  posts: "/api/posts"

template
  <ul>{{#each p in posts.data}}<li>{{ p.title }}</li>{{/each}}</ul>
`, {})
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/',
    beforeParse(w) {
      w.Response = Response
      w.fetch = async () => new Response(JSON.stringify([{ title: 'One' }, { title: 'Two' }]), { status: 200 })
    },
  })
  await new Promise((resolve) => dom.window.addEventListener('load', resolve))
  await tick(20)
  assert.equal(dom.window.document.querySelector('ul').textContent, 'OneTwo')
})

test('required: a page whose load answers 404 shows the not-found page; one that answers renders', async () => {
  const source = `page P

load
  post: "/api/posts/1" required
  extra: "/api/extra"

template
  <h1>{{ post.ok ? post.data.title : "none" }}</h1>
`
  const html = await renderPageDocument(source, {})
  const run = async (status) => {
    const dom = new JSDOM(html, {
      runScripts: 'dangerously',
      url: 'http://localhost/posts/1',
      beforeParse(w) {
        w.Response = Response
        w.__warned = []
        w.matchMedia = () => ({ matches: false })
        w.console.warn = (m) => w.__warned.push(String(m))
        w.fetch = async (url) =>
          String(url).endsWith('/extra')
            ? new Response('{"error":"Gone wrong"}', { status: 500 })
            : new Response(status === 200 ? '{"title":"One"}' : '{"error":"Post not found"}', { status })
      },
    })
    await new Promise((resolve) => dom.window.addEventListener('load', resolve))
    await tick(20)
    return dom.window
  }
  const missing = await run(404)
  assert.equal(missing.document.querySelector('h1'), null, 'the page is not shown')
  assert.deepEqual(missing.__warned, ['Tylix: load post answered 404: Post not found'])
  const found = await run(200)
  assert.equal(found.document.querySelector('h1').textContent, 'One', 'a load without required may fail')
  assert.deepEqual(found.__warned, [])
  // A first load that answers 5xx still renders: the server, when it
  // renders the page, answers with the error page instead.
  const broken = await run(503)
  assert.equal(broken.document.querySelector('h1').textContent, 'none')
})

test('required is only for pages', async () => {
  const page = `page P\n\ntemplate\n  <Post />\n`
  const Post = `component Post\n\nload\n  post: "/api/posts/1" required\n\ntemplate\n  <p></p>\n`
  await assert.rejects(
    () => renderPageDocument(page, { Post }),
    /load post \(line \d+\): "required" is for a page's own loads, which decide the page's answer\. In a component, check post\.error or post\.status\./,
  )
})

test('stream: nothing waits for it; it loads once the page is up', async () => {
  const api = fakeFetch({ '/api/feed': { body: [1, 2], delay: 20 } })
  try {
    const { document, instance } = mount(`component Feed

load
  feed: "/api/feed" stream

template
  <p id="out">{{ feed.loading ? "…" : feed.data.length }}</p>
`)
    const ready = instance.__ready()
    assert.equal(await Promise.race([ready, tick(5).then(() => 'waited')]), undefined, '__ready does not wait for it')
    assert.deepEqual(api.sent, ['/api/feed'], 'but it started')
    assert.equal(document.getElementById('out').textContent, '…')
    instance.__onMount()
    await tick(40)
    assert.equal(api.sent.length, 1, 'mounting does not load it again')
    assert.equal(document.getElementById('out').textContent, '2')
  } finally {
    api.restore()
  }
})

test('every: loads again while the tab is visible, and when it comes back', async () => {
  const routes = { '/api/clock': { body: 1 } }
  const api = fakeFetch(routes)
  const { window } = new JSDOM()
  let visibility = 'visible'
  Object.defineProperty(window.document, 'visibilityState', { get: () => visibility })
  globalThis.window = window
  try {
    const compiled = compileComponent(`component Clock

load
  now: "/api/clock" every 1s

template
  <p id="out">{{ now.data }}</p>
`, 'Clock')
    const { node, instance } = compiled.mount(window.document)
    window.document.body.appendChild(node)
    await instance.__ready()
    instance.__onMount()
    routes['/api/clock'] = { body: 2 }
    await tick(1100)
    assert.equal(api.sent.length, 2)
    assert.equal(window.document.getElementById('out').textContent, '2')
    visibility = 'hidden'
    await tick(1050)
    assert.equal(api.sent.length, 2, 'not while the tab is hidden')
    visibility = 'visible'
    window.document.dispatchEvent(new window.Event('visibilitychange'))
    assert.equal(api.sent.length, 3, 'at once when it comes back')
    destroyInstance(instance)
    await tick(1100)
    assert.equal(api.sent.length, 3, 'stops with the component')
  } finally {
    delete globalThis.window
    api.restore()
  }
})

test('load options: mistakes are compile errors', () => {
  const component = (line) => `<script>\nload\n  ${line}\n</script>\n<template>\n  <p></p>\n</template>`
  assert.throws(() => compileSfc(component('a: "/api/a" every 200ms'), 'C'), /load a \(line 2\): every 200ms is too often; load at most once a second/)
  assert.throws(() => compileSfc(component('a: "/api/a" every'), 'C'), /"every" takes a time, like every 30s/)
  assert.throws(() => compileSfc(component('a: "/api/a" stream stream'), 'C'), /"stream" is written twice/)
  assert.throws(() => compileSfc(component('a: "/api/a" required stream'), 'C'), /"required" waits for the answer .* use one/)
  assert.throws(() => compileSfc(component('a: "/api/a" sometimes'), 'C'), /unknown option "sometimes"; a load takes required, stream and every 30s/)
  assert.doesNotThrow(() => compileSfc(component('a: "/api/a" every 5m stream'), 'C'))
})

test('mistakes are compile errors', () => {
  const page = (load) => `<script>\nload\n  ${load}\n</script>\n<template>\n  <p></p>\n</template>`
  assert.throws(() => compileSfc(page('posts: POST "/api/posts"'), 'C'), /load only reads data, with GET\. Send a POST from an action/)
  assert.throws(() => compileSfc(page('posts "/api/posts"'), 'C'), /load posts: expected ':'/)
  assert.throws(
    () => compileSfc(`<script>\nstate\n  posts: []\n\nload\n  posts: "/api/posts"\n</script>\n<template>\n  <p></p>\n</template>`, 'C'),
    /"posts" is declared as both a state field and loaded data/,
  )
})

test('load is still an ordinary name elsewhere', async () => {
  const compiled = compileComponent(`component C

state
  load: 1

action
  load() {
    return 2
  }

template
  <p>x</p>
`.replace('state\n  load: 1\n\n', ''), 'C')
  assert.equal(new compiled.ComponentClass().load(), 2)
})

test('the checker types the data and checks the URL', () => {
  const diagnostics = typecheckPage(`page P

props
  id: number

load
  post(Post): GET \`/api/posts/\${this.id}\`
  bad: GET this.id * 2

action
  title() {
    const n: number = this.post.data.title
    const loading: boolean = this.post.loading
    return n && loading
  }

type Post = { id: number; title: string }

template
  <p>{{ post.data.title }} {{ post.error }} {{ post.data.nope }}</p>
`)
  const messages = diagnostics.map((d) => d.message)
  assert.ok(messages.some((m) => /'string' is not assignable to type 'number'/.test(m)), messages.join('\n'))
  assert.ok(messages.some((m) => /'number' is not assignable to type 'string \| false/.test(m)), messages.join('\n'))
  assert.ok(messages.some((m) => /Property 'nope' does not exist on type 'Post'/.test(m)), messages.join('\n'))
  assert.equal(messages.length, 3, messages.join('\n'))
})
