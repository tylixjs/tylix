import { test } from 'node:test'
import assert from 'node:assert/strict'
import { browser } from './dom.test.mjs'

// Vue's DOM runtime keeps the `document` it sees when it loads: the
// browser comes first.
const dom = browser('http://app.test/', {}, { body: '<div id="app"></div>' })
const { createSSRApp, defineComponent, h, nextTick, ref } = await import('vue')
const { renderToString } = await import('vue/server-renderer')
const { createRouter, pages, RouterView, useParams, useRoute, useRouteData, useSearch, useBlocker, useNavigation } = await import('./vue.js')

const Layout = defineComponent({
  setup() {
    const route = useRoute()
    return () =>
      h('div', { id: 'layout', 'data-path': route.path }, [
        h('nav', [
          h(defineComponent({ render: () => null })),
          h(resolveLink(), { to: '/', end: true }, () => 'Home'),
          h(resolveLink(), { to: 'posts.index' }, () => 'Posts'),
          h(resolveLink(), { to: 'posts.$id', params: { id: 5 }, id: 'to-5' }, () => 'Post 5'),
        ]),
        h('main', [h(RouterView)]),
      ])
  },
})
let LinkComponent
const resolveLink = () => LinkComponent
const Home = defineComponent({ render: () => h('h1', 'Home') })
const Posts = defineComponent({
  setup() {
    const [search] = useSearch()
    const nav = useNavigation()
    return () => h('h1', { 'data-nav': nav.status }, `Posts page ${search.page ?? 1}`)
  },
})
const Post = defineComponent({
  setup() {
    const params = useParams()
    const data = useRouteData()
    return () => h('h1', `Post ${params.id}: ${data.value.post.data.title}`)
  },
})
const Editor = defineComponent({
  setup() {
    const dirty = ref(true)
    const blocker = useBlocker(dirty)
    return () => h('div', [h('h1', 'Editor'), blocker.state === 'blocked' ? h('p', { id: 'held' }, `Leave for ${blocker.location}?`) : null])
  },
})
const source = () =>
  pages({
    './pages/_layout.vue': { default: Layout },
    './pages/Index.vue': { default: Home },
    './pages/posts/Index.vue': { default: Posts },
    './pages/posts/[id].vue': { default: Post, needs: ({ params }) => ({ post: `/api/posts/${params.id}` }) },
    './pages/Editor.vue': { default: Editor },
  })
const load = async (url) => ({ status: 200, data: { title: `Title ${url.split('/').pop()}` } })
const App = defineComponent({ render: () => h(RouterView) })

async function serverHtml(url) {
  // A server router: `url` given.
  const router = createRouter({ pages: source(), url, load })
  await router.ready()
  const app = createSSRApp(App).use(router)
  LinkComponent = app.component('RouterLink')
  return renderToString(app)
}

test('server render: layout, page, params, data and active links', async () => {
  const html = await serverHtml('/posts/7')
  assert.match(html, /data-path="\/posts\/7"/)
  assert.match(html, /Post 7: Title 7/)
  assert.match(html, /<a href="\/posts" class="router-link-active" aria-current="page"?|<a href="\/posts" class="router-link-active">Posts<\/a>/)
  assert.match(html, /<a href="\/" class="">Home<\/a>/)
})

test('browser: hydrates, then links and code navigate in place', async () => {
  const markup = await serverHtml('/')
  dom.window.document.getElementById('app').innerHTML = markup
  const warnings = []
  const warn = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  try {
    const router = createRouter({ pages: source(), load })
    await router.ready()
    const app = createSSRApp(App).use(router)
    LinkComponent = app.component('RouterLink')
    app.mount(dom.window.document.getElementById('app'))
    const doc = dom.window.document
    assert.deepEqual(warnings.filter((w) => /mismatch/i.test(w)), [])
    assert.equal(doc.querySelector('h1').textContent, 'Home')

    const navigated = dom.once('tylix:navigate')
    doc.getElementById('to-5').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    await navigated
    assert.equal(dom.window.location.pathname, '/posts/5')
    assert.equal(doc.querySelector('h1').textContent, 'Post 5: Title 5')
    assert.equal(doc.activeElement, doc.querySelector('main h1'))

    await router.navigate({ to: 'posts.index', search: { page: 2 } })
    await nextTick()
    assert.equal(doc.querySelector('h1').textContent, 'Posts page 2')
    assert.equal(doc.querySelector('h1').dataset.nav, 'idle')
    assert.equal(doc.querySelector('nav a[href="/posts"]').className, 'router-link-active router-link-exact-active')

    await router.navigate('/editor')
    await router.navigate('/')
    await nextTick()
    assert.equal(doc.getElementById('held').textContent, 'Leave for http://app.test/?')
    await router.proceed()
    await nextTick()
    assert.equal(doc.querySelector('h1').textContent, 'Home')
    app.unmount()
  } finally {
    console.warn = warn
    dom.close()
  }
})
