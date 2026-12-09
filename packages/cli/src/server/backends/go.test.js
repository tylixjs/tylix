import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import go, { emptyPack, goDiagnostic, moduleName } from './go.js'

const repoGo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..', 'go')
const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0

async function app(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-go-'))
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
    await fs.writeFile(path.join(dir, name), text)
  }
  return dir
}

test('the binary is named after the module, per build kind', async () => {
  const dir = await app({ 'server/go.mod': 'module example.com/shop/v2\n\ngo 1.26\n' })
  assert.equal(await moduleName(dir), 'shop')
  await fs.writeFile(path.join(dir, 'server', 'go.mod'), 'module my-app\n')
  assert.equal(await go.binary(dir), path.join(dir, 'server', 'bin', 'debug', `my-app${process.platform === 'win32' ? '.exe' : ''}`))
  assert.equal(path.basename(path.dirname(await go.binary(dir, { release: true }))), 'release')
  assert.ok(go.present(dir))
})

test('compiler lines become diagnostics with the Go file and line', async () => {
  const dir = await app({ 'server/routes/posts.go': 'package routes\n\nvar x int = "nope"\n' })
  const d = await goDiagnostic(dir, './routes/posts.go:3:13: cannot use "nope" (untyped string constant) as int value in variable declaration')
  assert.equal(d.file, path.join(dir, 'server', 'routes', 'posts.go'))
  assert.deepEqual([d.line, d.column, d.origin], [3, 13, 'go'])
  assert.match(d.source, /var x int/)
  assert.equal(await goDiagnostic(dir, '# example.com/app/routes'), null)
  const output = '# example.com/app/routes\nroutes/posts.go:3:13: cannot use "nope"\nroutes/posts.go:4:1: too many errors\n'
  assert.equal(go.compileErrors(output), 'routes/posts.go:3:13: cannot use "nope"\nroutes/posts.go:4:1: too many errors')
})

test('what tylix dev rebuilds for, and what tylix test runs', () => {
  for (const rel of ['main.go', 'routes/posts.go', 'go.mod', 'go.sum']) assert.ok(go.watches(rel), rel)
  for (const rel of ['bin/debug/app', 'tylix.pack', 'README.md', 'routes/posts_test.txt']) assert.ok(!go.watches(rel), rel)
  assert.deepEqual(go.testCommand('/app').args, ['-C', path.join('/app', 'server'), 'test', './...'])
  assert.deepEqual(go.testCommand('/app', ['./routes', '-run', 'Posts']).args.slice(3), ['./routes', '-run', 'Posts'])
})

test('a build embeds a pack, reports errors, and a release build packs the pages', { skip: !hasGo }, async () => {
  const dir = await app({
    'server/go.mod': `module example.com/demo\n\ngo 1.26\n\nrequire github.com/tylixjs/tylix/go v0.0.0\n\nreplace github.com/tylixjs/tylix/go => ${JSON.stringify(repoGo)}\n`,
    'server/main.go': 'package main\n\nimport (\n\t_ "embed"\n\n\t"github.com/tylixjs/tylix/go/tylix"\n)\n\n//go:embed tylix.pack\nvar pack []byte\n\nfunc main() { tylix.New().Pack(pack).Run() }\n',
    'public/robots.txt': 'User-agent: *\n',
  })
  // The replaced module's own dependencies, as create-tylix writes them.
  const tidy = spawnSync('go', ['mod', 'tidy'], { cwd: path.join(dir, 'server'), encoding: 'utf8' })
  assert.equal(tidy.status, 0, tidy.stderr)
  const dev = await go.build(dir)
  assert.ok(dev.ok, dev.output)
  // The empty pack is byte for byte what tylix-pack --empty writes.
  assert.deepEqual(await fs.readFile(path.join(dir, 'server', 'tylix.pack')), emptyPack())
  const packer = spawnSync('go', ['run', `${'github.com/tylixjs/tylix/go'}/cmd/tylix-pack`, dir, path.join(dir, 'empty.pack'), '--empty'], { cwd: path.join(dir, 'server'), encoding: 'utf8' })
  assert.equal(packer.status, 0, packer.stderr)
  assert.deepEqual(await fs.readFile(path.join(dir, 'empty.pack')), emptyPack())
  const bin = await go.binary(dir)
  assert.ok(existsSync(bin))

  await fs.writeFile(path.join(dir, 'server', 'broken.go'), 'package main\n\nvar broken int = "x"\n')
  const failed = await go.build(dir)
  assert.equal(failed.ok, false)
  assert.equal(failed.diagnostics.length, 1)
  assert.equal(failed.diagnostics[0].file, path.join(dir, 'server', 'broken.go'))
  assert.equal(failed.diagnostics[0].line, 3)
  await fs.rm(path.join(dir, 'server', 'broken.go'))

  // No page bundle: a hosted-frontend-less app without `tylix build` can't pack.
  const noPages = await go.build(dir, { release: true })
  assert.equal(noPages.ok, false)
  assert.match(noPages.output, /tylix build/)
})
