// RT8 on hosted frontends: route groups, nested layouts, not-found pages
// inside groups, and each adapter rendering the layout chain.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pageTable, pageRoute, pageRouteId, withoutGroups } from './match.js'
import { createRouter, pages } from './client.js'

const mod = (name, extra = {}) => ({ default: name, ...extra })

function appPages() {
  return pages({
    './pages/_layout.jsx': mod('Root'),
    './pages/Index.jsx': mod('Home'),
    './pages/dash/_layout.jsx': mod('Dash', { meta: { nested: true, area: 'dash' } }),
    './pages/dash/Index.jsx': mod('DashIndex'),
    './pages/dash/reports/_layout.jsx': mod('Reports', { meta: { nested: true } }),
    './pages/dash/reports/[id].jsx': mod('Report'),
    './pages/other/_layout.jsx': mod('Other'),
    './pages/other/Index.jsx': mod('OtherIndex'),
    './pages/_marketing/_layout.jsx': mod('Marketing'),
    './pages/_marketing/Pricing.jsx': mod('Pricing'),
    './pages/_marketing/_not-found.jsx': mod('MarketingMissing'),
    './pages/_not-found.jsx': mod('Missing'),
    './pages/shop/_loading.jsx': mod('ShopLoading'),
  })
}

test('groups: a `_name` folder adds no segment to paths or route IDs', () => {
  assert.equal(pageRoute('_marketing/Pricing.jsx'), '/pricing')
  assert.equal(pageRouteId('_marketing/Pricing.jsx'), 'pricing')
  assert.equal(pageRoute('_app/settings/[tab].tsx'), '/settings/:tab')
  // A lone "_" is no group; nor is a file.
  assert.equal(pageRoute('_/About.tsx'), '/_/about')
  assert.equal(pageRoute('_Help.tsx'), '/_help')
  assert.equal(withoutGroups('_a/b/_c/_not-found.tsx'), 'b/_not-found.tsx')
  const table = pageTable(['_marketing/Pricing.jsx', '_marketing/_layout.jsx', 'shop/_loading.jsx', 'Index.jsx'])
  assert.deepEqual(table.pages.map((p) => p.path), ['/', '/pricing'])
  assert.deepEqual(table.layouts, ['_marketing/_layout.jsx'])
  assert.deepEqual(table.loading, ['shop/_loading.jsx'])
})

test('nested layouts: the chain goes up while each layout says nested', async () => {
  const at = async (url) => createRouter({ pages: appPages(), url }).ready()
  let state = await at('/dash/reports/7')
  assert.deepEqual(state.layouts, ['Root', 'Dash', 'Reports'])
  assert.equal(state.layout, 'Root')
  assert.deepEqual(state.matches.map((m) => m.file), ['_layout.jsx', 'dash/_layout.jsx', 'dash/reports/_layout.jsx', 'dash/reports/[id].jsx'])
  assert.equal(state.matches[1].meta.area, 'dash')

  state = await at('/dash')
  assert.deepEqual(state.layouts, ['Root', 'Dash'])
  // Without `nested`, the nearest layout replaces the ones above, as before.
  state = await at('/other')
  assert.deepEqual(state.layouts, ['Other'])
  assert.equal(state.layout, 'Other')
  state = await at('/')
  assert.deepEqual(state.layouts, ['Root'])

  // A group's layout wraps its pages.
  state = await at('/pricing')
  assert.equal(state.page, 'Pricing')
  assert.deepEqual(state.layouts, ['Marketing'])
})

test('not-found pages in a group stand for the folder above it; the one outside wins a tie', async () => {
  const state = await createRouter({ pages: appPages(), url: '/nope' }).ready()
  assert.equal(state.page, 'Missing')
  const only = pages({ './pages/_marketing/_not-found.jsx': mod('MarketingMissing'), './pages/Index.jsx': mod('Home') })
  const inGroup = await createRouter({ pages: only, url: '/nope' }).ready()
  assert.equal(inGroup.page, 'MarketingMissing')
})

test('React <Outlet /> and Vue <RouterView /> render every layout, then the page', async () => {
  const React = await import('react')
  const { renderToString } = await import('react-dom/server')
  const { RouterProvider, Outlet } = await import('./react.js')
  const h = React.createElement
  const layout = (cls) => () => h('section', { className: cls }, h(Outlet))
  const reactPages = pages({
    './pages/_layout.jsx': { default: layout('root') },
    './pages/dash/_layout.jsx': { default: layout('dash'), meta: { nested: true } },
    './pages/dash/Index.jsx': { default: () => h('p', null, 'dash page') },
  })
  const router = createRouter({ pages: reactPages, url: '/dash' })
  await router.ready()
  assert.equal(renderToString(h(RouterProvider, { router }, h(Outlet))), '<section class="root"><section class="dash"><p>dash page</p></section></section>')

  const { createSSRApp, h: vh, defineComponent } = await import('vue')
  const { renderToString: vueString } = await import('vue/server-renderer')
  const { createRouter: createVueRouter, RouterView } = await import('./vue.js')
  const vlayout = (cls) => defineComponent({ render: () => vh('section', { class: cls }, [vh(RouterView)]) })
  const vueRouter = createVueRouter({
    pages: pages({
      './pages/_layout.vue': { default: vlayout('root') },
      './pages/dash/_layout.vue': { default: vlayout('dash'), meta: { nested: true } },
      './pages/dash/Index.vue': { default: defineComponent({ render: () => vh('p', 'dash page') }) },
    }),
    url: '/dash',
  })
  await vueRouter.ready()
  const app = createSSRApp({ render: () => vh(RouterView) })
  app.use(vueRouter)
  assert.equal(await vueString(app), '<section class="root"><section class="dash"><p>dash page</p></section></section>')
})

