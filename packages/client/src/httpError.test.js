import { test } from 'node:test'
import assert from 'node:assert/strict'
import { httpError, notFoundError, pickErrorPage } from './index.js'

test('pickErrorPage: the status first, then its family', () => {
  const pages = {
    '../pages/errors/4xx.tsx': { default: 'client' },
    '../pages/errors/5xx.tsx': { default: 'server' },
    '../pages/errors/503.tsx': { default: 'maintenance' },
    '../pages/errors/404.vue': { default: 'missing' },
  }
  assert.equal(pickErrorPage(pages, 503), 'maintenance')
  assert.equal(pickErrorPage(pages, 500), 'server')
  assert.equal(pickErrorPage(pages, 404), 'missing')
  assert.equal(pickErrorPage(pages, 403), 'client')
  assert.equal(pickErrorPage({}, 500), null)
  assert.equal(pickErrorPage({ './5XX.ts': { ServerError: 1 } }, 502).ServerError, 1, 'module without default')
})

test('httpError belongs to the URL it was sent with', () => {
  globalThis.__TYLIX_ERROR__ = { status: 403, code: '403', title: 't', message: 'm', requestId: '', path: '/admin' }
  try {
    assert.equal(httpError({ pathname: '/admin' }).status, 403)
    assert.equal(httpError({ pathname: '/' }), null)
    assert.equal(httpError(undefined).status, 403, 'no location (server): no path check')
  } finally {
    delete globalThis.__TYLIX_ERROR__
  }
  assert.equal(httpError({ pathname: '/admin' }), null)
})

test('notFoundError', () => {
  assert.deepEqual(notFoundError('/x'), {
    status: 404,
    code: '404',
    title: 'Page not found',
    message: "The page you're looking for doesn't exist or has been moved.",
    requestId: '',
    path: '/x',
  })
})
