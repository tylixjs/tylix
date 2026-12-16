import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Router } from '@tylix/core'
import { accessAllows, createPageGuard, guardAnswer, isNavigationFetch, permissionMatches } from './pageGuard.js'

test('permissions match as @tylix/permissions and can() do', () => {
  assert.ok(permissionMatches('*', 'posts.edit'))
  assert.ok(permissionMatches('posts.*', 'posts.edit.own'))
  assert.ok(!permissionMatches('posts.*', 'posts'))
  assert.ok(permissionMatches('*.view', 'users.view'))
  assert.ok(permissionMatches('posts.edit, delete', 'posts.delete'))
  assert.ok(!permissionMatches('posts.edit', 'posts.edit.own'))
  assert.ok(!permissionMatches(null, 'a'))

  const access = { permissions: ['posts.*'], denied: ['posts.delete'] }
  assert.ok(accessAllows(access, 'posts.create'))
  assert.ok(!accessAllows(access, 'posts.delete'), 'a deny beats a grant')
  assert.ok(accessAllows({ superAdmin: true, denied: ['x'] }, 'x'))
  assert.ok(!accessAllows(null, 'x'))
  assert.ok(!accessAllows({ permissions: 'posts.*' }, 'posts.create'), 'a malformed snapshot allows nothing')
})

function appWith(me) {
  const router = new Router()
  router.get('/api/me', (req, res) => {
    const answer = me(req)
    res.status(answer.status)
    res.json(answer.body)
  })
  return createPageGuard(router)
}

test('the guard: no requirement, signed out, allowed, forbidden, and a failed check', async () => {
  const seen = []
  const guard = appWith((req) => {
    seen.push(req.headers.cookie ?? null)
    if (req.headers.cookie === 'tylix_access_token=ann') return { status: 200, body: { id: 1, access: { permissions: ['posts.create'] } } }
    if (req.headers.cookie === 'tylix_access_token=boom') return { status: 500, body: { error: 'down' } }
    return { status: 401, body: { error: 'Not authenticated.' } }
  })
  const req = (cookie, url = '/admin?tab=2') => ({ url, headers: { 'x-tylix-navigation': '1', ...(cookie ? { cookie } : {}) } })

  assert.equal(await guard(req(null), []), null, 'no permissions block: no check')
  assert.deepEqual(seen, [])
  assert.deepEqual(await guard(req(null), ['posts.create']), guardAnswer('login', { url: '/admin?tab=2' }))
  assert.equal(guardAnswer('login', { url: '/admin?tab=2' }).body.redirect, '/login?next=%2Fadmin%3Ftab%3D2')
  assert.equal(await guard(req('tylix_access_token=ann'), ['posts.create']), null)
  assert.deepEqual(await guard(req('tylix_access_token=ann'), ['posts.create', 'posts.delete']), {
    status: 403,
    body: { error: "You don't have access to this page.", guard: 'forbidden', required: ['posts.create', 'posts.delete'] },
  })
  // Fails closed: the page isn't sent when the check can't be made.
  assert.deepEqual(await guard(req('tylix_access_token=boom'), ['posts.create']), { status: 500, body: { error: "Couldn't check your access." } })
  // The visitor's cookie reached /api/me.
  assert.equal(seen.at(-1), 'tylix_access_token=boom')
})

test('an app without /api/me fails closed too', async () => {
  const guard = createPageGuard(new Router())
  assert.equal((await guard({ url: '/a', headers: {} }, ['x'])).status, 500)
  assert.equal(isNavigationFetch({ headers: { 'x-tylix-navigation': '1' } }), true)
  assert.equal(isNavigationFetch({ headers: {} }), false)
})
