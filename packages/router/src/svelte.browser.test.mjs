// Run by svelte.test.js with --conditions=browser (Svelte's browser build).
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { browser } from './dom.test.mjs'

const dom = browser('http://app.test/', {}, { body: '<div id="app"></div>' })
const { build, source, load } = await import('./svelte.fixture.test.mjs')
const { hydrate, mount, flushSync, tick } = await import('svelte')
const { createRouter, pages } = await import('./svelte.js')
const { dir, components: c } = await build('client')
try {
  const router = createRouter({ pages: source(pages, c), load })
  await router.ready()
  const doc = dom.window.document
  const app = mount(c.App, { target: doc.getElementById('app'), props: { router } })
  flushSync()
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
  await tick()
  assert.equal(doc.querySelector('h1').textContent, 'Posts page 2')
  assert.equal(doc.querySelector('h1').dataset.nav, 'idle')

  await router.navigate('/editor')
  await router.navigate('/')
  await tick()
  assert.equal(doc.getElementById('held').textContent, 'Leave for http://app.test/?')
  await router.proceed()
  await tick()
  assert.equal(doc.querySelector('h1').textContent, 'Home')
  void hydrate
  void app
} finally {
  await fs.rm(dir, { recursive: true, force: true })
  dom.close()
}
console.log('svelte browser: ok')
