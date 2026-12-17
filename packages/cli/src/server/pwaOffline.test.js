import { test } from 'node:test'
import assert from 'node:assert/strict'
import { offlinePageRoutes } from './pwa.js'

test('offline pages: URLs, patterns for params, guarded pages refused', () => {
  const page = (path, meta = {}, extra = {}) => ({ id: path, path, params: [...path.matchAll(/:(\w+)/g)].map((m) => m[1]), meta, permissions: [], source: `app/pages${path}.tyx`, ...extra })
  const { urls, patterns, problems } = offlinePageRoutes([
    page('/about', { offline: true }),
    page('/docs/:slug', { offline: true }),
    page('/a.b/:x', { offline: true }),
    page('/contact'),
    page('/admin', { offline: true }, { permissions: ['admin'] }),
    page('/me', { offline: true, auth: true }),
  ])
  assert.deepEqual(urls, ['/about'])
  assert.deepEqual(patterns, ['^/docs/[^/]+$', '^/a\\.b/[^/]+$'])
  assert.deepEqual(problems.map((p) => p.code), ['offline-guarded', 'offline-guarded'])
})
