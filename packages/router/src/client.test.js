import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pageTable, nearestFile } from './match.js'
import { createRouter, pages, toResult } from './client.js'
import { browser } from './dom.test.mjs'

const mod = (name, extra = {}) => ({ default: name, ...extra })

test('pageTable follows the native folder rules', () => {
  const table = pageTable([
    'Home.jsx',
    'posts/Index.jsx',
    'posts/[id].jsx',
    'posts/New.jsx',
    '_layout.jsx',
    'admin/_layout.jsx',
    '_not-found.jsx',
    'errors/4xx.jsx',
    'errors/500.jsx',
    'components/Card.jsx',
    'posts/components/Row.jsx',
    'notes.md',
  ])
  assert.deepEqual(
    table.pages.map((p) => [p.id, p.path, p.file, Boolean(p.alias)]),
    [
      ['home', '/home', 'Home.jsx', false],
      ['posts.index', '/posts', 'posts/Index.jsx', false],
      ['posts.new', '/posts/new', 'posts/New.jsx', false],
      ['posts.$id', '/posts/:id', 'posts/[id].jsx', false],
      ['home', '/', 'Home.jsx', true],
    ],
  )
  assert.deepEqual(table.layouts, ['_layout.jsx', 'admin/_layout.jsx'])
  assert.deepEqual(table.notFound, ['_not-found.jsx'])
  assert.deepEqual(table.errors, { '4xx': 'errors/4xx.jsx', 500: 'errors/500.jsx' })
  // An Index at "/" means no alias for Home.
  assert.equal(pageTable(['Index.jsx', 'Home.jsx']).pages.filter((p) => p.path === '/').length, 1)
  assert.equal(nearestFile(['_layout.jsx', 'admin/_layout.jsx'], 'admin/users/[id].jsx'), 'admin/_layout.jsx')
  assert.equal(nearestFile(['admin/_layout.jsx'], 'posts/Index.jsx'), null)
  assert.equal(nearestFile(['_not-found.jsx'], 'nope/deeper/'), '_not-found.jsx')
})

test('pages() reads a glob, lazy or eager', async () => {
  const source = pages({
    './pages/Index.jsx': () => Promise.resolve(mod('Home')),
    './pages/posts/[id].jsx': mod('Post'),
  })
  assert.deepEqual(source.pages.map((p) => p.path), ['/', '/posts/:id'])
  assert.equal((await source.load('posts/[id].jsx')).default, 'Post')
})

test('toResult gives the useApi shape', () => {
  assert.deepEqual(toResult({ status: 200, data: { a: 1 } }), { ok: true, status: 200, data: { a: 1 }, error: null, errors: null })
  assert.equal(toResult({ status: 404, data: { error: 'Not found.' } }).error, 'Not found.')
  const ready = { ok: false, status: 0, data: null, error: 'x', errors: null }
  assert.equal(toResult(ready), ready)
})

function appPages(extra = {}) {
  return pages({
    './pages/_layout.jsx': mod('Layout'),
    './pages/Index.jsx': mod('Home', { meta: { title: 'Home' } }),
    './pages/posts/Index.jsx': mod('Posts'),
    './pages/posts/[id].jsx': mod('Post', { needs: ({ params }) => ({ post: `/api/posts/${params.id}` }) }),
    './pages/_not-found.jsx': mod('NotFound'),
    ...extra,
  })
}

test('on the server: one URL, its params, search, layout, data', async () => {
  const asked = []
  const router = createRouter({
    pages: appPages(),
    url: '/posts/7?tab=a&tab=b',
    load: async (url) => {
      asked.push(url)
      return { status: 200, data: { id: 7 } }
    },
  })
  assert.equal(router.server, true)
  const state = await router.ready()
  assert.equal(state.page, 'Post')
  assert.equal(state.layout, 'Layout')
  assert.deepEqual(state.params, { id: '7' })
  assert.deepEqual(state.search, { tab: ['a', 'b'] })
  assert.deepEqual(state.route, { id: 'posts.$id', path: '/posts/:id', file: 'posts/[id].jsx', search: null })
  assert.equal(state.data.post.data.id, 7)
  assert.deepEqual(asked, ['/api/posts/7'])
  assert.deepEqual(router.serverData(), { '/api/posts/7': state.data.post })
  assert.deepEqual(state.matches.map((m) => m.file), ['_layout.jsx', 'posts/[id].jsx'])
})

