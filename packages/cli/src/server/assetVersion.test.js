import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileVersion, resolveStylesheets } from './assetVersion.js'

async function project() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-assets-'))
  await fs.mkdir(path.join(dir, 'public'))
  return dir
}

test('stylesheets are linked in order, each with a version of its contents', async () => {
  const dir = await project()
  await fs.writeFile(path.join(dir, 'public', 'styles.css'), 'a{}')
  await fs.writeFile(path.join(dir, 'public', 'tailwind.css'), 'b{}')
  const links = await resolveStylesheets(dir)
  assert.equal(links.length, 2)
  assert.match(links[0], /^\/tailwind\.css\?v=[0-9a-f]{10}$/)
  assert.match(links[1], /^\/styles\.css\?v=[0-9a-f]{10}$/)
})

test('missing stylesheets are left out', async () => {
  const dir = await project()
  assert.deepEqual(await resolveStylesheets(dir), [])
  await fs.writeFile(path.join(dir, 'public', 'styles.css'), 'a{}')
  const links = await resolveStylesheets(dir)
  assert.equal(links.length, 1)
  assert.match(links[0], /^\/styles\.css\?v=/)
})

test('the version changes when the file does, and only then', async () => {
  const dir = await project()
  const file = path.join(dir, 'public', 'tailwind.css')
  await fs.writeFile(file, '.old{}')
  const first = await fileVersion(file)
  assert.equal(await fileVersion(file), first)
  await fs.writeFile(file, '.new-rules{}')
  assert.notEqual(await fileVersion(file), first)
  await fs.writeFile(file, '.old{}')
  assert.equal(await fileVersion(file), first)
})
