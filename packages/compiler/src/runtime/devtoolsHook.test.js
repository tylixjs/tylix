// The devtools hook's route snapshots and navigation replay
// (runtime/devtoolsHook.js), in jsdom with a stand-in page and router.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import jsdom from 'jsdom'

// Values from the jsdom window, as plain objects of this realm.
const plain = (value) => JSON.parse(JSON.stringify(value))

const source = fs.readFileSync(new URL('./devtoolsHook.js', import.meta.url), 'utf-8')

function setup() {
  const dom = new jsdom.JSDOM('<!DOCTYPE html><body></body>', { url: 'https://app.test/posts?tab=new', runScripts: 'outside-only' })
  const { window } = dom
  window.eval(source)
  const hook = window.__TYLIX_DEVTOOLS_HOOK__
  // A client router: a click on a same-site link changes the address and
  // reports the new page; /broken fails.
  const visited = []
  window.document.addEventListener('click', (event) => {
    const a = event.target.closest('a')
    if (!a) return
    event.preventDefault()
    const url = new window.URL(a.href)
    visited.push(url.pathname)
    setTimeout(() => {
      if (url.pathname === '/broken') {
        window.dispatchEvent(new window.CustomEvent('tylix:navigateerror', { detail: { url: url.href } }))
        return
      }
      window.history.pushState(null, '', url.href)
      window.dispatchEvent(new window.CustomEvent('tylix:navigate', { detail: { url: url.href } }))
    }, 5)
  })
  return { window, hook, visited }
}

function page(hook, name, fields) {
  const instance = Object.assign({ __state: Object.fromEntries(Object.keys(fields).map((k) => [k, true])) }, fields)
  hook.register(instance, { kind: 'page', name })
  return instance
}

test('routeSnapshot() has the URL, route and the page state as JSON', () => {
  const { hook } = setup()
  hook.current({ id: 'posts', path: '/posts' })
  const p = page(hook, 'Posts', { count: 3, filter: { q: 'tylix' }, onPick: null })
  p.onPick = () => {} // functions can't be kept
  const snap = hook.routeSnapshot()
  assert.equal(snap.version, 1)
  assert.equal(snap.url, '/posts?tab=new')
  assert.deepEqual(plain(snap.route), { id: 'posts', path: '/posts', layouts: [] })
  assert.deepEqual(plain(snap.page), { name: 'Posts', state: { count: 3, filter: { q: 'tylix' } } })
  assert.doesNotThrow(() => JSON.stringify(snap))
})

test('restore() puts the state back on the same page, and refuses other sites', async () => {
  const { hook, visited } = setup()
  const p = page(hook, 'Posts', { count: 3 })
  const snap = JSON.stringify(hook.routeSnapshot())
  p.count = 9
  assert.deepEqual(plain(hook.restore(snap)), { ok: true })
  assert.equal(p.count, 3)
  assert.deepEqual(visited, []) // already there: no navigation

  // Elsewhere: it navigates first, then assigns.
  const other = JSON.parse(snap)
  other.url = '/drafts'
  other.page.state.count = 5
  hook.restore(other)
  await new Promise((r) => setTimeout(r, 30))
  assert.deepEqual(visited, ['/drafts'])
  assert.equal(p.count, 5)

  assert.equal(hook.restore({ url: '//evil.example/' }).ok, false)
  assert.equal(hook.restore({ url: 'https://evil.example/' }).ok, false)
  assert.equal(hook.restore({ url: '/\\evil.example/' }).ok, false)
  assert.equal(hook.restore('{nope').ok, false)
})

test('replay() walks the recorded navigations and times each', async () => {
  const { hook, visited, window } = setup()
  hook.navigation({ type: 'prefetch', url: 'https://app.test/a' })
  hook.navigation({ type: 'navigate', url: 'https://app.test/a' })
  hook.navigation({ type: 'navigate', url: 'https://other.example/x' }) // left out
  hook.navigation({ type: 'navigate', url: '/broken' })
  hook.navigation({ type: 'navigate', url: '/b?x=1' })
  const started = hook.replay(null, 0)
  assert.deepEqual(plain(started), { ok: true, total: 3 })
  assert.equal(hook.replay(null, 0).ok, false) // one at a time
  assert.equal(hook.snapshot().replay.running, true)
  for (let i = 0; i < 50 && hook.snapshot().replay.running; i++) await new Promise((r) => setTimeout(r, 10))
  const replay = hook.snapshot().replay
  assert.equal(replay.running, false)
  assert.deepEqual(visited, ['/a', '/broken', '/b'])
  assert.deepEqual(plain(replay.steps.map((s) => s.status)), ['completed', 'failed', 'completed'])
  assert.ok(replay.steps.every((s) => typeof s.ms === 'number'))
  assert.equal(window.location.pathname + window.location.search, '/b?x=1')
  assert.equal(window.document.querySelectorAll('a').length, 0) // its links are gone

  assert.equal(setup().hook.replay([], 0).ok, false) // nothing recorded
})
