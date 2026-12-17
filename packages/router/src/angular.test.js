import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fixture } from './angular.fixture.test.mjs'

// Server rendering with the real @angular/platform-server. The browser run
// is angular.browser.test.js (its own process: no server mode there).
const { App, source, load, r } = await fixture()
const { provideZonelessChangeDetection } = await import('@angular/core')
const { bootstrapApplication } = await import('@angular/platform-browser')
const { provideServerRendering, renderApplication } = await import('@angular/platform-server')

test('server render: the page, its params and data, active links', async () => {
  const router = r.createRouter({ pages: source(), url: '/posts/7', load })
  const html = await renderApplication(
    (context) => bootstrapApplication(App, { providers: [provideZonelessChangeDetection(), provideServerRendering(), r.provideTylixRouter(router)] }, context),
    { document: '<!doctype html><html><head></head><body><app-root></app-root></body></html>', url: '/posts/7' },
  )
  assert.match(html, /data-path="\/posts\/7"/)
  assert.match(html, /Post 7: Title 7/)
  assert.match(html, /<a href="\/posts" class="on">Posts<\/a>/)
  assert.match(html, /<a id="to-5" href="\/posts\/5">/)
  assert.deepEqual(Object.keys(router.serverData()), ['/api/posts/7'])
})
