import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BACKENDS, backendDriver, compiledDrivers } from './index.js'
import { describedRoutes, missingFromBackend, parseDescription } from './compiled.js'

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
  const [route] = describedRoutes({ name: 'go' }, { routes: [{ method: 'POST', pattern: '/api/posts', auth: 1, body: 'NewPost', response: null }] })
  assert.deepEqual(route, { method: 'POST', pattern: '/api/posts', source: 'go', auth: true, body: 'NewPost', response: undefined })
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