test('an unknown URL shows the nearest not-found page', async () => {
  const router = createRouter({ pages: appPages(), url: '/nope/deeper' })
  const state = await router.ready()
  assert.equal(state.notFound, true)
  assert.equal(state.page, 'NotFound')
  assert.equal(state.layout, 'Layout')
  assert.equal(state.route, null)
})

test('a guard redirect on the server becomes the response redirect', async () => {
  const router = createRouter({
    pages: appPages({ './pages/Dashboard.jsx': mod('Dashboard', { meta: { auth: true } }) }),
    url: '/dashboard',
    guard: ({ meta, url }) => (meta.auth ? `/login?next=${encodeURIComponent(url)}` : null),
  })
  await router.ready()
  assert.equal(router.redirect, '/login?next=%2Fdashboard')
})

test("a page's search rules type the query; bad values fall back and are reported", async () => {
  const search = { page: { type: 'integer', default: 1, min: 1 }, status: ['active', 'draft'], tags: 'string[]', open: 'boolean' }
  let needsSaw = null
  const router = createRouter({
    pages: appPages({
      './pages/posts/Index.jsx': mod('Posts', {
        search,
        needs: ({ search: s }) => {
          needsSaw = s
          return null
        },
      }),
    }),
    url: '/posts?page=0&status=draft&tags=a&tags=b&open=1&ref=mail',
  })
  const state = await router.ready()
  assert.deepEqual(state.search, { page: 1, status: 'draft', tags: ['a', 'b'], open: true, ref: 'mail' })
  assert.deepEqual(state.searchErrors, { page: 'This field must be at least 1.' })
  assert.equal(needsSaw.page, 1)
  assert.equal(state.route.search.page.type, 'integer')

  // Pages without rules keep strings.
  const plain = await createRouter({ pages: appPages(), url: '/?page=2' }).ready()
  assert.deepEqual(plain.search, { page: '2' })
  assert.deepEqual(plain.searchErrors, {})
})

test('href builds paths from route IDs and paths', () => {
  const router = createRouter({ pages: appPages(), url: '/' })
  assert.equal(router.href('posts.$id', { id: 'a b' }), '/posts/a%20b')
  assert.equal(router.href({ to: 'posts.index', search: { page: 2 }, hash: 'top' }), '/posts?page=2#top')
  assert.equal(router.href('/posts'), '/posts')
  assert.throws(() => router.href('nope'), /no page with the route ID "nope"/)
})

test('in the browser: links navigate in place, back goes back, data loads first', async () => {
  const dom = browser('http://app.test/')
  try {
    const loads = []
    const router = createRouter({
      pages: appPages(),
      load: async (url) => {
        loads.push(url)
        return { status: 200, data: { id: url.split('/').pop() } }
      },
    })
    const seen = []
    router.subscribe((s) => seen.push(s.navigation.status))
    await router.ready()
    assert.equal(router.server, false)
    assert.equal(router.state.page, 'Home')
    const result = await router.navigate({ to: 'posts.$id', params: { id: 3 } })
    assert.equal(result.status, 'completed')
    assert.equal(dom.window.location.pathname, '/posts/3')
    assert.equal(router.state.page, 'Post')
    assert.equal(router.state.data.post.data.id, '3')
    assert.deepEqual(loads, ['/api/posts/3'])
    assert.ok(seen.includes('loading'))
    assert.equal(router.state.navigation.status, 'idle')
    assert.equal(router.isActive('/posts'), true)
    assert.equal(router.isActive('/posts', { end: true }), false)

    // A plain link click.
    const a = dom.window.document.createElement('a')
    a.href = '/posts'
    a.textContent = 'Posts'
    dom.window.document.body.appendChild(a)
    const navigated = dom.once('tylix:navigate')
    a.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    await navigated
    assert.equal(router.state.page, 'Posts')
    assert.equal(dom.window.location.pathname, '/posts')

    await router.setSearch({ page: 2 })
    assert.equal(dom.window.location.search, '?page=2')
    assert.deepEqual(router.state.search, { page: '2' })

    const back = dom.once('tylix:navigate')
    router.back()
    await back
    assert.equal(dom.window.location.pathname + dom.window.location.search, '/posts')
    assert.deepEqual(router.state.search, {})
    const back2 = dom.once('tylix:navigate')
    router.back()
    await back2
    assert.equal(router.state.page, 'Post')
  } finally {
    dom.close()
  }
})

