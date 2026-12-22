import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { BUILT_IN_SCRIPT_HASHES, DEFAULT_CSP, NOT_READY_WARNING, TRUSTED_TYPES, cspHeaders, effectiveStrict, scriptHash, strictCsp } from './csp.js'
import { MAINTENANCE_LIVE_SCRIPT } from './maintenance.js'
import { STATUS_THEME_SCRIPT, renderStatusPage } from './statusPage.js'
import { Router } from '../router/Router.js'
import { Server } from './Server.js'

const scriptSrc = (policy) => policy.split('; ').find((d) => d.startsWith('script-src'))

test('scriptHash is the CSP source for an inline script', () => {
  assert.equal(scriptHash('a()'), `'sha256-${createHash('sha256').update('a()').digest('base64')}'`)
  assert.deepEqual(BUILT_IN_SCRIPT_HASHES, [scriptHash(STATUS_THEME_SCRIPT), scriptHash(MAINTENANCE_LIVE_SCRIPT)].sort())
  // The status page's script is that constant, byte for byte.
  assert.ok(renderStatusPage({ status: 404, title: 'Not found' }).includes(`<script>${STATUS_THEME_SCRIPT}</script>`))
})

test('strictCsp drops unsafe-inline from script-src and lists the hashes after self', () => {
  const strict = strictCsp(DEFAULT_CSP, ["'sha256-b'", "'sha256-a'", "'sha256-b'"])
  assert.equal(scriptSrc(strict), "script-src 'self' 'sha256-a' 'sha256-b' https://challenges.cloudflare.com")
  // Only script-src changes.
  assert.equal(strict.replace(scriptSrc(strict), ''), DEFAULT_CSP.replace(scriptSrc(DEFAULT_CSP), ''))
  // No script-src: one from default-src, second.
  assert.equal(strictCsp("default-src 'self' https://x; img-src *", []), "default-src 'self' https://x; script-src 'self' https://x; img-src *")
})

test('cspHeaders: the strict policy enforced by default, reported on request, custom and off as before', () => {
  const page = ["'sha256-page'"]
  const strict = strictCsp(DEFAULT_CSP, [...BUILT_IN_SCRIPT_HASHES, ...page])
  assert.deepEqual(cspHeaders({ mode: 'off' }, page), [])
  assert.deepEqual(cspHeaders({ mode: 'enforce' }, page), [['Content-Security-Policy', strict]])
  assert.deepEqual(cspHeaders({ mode: 'enforce', strict: 'report' }, page), [
    ['Content-Security-Policy', DEFAULT_CSP],
    ['Content-Security-Policy-Report-Only', strict],
  ])
  assert.deepEqual(cspHeaders({ mode: 'report-only' }, page), [['Content-Security-Policy-Report-Only', strict]])
  assert.deepEqual(cspHeaders({ mode: 'enforce', strict: 'off' }, page), [['Content-Security-Policy', DEFAULT_CSP]])
  assert.deepEqual(cspHeaders({ mode: 'enforce', policy: "default-src 'none'", custom: true }, page), [['Content-Security-Policy', "default-src 'none'"]])
  assert.ok(!scriptSrc(strict).includes("'unsafe-inline'"))
})

