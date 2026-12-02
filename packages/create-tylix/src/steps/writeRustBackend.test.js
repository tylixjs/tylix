import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { crateName, writeRustBackend } from './writeRustBackend.js'

test('crateName: a valid Cargo package name from the project name', () => {
  assert.equal(crateName('My App'), 'my-app')
  assert.equal(crateName('2fast_app'), 'fast_app')
  assert.equal(crateName('...'), 'app')
})

test('writes backend/ with the tylix crates by path from a checkout, and ignores target/', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-rust-'))
  const cwd = process.cwd()
  const local = process.env.TYLIX_LOCAL
  process.chdir(dir)
  process.env.TYLIX_LOCAL = '1'
  try {
    await fs.mkdir('app1')
    await fs.writeFile(path.join('app1', '.gitignore'), 'node_modules/\n')
    await writeRustBackend({ projectName: 'app1' })
    const manifest = await fs.readFile(path.join('app1', 'backend', 'Cargo.toml'), 'utf8')
    assert.match(manifest, /^name = "app1"$/m)
    assert.match(manifest, /^tylix = \{ path = ".*crates\/tylix" \}$/m)
    assert.match(manifest, /^tylix-pages = \{ path = ".*crates\/tylix-pages" \}$/m)
    for (const file of ['build.rs', 'src/main.rs', 'src/routes/mod.rs', 'src/routes/posts.rs', 'src/routes/uploads.rs']) {
      await fs.access(path.join('app1', 'backend', file))
    }
    assert.match(await fs.readFile(path.join('app1', '.gitignore'), 'utf8'), /^backend\/target\/$/m)
  } finally {
    process.chdir(cwd)
    if (local === undefined) delete process.env.TYLIX_LOCAL
    else process.env.TYLIX_LOCAL = local
    await fs.rm(dir, { recursive: true, force: true })
  }
})
