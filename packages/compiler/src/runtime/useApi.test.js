// useApi renews the session when the access token has expired, as
// @tylix/client does for the other frontends.
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { useApi } from './useApi.js'

// The access token is valid after a renewal, and renewals work while
// `session` is true.
let calls, valid, session, refreshStatus
beforeEach(() => {
  calls = []
  valid = false
  session = true
  refreshStatus = null
  globalThis.window = { location: { href: 'https://app.test/page', origin: 'https://app.test' } }
  globalThis.fetch = async (url, options = {}) => {
    calls.push(`${options.method ?? 'GET'} ${url}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
    const answer = (status, body) => new Response(JSON.stringify(body), { status })
    if (url === '/api/auth/refresh') {
      if (refreshStatus) return answer(refreshStatus, {})
      valid = session
      return answer(session ? 200 : 401, {})
    }
    if (url === '/api/login') return answer(401, { error: 'Invalid email or password.' })
    return valid ? answer(200, { sent: options.body ?? null }) : answer(401, { error: 'Not signed in.' })
  }
})
afterEach(() => {
  delete globalThis.window
})

test('a 401 renews the session and sends the request again, body and all', async () => {
  const result = await useApi('/api/posts', { method: 'POST', body: { title: 'Hi' } })
  assert.equal(result.ok, true)
  assert.deepEqual(result.data, { sent: '{"title":"Hi"}' })
  assert.deepEqual(calls, ['POST /api/posts', 'POST /api/auth/refresh', 'POST /api/posts'])
})

test('requests that fail together share one renewal', async () => {
  const results = await Promise.all(['/api/a', '/api/b', '/api/c'].map((url) => useApi(url)))
  assert.ok(results.every((r) => r.ok))
  assert.equal(calls.filter((c) => c.includes('refresh')).length, 1)
})

test('signed out: the 401 is the answer, and the request is not repeated', async () => {
  session = false
  const result = await useApi('/api/me')
  assert.deepEqual([result.ok, result.status, result.error], [false, 401, 'Not signed in.'])
  assert.deepEqual(calls, ['GET /api/me', 'POST /api/auth/refresh'])
})

test('a request that is refused again after the renewal is not sent a third time', async () => {
  globalThis.fetch = async (url) => {
    calls.push(url)
    return new Response('{}', { status: url === '/api/auth/refresh' ? 200 : 401 })
  }
  assert.equal((await useApi('/api/me')).status, 401)
  assert.deepEqual(calls, ['/api/me', '/api/auth/refresh', '/api/me'])
})

test('no renewal for a wrong password, another site or refresh: false', async () => {
  assert.equal((await useApi('/api/login', { method: 'POST', body: {} })).error, 'Invalid email or password.')
  await useApi('https://other.test/api/me')
  await useApi('/api/me', { refresh: false })
  assert.deepEqual(calls, ['POST /api/login', 'GET https://other.test/api/me', 'GET /api/me'])
})

test('an app without the refresh route is asked for it once', async () => {
  refreshStatus = 404
  await useApi('/api/a')
  await useApi('/api/b')
  assert.deepEqual(calls, ['GET /api/a', 'POST /api/auth/refresh', 'GET /api/b'])
})
