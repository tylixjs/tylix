import { test } from 'node:test'
import assert from 'node:assert/strict'
import { describePage } from './describePage.js'

test('describePage reads the route sections with file lines', () => {
  const source = `page PostShow
title "A post"
needs
    Auth
prefetch
    Posts.latest
permissions
    posts.view
meta
    id "posts.show"
    keepAlive true
    cache 10m
state
    n: 0
template
<p>{{ n }}</p>
`
  const page = describePage(source)
  assert.equal(page.name, 'PostShow')
  assert.equal(page.title, 'A post')
  assert.deepEqual(page.meta, { id: 'posts.show', keepAlive: true, cache: '10m' })
  assert.deepEqual(page.metaLines.id, { line: 10, column: 5 })
  assert.deepEqual(page.permissions, ['posts.view'])
  assert.deepEqual(page.needs, ['Auth'])
  assert.deepEqual(page.prefetch, ['Posts.latest'])
  assert.deepEqual(page.loads, [])
})

test('describePage: a page with only a template', () => {
  const page = describePage('page Plain\ntemplate\n<p>hi</p>\n')
  assert.deepEqual(page, { name: 'Plain', title: null, meta: {}, metaLines: {}, permissions: [], needs: [], prefetch: [], loads: [], search: null })
})

test('describePage: a syntax error names the file line', () => {
  assert.throws(() => describePage('page Bad\n\nstate\n    n: = 0\ntemplate\n<p></p>\n'), (err) => err.line === 4 || /line 4/.test(err.message))
})

test('describePage: the search section, normalized, with problems on their file line', () => {
  const page = describePage("page Posts\n\nsearch\n  page: { type: 'integer', default: 1 }\n  tags: 'string[]'\n\ntemplate\n<p></p>\n")
  assert.deepEqual(Object.keys(page.search), ['page', 'tags'])
  assert.equal(page.search.page.type, 'integer')
  assert.equal(page.search.page.default, 1)
  assert.equal(page.search.tags.array, true)
  assert.throws(() => describePage("page Bad\n\nsearch\n  q: 'text'\n\ntemplate\n<p></p>\n"), /\(line 4\)/)
})
