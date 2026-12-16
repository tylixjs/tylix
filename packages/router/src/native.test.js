import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createNavigator, NAVIGATION_STATUSES } from './native.js'

// The .tyx runtime inlines this file into a classic script (packages/
// compiler, renderPageDocument.js): it may import nothing, and without its
// `export` keywords it must run as a function body.
test('native.js can be inlined: no imports, and it runs as a function body', () => {
  const source = fs.readFileSync(new URL('./native.js', import.meta.url), 'utf-8')
  assert.doesNotMatch(source, /^\s*import\s/m)
  const body = source.replace(/^export\s+/gm, '')
  const exported = new Function(`${body}\nreturn { createNavigator, NAVIGATION_STATUSES }`)()
  assert.equal(typeof exported.createNavigator, 'function')
  assert.deepEqual(exported.NAVIGATION_STATUSES, NAVIGATION_STATUSES)
})

test('the statuses', () => {
  assert.deepEqual(NAVIGATION_STATUSES, ['completed', 'redirected', 'cancelled', 'blocked', 'superseded', 'failed', 'reloaded'])
  assert.equal(typeof createNavigator, 'function')
})
