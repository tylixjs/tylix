// The router contract (contract/router/vectors.json) through the server
// Router: the same answers as @tylix/router's matcher and the Rust and Go
// page matchers. A bad escape in a matched param throws URIError, which
// Server.fail answers with 400.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { Router } from './Router.js'

const vectors = JSON.parse(fs.readFileSync(new URL('../../../../contract/router/vectors.json', import.meta.url), 'utf8'))

test('contract: matching, through the server Router', () => {
  for (const group of vectors.matching) {
    const router = new Router()
    group.routes.forEach((path, i) => router.get(path, () => i))
    for (const { path, expect } of group.cases) {
      const what = `${group.name}: ${JSON.stringify(path)}`
      if (expect?.error) {
        assert.throws(() => router.match('GET', path), URIError, what)
        continue
      }
      const hit = router.match('GET', path)
      const got = hit ? { route: group.routes.indexOf(hit.route.pattern), params: { ...hit.params } } : null
      assert.deepEqual(got, expect, what)
      // The query string is not part of the path.
      if (expect) assert.equal(router.match('GET', `${path}?x=1`)?.route.pattern, group.routes[expect.route], what)
    }
  }
})

test('routes of another method never answer', () => {
  const router = new Router()
  router.post('/posts/:id', () => {})
  router.get('/posts/new', () => {})
  assert.equal(router.match('GET', '/posts/7'), null)
  assert.equal(router.match('POST', '/posts/7').params.id, '7')
  assert.equal(router.match('get', '/posts/new').route.pattern, '/posts/new')
})
