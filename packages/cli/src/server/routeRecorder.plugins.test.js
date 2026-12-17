import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Router } from '@tylix/core'
import { createRouteRecorder, patternsOverlap } from './routeRecorder.js'

const AUTH_MARK = Symbol.for('tylix.requireAuth')
const requireAuth = Object.assign(() => {}, { [AUTH_MARK]: true })

test('patterns overlap when every segment could match', () => {
  assert.ok(patternsOverlap('/a/:id', '/a/b'))
  assert.ok(patternsOverlap('/:x', '/health'))
  assert.ok(!patternsOverlap('/a/b', '/a/c'))
  assert.ok(!patternsOverlap('/a', '/a/b'))
})

test('plugin routes never answer for protected routes, pages or Tylix paths', async () => {
  const router = new Router()
  const recorder = createRouteRecorder(router)
  const warn = console.warn
  const warnings = []
  console.warn = (m) => warnings.push(m)
  try {
    recorder.router.get('/api/admin/stats', requireAuth, () => {})
    recorder.router.get('/api/posts', () => {})
    recorder.setSource('plugin')
    recorder.setPlugin('acme')
    recorder.setGuardedPages(async () => [{ path: '/dashboard/:section', id: 'dashboard.$section' }])
    recorder.router.get('/api/admin/:what', () => {})
    recorder.router.get('/dashboard/billing', () => {})
    recorder.router.post('/dashboard/billing', () => {})
    recorder.router.get('/:slug', () => {})
    recorder.router.get('/_tylix/:file', () => {})
    recorder.router.post('/api/auth/sso', () => {})
    // Could match the app's protected GET /api/admin/stats.
    recorder.router.get('/api/:resource/:id', () => {})
    recorder.router.get('/acme/hello', () => {})
    await recorder.settle()
  } finally {
    console.warn = warn
  }
  assert.deepEqual(
    recorder.refused.map((r) => `${r.method} ${r.pattern}`),
    ['GET /api/admin/:what', 'GET /dashboard/billing', 'GET /:slug', 'GET /_tylix/:file', 'POST /api/auth/sso', 'GET /api/:resource/:id'],
  )
  assert.equal(warnings.length, 6)
  assert.match(recorder.refused[1].reason, /protected page \/dashboard\/:section/)
  assert.deepEqual(
    recorder.routes.filter((r) => r.source === 'plugin').map((r) => `${r.method} ${r.pattern}`),
    ['POST /dashboard/billing', 'GET /acme/hello'],
  )
  assert.ok(router.match('GET', '/acme/hello'))
  assert.ok(!router.match('GET', '/dashboard/billing'))
})
