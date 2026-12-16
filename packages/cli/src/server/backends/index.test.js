import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BACKENDS, backendDriver, compiledDrivers } from './index.js'
import { backendHttpError, describedRoutes, missingFromBackend, parseDescription } from './compiled.js'

const DRIVER_KEYS = ['name', 'label', 'toolchainName', 'buildCommand', 'releaseBuildCommand', 'firstBuildNote', 'dir', 'manifest', 'present', 'toolchain', 'toolchainVersion', 'build', 'compileErrors', 'binary', 'testCommand', 'watches', 'hints']

test('node has no driver; every other backend has one with the whole interface', () => {
  assert.equal(backendDriver('node'), null)
  assert.equal(backendDriver(undefined), null)
  assert.deepEqual(BACKENDS, ['node', ...compiledDrivers().map((d) => d.name)])
  for (const driver of compiledDrivers()) {
    assert.equal(backendDriver(driver.name), driver)
    for (const key of DRIVER_KEYS) assert.ok(driver[key] !== undefined, `${driver.name}.${key}`)
    for (const hint of ['jobs', 'schedule', 'seeders']) assert.equal(typeof driver.hints[hint], 'string', `${driver.name}.hints.${hint}`)
  }
})

test('an unknown backend names the ones that exist', () => {
  assert.throws(() => backendDriver('cobol'), /Unknown backend "cobol": use node, rust, go/)
})

test('a description must be version 1 with a routes list', () => {
  const ok = parseDescription('building...\n{"version":1,"routes":[{"method":"GET","pattern":"/api/x"}],"definitions":[]}\n')
  assert.equal(ok.routes.length, 1)
  assert.throws(() => parseDescription('{"version":2,"routes":[]}', 'bin'), /bin printed an unexpected route description/)
  assert.throws(() => parseDescription('panic!', 'bin'), /bin printed no route description/)
})

test('described routes carry the driver name as their source', () => {
  const validation = [{ field: 'title', rules: [{ rule: 'required' }] }]
  const [route, plain] = describedRoutes({ name: 'go' }, { routes: [{ method: 'POST', pattern: '/api/posts', auth: 1, body: 'NewPost', response: null, validation }, { method: 'GET', pattern: '/api/posts', auth: false, body: null, response: null }] })
  assert.deepEqual(route, { method: 'POST', pattern: '/api/posts', source: 'go', auth: true, body: 'NewPost', response: undefined, validation })
  assert.equal(plain.validation, undefined)
})

test('Node API routes the binary lacks are reported; internal ones are not', () => {
  const node = [
    { method: 'GET', pattern: '/api/posts' },
    { method: 'GET', pattern: '/api/_tylix/health' },
    { method: 'GET', pattern: '/about' },
    { method: 'POST', pattern: '/api/posts' },
  ]
  const missing = missingFromBackend(node, [{ method: 'GET', pattern: '/api/posts' }])
  assert.deepEqual(missing.map((r) => `${r.method} ${r.pattern}`), ['POST /api/posts'])
})

test("a binary's JSON error on a page request becomes the HttpError abort() throws", () => {
  const forbidden = backendHttpError({ statusCode: 403, headers: { 'content-type': 'application/json' } }, Buffer.from('{"error":"Not yours."}'))
  assert.equal(forbidden.name, 'HttpError')
  assert.equal(forbidden.status, 403)
  assert.equal(forbidden.message, 'Not yours.')
  assert.equal(forbidden.expose, true)
  assert.deepEqual(forbidden.headers, {})

  const down = backendHttpError(
    { statusCode: 503, headers: { 'retry-after': '120', 'x-request-id': 'r1', connection: 'close', 'set-cookie': ['a=1'] } },
    Buffer.from('not json'),
  )
  assert.equal(down.status, 503)
  assert.equal(down.expose, false)
  assert.equal(down.hasCustomMessage, false)
  assert.deepEqual(down.headers, { 'retry-after': '120', 'set-cookie': ['a=1'] })
})
