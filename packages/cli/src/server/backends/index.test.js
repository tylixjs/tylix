import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BACKENDS, backendDriver, compiledDrivers } from './index.js'
import { backendHttpError, createBackendSupervisor, describedRoutes, missingFromBackend, parseDescription } from './compiled.js'

const DRIVER_KEYS = ['name', 'label', 'toolchainName', 'buildCommand', 'releaseBuildCommand', 'firstBuildNote', 'dir', 'outputDir', 'manifest', 'present', 'toolchain', 'toolchainVersion', 'build', 'compileErrors', 'binary', 'testCommand', 'watches', 'hints']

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
  assert.deepEqual(route, { method: 'POST', pattern: '/api/posts', source: 'go', auth: true, permissions: [], upload: undefined, body: 'NewPost', response: undefined, validation })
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

// Cargo's target/ has thousands of folders, and the system limits how many
// can be watched.
test('a saved source file rebuilds the backend, build output is not watched', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-backend-watch-'))
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}')
  for (const folder of ['src/routes', 'target/debug']) fs.mkdirSync(path.join(dir, 'server', folder), { recursive: true })
  let builds = 0
  const backend = createBackendSupervisor(
    {
      name: 'fake',
      label: 'Fake',
      dir: () => 'server',
      outputDir: 'target',
      build: async () => (builds++, { ok: false, output: 'broken' }),
      compileErrors: (output) => output,
      watches: (rel) => rel.endsWith('.rs'),
    },
    dir,
    { log: () => {} },
  )
  const settled = () => new Promise((r) => setTimeout(r, 500))
  try {
    await backend.start()
    assert.equal(builds, 1)
    fs.writeFileSync(path.join(dir, 'server/target/debug/made.rs'), 'x')
    fs.writeFileSync(path.join(dir, 'server/src/notes.txt'), 'x')
    await settled()
    assert.equal(builds, 1)
    fs.writeFileSync(path.join(dir, 'server/src/routes/posts.rs'), 'x')
    await settled()
    assert.equal(builds, 2)
  } finally {
    await backend.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// Saving a file and stopping tylix dev before the rebuild was done left the
// new binary running with nobody to stop it.
test('a rebuild that ends after close() does not start the backend', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-backend-close-'))
  const started = path.join(dir, 'started')
  const bin = path.join(dir, 'app.mjs')
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}')
  fs.mkdirSync(path.join(dir, 'server'))
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
import fs from 'node:fs'
import http from 'node:http'
if (process.env.TYLIX_DESCRIBE) {
  console.log('{"version":1,"routes":[]}')
} else {
  fs.writeFileSync(${JSON.stringify(started)}, String(process.pid))
  http.createServer((req, res) => res.end('ok')).listen(Number(process.env.PORT))
}
`,
    { mode: 0o755 },
  )

  const run = async (closeBeforeStart) => {
    let asked = 0
    const backend = createBackendSupervisor(
      {
        name: 'fake',
        label: 'Fake',
        dir: () => 'server',
        outputDir: 'target',
        build: async () => ({ ok: true, output: '' }),
        // Asked twice per build: to describe the routes, then to start it.
        binary: async () => {
          if (++asked === 2 && closeBeforeStart) backend.close()
          return bin
        },
        compileErrors: (output) => output,
        watches: () => false,
      },
      dir,
      { log: () => {} },
    )
    await backend.start()
    return { backend, asked }
  }

  try {
    const normal = await run(false)
    assert.equal(normal.backend.state.status, 'ready')
    assert.ok(fs.existsSync(started))
    await normal.backend.close()
    fs.rmSync(started)

    const { asked } = await run(true)
    assert.equal(asked, 2)
    assert.equal(fs.existsSync(started), false, 'the backend was started after close()')
  } finally {
    if (fs.existsSync(started)) {
      try {
        process.kill(Number(fs.readFileSync(started, 'utf8')))
      } catch {
        // Already gone.
      }
    }
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