test('in the browser: the first page uses the data the server embedded', async () => {
  const dom = browser('http://app.test/posts/9', { __TYLIX_DATA__: { '/api/posts/9': { ok: true, status: 200, data: { id: 9 }, error: null, errors: null } } })
  try {
    const router = createRouter({
      pages: appPages(),
      load: async () => {
        throw new Error('no fetch expected')
      },
    })
    await router.ready()
    assert.equal(router.state.data.post.data.id, 9)
  } finally {
    dom.close()
  }
})

test('in the browser: setSearch merges, and leaves defaults out of the URL', async () => {
  const dom = browser('http://app.test/posts?status=draft')
  try {
    const search = { page: { type: 'integer', default: 1 }, status: { type: 'string', oneOf: ['active', 'draft'], default: 'active' } }
    const router = createRouter({ pages: appPages({ './pages/posts/Index.jsx': mod('Posts', { search }) }) })
    await router.ready()
    assert.deepEqual(router.getState().search, { page: 1, status: 'draft' })
    await router.setSearch({ page: 3 })
    assert.equal(dom.window.location.pathname + dom.window.location.search, '/posts?page=3&status=draft')
    assert.equal(router.getState().search.page, 3)
    await router.setSearch((s) => ({ page: s.page - 2, status: 'active' }))
    assert.equal(dom.window.location.search, '')
    await router.setSearch({ status: null })
    assert.equal(router.getState().search.status, 'active')
  } finally {
    dom.close()
  }
})

test('in the browser: a blocker holds a navigation until proceed()', async () => {
  const dom = browser('http://app.test/')
  try {
    const router = createRouter({ pages: appPages() })
    await router.ready()
    let dirty = true
    const off = router.block(() => dirty)
    const held = await router.navigate('/posts')
    assert.equal(held.status, 'blocked')
    assert.equal(router.state.blocked.url, 'http://app.test/posts')
    assert.equal(dom.window.location.pathname, '/')
    router.reset()
    assert.equal(router.state.blocked, null)
    await router.navigate('/posts')
    const done = await router.proceed()
    assert.equal(done.status, 'completed')
    assert.equal(router.state.page, 'Posts')
    dirty = false
    off()
  } finally {
    dom.close()
  }
})

test('in the browser: a page that fails to load is a full load of the new build', async () => {
  const dom = browser('http://app.test/')
  try {
    const router = createRouter({
      pages: pages({
        './pages/Index.jsx': mod('Home'),
        './pages/Broken.jsx': () => Promise.reject(new Error('Failed to fetch dynamically imported module')),
      }),
    })
    await router.ready()
    const updates = []
    dom.window.addEventListener('tylix:updateavailable', (e) => updates.push(e.detail.reason))
    const errors = console.error
    console.error = () => {}
    let result
    try {
      result = await router.navigate('/broken')
    } finally {
      console.error = errors
    }
    assert.equal(result.status, 'reloaded')
    assert.deepEqual(updates, ['the page could not load'])
    assert.equal(dom.reloads.length, 1)
  } finally {
    dom.close()
  }
})

test('in the browser: a guard sends the visitor elsewhere in place', async () => {
  const dom = browser('http://app.test/')
  try {
    const router = createRouter({
      pages: appPages({ './pages/Dashboard.jsx': mod('Dashboard', { meta: { auth: true } }), './pages/Login.jsx': mod('Login') }),
      guard: ({ meta, url }) => (meta.auth ? `/login?next=${encodeURIComponent(url)}` : undefined),
    })
    await router.ready()
    const result = await router.navigate('/dashboard')
    assert.equal(result.status, 'redirected')
    assert.equal(dom.window.location.pathname + dom.window.location.search, '/login?next=%2Fdashboard')
    assert.equal(router.state.page, 'Login')
  } finally {
    dom.close()
  }
})
