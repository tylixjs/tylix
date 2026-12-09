import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { emptyPack, fetchGoModules, moduleName, writeGoBackend } from './writeGoBackend.js'

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0

test('moduleName: a module path (and binary name) from the project name', () => {
  assert.equal(moduleName('My App'), 'my-app')
  assert.equal(moduleName('2fast_app'), 'fast_app')
  assert.equal(moduleName('...'), 'app')
})

test('the empty pack is "TYLIXPK", format 1, the index length and the index', () => {
  const pack = emptyPack()
  assert.equal(pack.subarray(0, 8).toString('latin1'), 'TYLIXPK\x01')
  assert.equal(Number(pack.readBigUInt64LE(8)), pack.length - 16)
  assert.deepEqual(JSON.parse(pack.subarray(16)), { version: 1, dictionary: null, files: {}, mounts: [] })
})

async function inProject(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-go-'))
  const cwd = process.cwd()
  const local = process.env.TYLIX_LOCAL
  process.chdir(dir)
  process.env.TYLIX_LOCAL = '1'
  try {
    await fs.mkdir('app1')
    await fs.writeFile(path.join('app1', '.gitignore'), 'node_modules/\n')
    await writeGoBackend({ projectName: 'app1' })
    return await fn(path.join(dir, 'app1', 'server'))
  } finally {
    process.chdir(cwd)
    if (local === undefined) delete process.env.TYLIX_LOCAL
    else process.env.TYLIX_LOCAL = local
    await fs.rm(dir, { recursive: true, force: true })
  }
}

test('writes server/ with the tylix module from this checkout, an empty pack, and ignores bin/', () =>
  inProject(async (server) => {
    const manifest = await fs.readFile(path.join(server, 'go.mod'), 'utf8')
    assert.match(manifest, /^module app1$/m)
    assert.match(manifest, /^require github\.com\/tylixjs\/tylix\/go v0\.0\.0$/m)
    assert.match(manifest, /^replace github\.com\/tylixjs\/tylix\/go => ".*\/go"$/m)
    for (const file of ['main.go', 'routes/routes.go', 'routes/posts.go', 'routes/uploads.go']) {
      assert.doesNotMatch(await fs.readFile(path.join(server, file), 'utf8'), /__MODULE__/, file)
    }
    assert.match(await fs.readFile(path.join(server, 'main.go'), 'utf8'), /"app1\/routes"/)
    assert.deepEqual(await fs.readFile(path.join(server, 'tylix.pack')), emptyPack())
    const ignored = await fs.readFile(path.join(server, '..', '.gitignore'), 'utf8')
    assert.match(ignored, /^server\/bin\/$/m)
    assert.match(ignored, /^server\/tylix\.pack$/m)
  }))

test('the starter compiles, vets clean and describes its routes', { skip: !hasGo && 'needs go' }, () =>
  inProject(async (server) => {
    await fetchGoModules({ projectName: 'app1' })
    const vet = spawnSync('go', ['vet', './...'], { cwd: server, encoding: 'utf8' })
    assert.equal(vet.status, 0, vet.stderr)
    const gofmt = spawnSync('gofmt', ['-l', '.'], { cwd: server, encoding: 'utf8' })
    assert.equal(gofmt.stdout.trim(), '', 'gofmt')
    const run = spawnSync('go', ['run', '.'], { cwd: server, encoding: 'utf8', env: { ...process.env, TYLIX_DESCRIBE: '1' } })
    assert.equal(run.status, 0, run.stderr)
    const described = JSON.parse(run.stdout)
    assert.equal(described.backend, 'go')
    const route = (method, pattern) => described.routes.find((r) => r.method === method && r.pattern === pattern)
    assert.equal(route('GET', '/api/hello').response, 'Hello')
    assert.equal(route('POST', '/api/posts').body, 'PostInput')
    assert.equal(route('POST', '/api/posts').auth, true)
    assert.equal(route('GET', '/api/public/posts').response, 'PublicPost[]')
    assert.ok(route('POST', '/api/login'), 'auth routes')
    assert.ok(described.definitions.some((d) => d.startsWith('export interface Hello ')), described.definitions.join('\n'))
  }))