test('pages built before the strict policy get it reported, not enforced, with one warning', (t) => {
  const env = process.env.NODE_ENV
  t.after(() => {
    if (env === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = env
  })
  process.env.NODE_ENV = 'production'
  assert.equal(effectiveStrict('enforce', true), 'enforce')
  assert.equal(effectiveStrict('enforce', false), 'report')
  assert.equal(effectiveStrict('off', false), 'off')
  const warnings = []
  const logger = { info() {}, warn: (m) => warnings.push(m), error() {} }
  const old = new Server(new Router(), { cspMode: 'enforce', cspReady: false, logger, accessLog: false })
  assert.deepEqual(old.cspDefaultHeaders.map(([name]) => name), ['Content-Security-Policy', 'Content-Security-Policy-Report-Only'])
  assert.equal(old.cspDefaultHeaders[0][1], DEFAULT_CSP)
  assert.deepEqual(warnings, [NOT_READY_WARNING])
  // Nothing to warn about when it was asked to report, or reports anyway,
  // or in development (Vite's dev server, not an old build).
  new Server(new Router(), { cspMode: 'enforce', cspStrict: 'report', cspReady: false, logger, accessLog: false })
  new Server(new Router(), { cspMode: 'report-only', cspReady: false, logger, accessLog: false })
  process.env.NODE_ENV = 'development'
  new Server(new Router(), { cspMode: 'enforce', cspReady: false, logger, accessLog: false })
  assert.equal(warnings.length, 1)
})

test('the server sends them, with the bundle hashes, and a page adds its own before it is sent', async () => {
  const router = new Router()
  router.get('/plain', (req, res) => res.json({ ok: true }))
  router.get('/page', (req, res) => {
    res.allowInlineScripts?.(["'sha256-own'"])
    res.setHeader('Content-Type', 'text/html')
    res.end('<p>page</p>')
  })
  const server = new Server(router, { cspMode: 'enforce', cspStrict: 'report', cspScriptHashes: ["'sha256-bundle'"], logger: { info() {}, warn() {}, error() {} }, accessLog: false })
  const listening = server.listen(0)
  await new Promise((r) => listening.once('listening', r))
  const { port } = listening.address()
  const get = (p) =>
    new Promise((resolve, reject) => {
      http.get({ port, path: p }, (res) => {
        res.resume()
        res.on('end', () => resolve(res.headers))
      }).on('error', reject)
    })
  try {
    const plain = await get('/plain')
    assert.equal(plain['content-security-policy'], DEFAULT_CSP)
    assert.equal(plain['content-security-policy-report-only'], strictCsp(DEFAULT_CSP, [...BUILT_IN_SCRIPT_HASHES, "'sha256-bundle'"]))
    const page = await get('/page')
    assert.equal(page['content-security-policy-report-only'], strictCsp(DEFAULT_CSP, [...BUILT_IN_SCRIPT_HASHES, "'sha256-bundle'", "'sha256-own'"]))
  } finally {
    await new Promise((r) => listening.close(r))
  }
})

test('CSP_TRUSTED_TYPES goes at the end of the strict policy only', () => {
  const strict = strictCsp(DEFAULT_CSP, BUILT_IN_SCRIPT_HASHES)
  const on = { mode: 'enforce', trustedTypes: true }
  assert.deepEqual(cspHeaders(on), [['Content-Security-Policy', `${strict}; ${TRUSTED_TYPES}`]])
  assert.deepEqual(cspHeaders({ ...on, strict: 'report' }), [
    ['Content-Security-Policy', DEFAULT_CSP],
    ['Content-Security-Policy-Report-Only', `${strict}; ${TRUSTED_TYPES}`],
  ])
  assert.deepEqual(cspHeaders({ ...on, strict: 'off' }), [['Content-Security-Policy', DEFAULT_CSP]])
})

test('Cross-Origin-Resource-Policy and HSTS settings', () => {
  const logger = { info() {}, warn() {}, error() {} }
  const server = (options) => new Server(new Router(), { logger, accessLog: false, ...options })
  const policy = (s) => s.defaultHeaders.find(([name]) => name === 'Cross-Origin-Resource-Policy')?.[1]
  assert.equal(policy(server({})), 'same-origin')
  assert.equal(policy(server({ resourcePolicy: 'cross-origin' })), 'cross-origin')
  assert.equal(policy(server({ resourcePolicy: 'off' })), undefined)
  assert.throws(() => server({ resourcePolicy: 'any' }), /CROSS_ORIGIN_RESOURCE_POLICY must be/)
  assert.equal(server({}).hsts, 'max-age=31536000')
  assert.equal(server({ hsts: { includeSubDomains: true } }).hsts, 'max-age=31536000; includeSubDomains')
  assert.equal(server({ hsts: { preload: true } }).hsts, 'max-age=31536000; includeSubDomains; preload')
})
