import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement as h, act } from 'react'
import { renderToString } from 'react-dom/server'
import { browser } from './dom.test.mjs'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const { createRouter, pages, RouterProvider, Outlet, Link, NavLink, Navigate, useParams, useLocation, useSearch, useRouteData, useBlocker, useNavigation, useMatches } = await import('./react.js')

function Layout() {
  const location = useLocation()
  return h('div', { id: 'layout', 'data-path': location.pathname }, [
    h('nav', { key: 'nav' }, [
      h(NavLink, { key: 'h', to: '/', end: true, className: ({ isActive }) => (isActive ? 'on' : 'off') }, 'Home'),
      h(NavLink, { key: 'p', to: 'posts.index', className: ({ isActive }) => (isActive ? 'on' : 'off') }, 'Posts'),
      h(Link, { key: 'x', to: 'posts.$id', params: { id: 5 }, id: 'to-5' }, 'Post 5'),
    ]),
    h('main', { key: 'main' }, h(Outlet)),
  ])
}
function Home() {
  return h('h1', null, 'Home')
}
function Posts() {
  const [search] = useSearch()
  const nav = useNavigation()
  return h('h1', { 'data-nav': nav.status }, `Posts page ${search.page ?? 1}`)
}
function Post() {
  const { id } = useParams()
  const data = useRouteData()
  const matches = useMatches()
  return h('h1', { 'data-matches': matches.length }, `Post ${id}: ${data.post.data.title}`)
}
function Editor() {
  const blocker = useBlocker(true)
  return h('div', null, [h('h1', { key: 'h' }, 'Editor'), blocker.state === 'blocked' && h('p', { key: 'p', id: 'held' }, `Leave for ${blocker.location}?`)])
}
function Old() {
  return h(Navigate, { to: '/posts' })
}

const source = () =>
  pages({
    './pages/_layout.jsx': { default: Layout },
    './pages/Index.jsx': { default: Home },
    './pages/posts/Index.jsx': { default: Posts },
    './pages/posts/[id].jsx': { default: Post, needs: ({ params }) => ({ post: `/api/posts/${params.id}` }) },
    './pages/Editor.jsx': { default: Editor },
    './pages/Old.jsx': { default: Old },
  })
const load = async (url) => ({ status: 200, data: { title: `Title ${url.split('/').pop()}` } })

test('server render: layout, page, params and data', async () => {
  const router = createRouter({ pages: source(), url: '/posts/7', load })
  await router.ready()
  const html = renderToString(h(RouterProvider, { router }))
  assert.match(html, /data-path="\/posts\/7"/)
  assert.match(html, /Post 7: Title 7/)
  assert.match(html, /data-matches="2"/)
  assert.match(html, /<a class="on" aria-current="page" href="\/posts">Posts<\/a>/)
  assert.match(html, /<a class="off" href="\/">Home<\/a>/)
})

test('server render: <Navigate> is the response redirect', async () => {
  const router = createRouter({ pages: source(), url: '/old' })
  await router.ready()
  renderToString(h(RouterProvider, { router }))
  assert.equal(router.redirect, '/posts')
})

test('browser: hydrates the server markup, then links navigate in place', async () => {
  const server = createRouter({ pages: source(), url: '/', load })
  await server.ready()
  const markup = renderToString(h(RouterProvider, { router: server }))
  const dom = browser('http://app.test/', {}, { body: `<div id="root">${markup}</div>` })
  const { hydrateRoot } = await import('react-dom/client')
  const errors = []
  try {
    const router = createRouter({ pages: source(), load })
    await router.ready()
    const doc = dom.window.document
    let root
    await act(async () => {
      root = hydrateRoot(doc.getElementById('root'), h(RouterProvider, { router }), { onRecoverableError: (e) => errors.push(e) })
    })
    assert.deepEqual(errors, [])
    assert.equal(doc.querySelector('h1').textContent, 'Home')

    await act(async () => {
      doc.getElementById('to-5').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
      await dom.once('tylix:navigate')
    })
    assert.equal(dom.window.location.pathname, '/posts/5')
    assert.equal(doc.querySelector('h1').textContent, 'Post 5: Title 5')
    assert.equal(doc.activeElement, doc.querySelector('main h1'))

    await act(async () => {
      await router.navigate({ to: 'posts.index', search: { page: 2 } })
    })
    assert.equal(doc.querySelector('h1').textContent, 'Posts page 2')
    assert.equal(doc.querySelector('h1').dataset.nav, 'idle')
    assert.equal(doc.querySelector('nav a[href="/posts"]').className, 'on')
    assert.equal(doc.querySelector('nav a[href="/"]').className, 'off')

    // useBlocker: the navigation waits until proceed().
    await act(async () => {
      await router.navigate('/editor')
    })
    await act(async () => {
      await router.navigate('/')
    })
    assert.equal(doc.getElementById('held').textContent, 'Leave for http://app.test/?')
    await act(async () => {
      await router.proceed()
    })
    assert.equal(doc.querySelector('h1').textContent, 'Home')
    await act(async () => root.unmount())
  } finally {
    dom.close()
  }
})
