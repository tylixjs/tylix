import { test } from 'node:test'
import assert from 'node:assert/strict'
import { browser } from './dom.test.mjs'
import { fixture } from './angular.fixture.test.mjs'

// The browser run, in jsdom (server rendering is angular.test.js).
const dom = browser('http://app.test/', {}, { body: '<app-root></app-root>' })
const { App, source, load, r } = await fixture()
const { provideZonelessChangeDetection } = await import('@angular/core')
const { bootstrapApplication } = await import('@angular/platform-browser')

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

test('browser: bootstraps on the first page, then links and code navigate in place', async () => {
  const router = r.createRouter({ pages: source(), load })
  const app = await bootstrapApplication(App, { providers: [provideZonelessChangeDetection(), r.provideTylixRouter(router)] })
  const doc = dom.window.document
  try {
    await settle()
    assert.equal(doc.querySelector('h1').textContent, 'Home')

    const navigated = dom.once('tylix:navigate')
    doc.getElementById('to-5').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    await navigated
    assert.equal(dom.window.location.pathname, '/posts/5')
    assert.equal(doc.querySelector('h1').textContent, 'Post 5: Title 5')
    assert.equal(doc.querySelector('#layout').dataset.path, '/posts/5')
    assert.equal(doc.activeElement, doc.querySelector('main h1'))
    assert.equal(doc.querySelector('nav a[href="/posts"]').className, 'on')

    await router.navigate({ to: 'posts.index', search: { page: 2 } })
    await settle()
    assert.equal(doc.querySelector('h1').textContent, 'Posts page 2')
    assert.equal(doc.querySelector('h1').dataset.nav, 'idle')

    await router.navigate('/editor')
    await router.navigate('/')
    await settle()
    assert.equal(doc.getElementById('held').textContent, 'Leave for http://app.test/?')
    await router.proceed()
    await settle()
    assert.equal(doc.querySelector('h1').textContent, 'Home')
  } finally {
    app.destroy()
    dom.close()
  }
})
