import { test } from 'node:test'
import assert from 'node:assert/strict'
import { groupRoutes } from './listFeatures.js'

test("a compiled backend's routes are grouped by the first segment after /api", () => {
  const r = (method, pattern) => ({ method, pattern })
  const groups = groupRoutes([
    r('GET', '/api/posts'),
    r('GET', '/api/posts/:id'),
    r('POST', '/api/login'),
    r('GET', '/api/auth/sessions'),
    r('GET', '/api/:tenant/stats'),
    r('GET', '/health'),
  ])
  assert.deepEqual([...groups.keys()], ['posts', 'login', 'auth', '/', '/health'])
  assert.equal(groups.get('posts').length, 2)
})