test('Svelte: the recursive snippet renders every layout, then the page', async () => {
  const { default: fs } = await import('node:fs/promises')
  const { default: path } = await import('node:path')
  const { fileURLToPath, pathToFileURL } = await import('node:url')
  const { compile } = await import('svelte/compiler')
  const here = path.dirname(fileURLToPath(import.meta.url))
  const dir = path.join(here, '.tmp-svelte-nesting')
  const sources = {
    App: `<script>
  import { setRouter, useView } from '../svelte.js'
  let { router } = $props()
  setRouter(router)
  const view = useView()
</script>
{#snippet nest(i)}
  {#if i < $view.layouts.length}
    {@const Layout = $view.layouts[i]}
    <Layout>{@render nest(i + 1)}</Layout>
  {:else if $view.page}
    {@const Page = $view.page}
    <Page />
  {/if}
{/snippet}
{@render nest(0)}`,
    Root: `<script>let { children } = $props()</script><section class="root">{@render children()}</section>`,
    Dash: `<script>let { children } = $props()</script><section class="dash">{@render children()}</section>`,
    Page: `<p>dash page</p>`,
  }
  await fs.mkdir(dir, { recursive: true })
  try {
    const c = {}
    for (const [name, source] of Object.entries(sources)) {
      await fs.writeFile(path.join(dir, `${name}.js`), compile(source, { generate: 'server', filename: `${name}.svelte` }).js.code)
      c[name] = (await import(pathToFileURL(path.join(dir, `${name}.js`)).href)).default
    }
    const { render } = await import('svelte/server')
    const { createRouter: createSvelteRouter } = await import('./svelte.js')
    const router = createSvelteRouter({
      pages: pages({
        './pages/_layout.svelte': { default: c.Root },
        './pages/dash/_layout.svelte': { default: c.Dash, meta: { nested: true } },
        './pages/dash/Index.svelte': { default: c.Page },
      }),
      url: '/dash',
    })
    await router.ready()
    const { body } = await render(c.App, { props: { router } })
    assert.match(body.replace(/<!--[^>]*-->/g, ''), /<section class="root"><section class="dash"><p>dash page<\/p><\/section><\/section>/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('Angular: injectOutlet() renders every layout, then the page', async () => {
  await import('@angular/compiler')
  const { Component, provideZonelessChangeDetection } = await import('@angular/core')
  const { NgComponentOutlet } = await import('@angular/common')
  const { bootstrapApplication } = await import('@angular/platform-browser')
  const { provideServerRendering, renderApplication } = await import('@angular/platform-server')
  const r = await import('./angular.js')
  class Level {
    outlet = r.injectOutlet()
  }
  const outlet = '<ng-container *ngComponentOutlet="outlet.component(); injector: outlet.injector" />'
  const App = Component({ selector: 'app-root', imports: [NgComponentOutlet], template: outlet })(class extends Level {})
  const Root = Component({ selector: 'app-rootl', imports: [NgComponentOutlet], template: `<section class="root">${outlet}</section>` })(class extends Level {})
  const Dash = Component({ selector: 'app-dash', imports: [NgComponentOutlet], template: `<section class="dash">${outlet}</section>` })(class extends Level {})
  const Page = Component({ selector: 'app-page', template: '<p>dash page</p>' })(class {})
  const router = r.createRouter({
    pages: r.pages({
      './pages/_layout.ts': { default: Root },
      './pages/dash/_layout.ts': { default: Dash, meta: { nested: true } },
      './pages/dash/Index.ts': { default: Page },
    }),
    url: '/dash',
  })
  const html = await renderApplication(
    (context) => bootstrapApplication(App, { providers: [provideZonelessChangeDetection(), provideServerRendering(), r.provideTylixRouter(router)] }, context),
    { document: '<!doctype html><html><head></head><body><app-root></app-root></body></html>', url: '/dash' },
  )
  assert.match(html.replace(/<!--[^>]*-->/g, ''), /<section class="root"><app-dash[^>]*><section class="dash"><app-page[^>]*><p>dash page<\/p><\/app-page><\/section><\/app-dash><\/section>/)
})
