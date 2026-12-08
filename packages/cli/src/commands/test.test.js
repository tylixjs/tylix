import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { nodeTestCommand } from './test.js'
import rust from '../server/backends/rust.js'

test('Node tests in tests/ run with node --test, through tsx for TypeScript', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-test-cmd-'))
  assert.equal(await nodeTestCommand(dir, 'javascript'), null, 'no tests/ folder')
  await fs.mkdir(path.join(dir, 'tests', 'api'), { recursive: true })
  assert.equal(await nodeTestCommand(dir, 'javascript'), null, 'empty folders')
  await fs.writeFile(path.join(dir, 'tests', 'api', 'posts.test.ts'), '')
  assert.equal(await nodeTestCommand(dir, 'javascript'), null, 'a .ts test in a JavaScript app')
  const ts = await nodeTestCommand(dir, 'typescript', ['--test-only'])
  assert.deepEqual(ts.args, ['--import', 'tsx', '--test', '--test-only', 'tests/**/*.test.ts'])
  await fs.rm(dir, { recursive: true, force: true })
})

test("a Rust app's tests are cargo test on its crate, extra arguments passed on", () => {
  const { args } = rust.testCommand('/app', ['posts'])
  assert.deepEqual(args, ['test', '--manifest-path', path.join('/app', 'server', 'Cargo.toml'), 'posts'])
})
