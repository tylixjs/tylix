import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { icons } from './icons.js'

const packages = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

async function app(t, { install = true } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-icons-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  await fs.writeFile(path.join(dir, 'package.json'), '{"type":"module"}')
  if (install) {
    await fs.mkdir(path.join(dir, 'node_modules'))
    await fs.symlink(path.join(packages, 'tylix-icons'), path.join(dir, 'node_modules/tylix-icons'))
  }
  const lines = []
  return { dir, lines, run: (...args) => icons(args, { baseDir: dir, log: (line) => lines.push(line) }) }
}

test('finds icons by meaning and shows the import', async (t) => {
  const { run, lines } = await app(t)
  await run('delete')
  assert.equal(lines[0], '  IconTrash')
  assert.match(lines.at(-1), /import \{ IconTrash \} from 'tylix-icons'/)
})

test('--json, --all and nothing found', async (t) => {
  const { run, lines } = await app(t)
  await run('sign', 'out', '--json')
  assert.equal(JSON.parse(lines.pop())[0], 'IconLogout')
  await run('--all')
  assert.ok(lines.length > 500)
  lines.length = 0
  await run('qqqq')
  assert.match(lines[0], /No icon for "qqqq"/)
  await assert.rejects(run('--colour'), /Unknown option --colour/)
})

test('--sprite writes only the icons named', async (t) => {
  const { run, dir } = await app(t)
  await run('--sprite', 'Bell,IconTrashSolid')
  const svg = await fs.readFile(path.join(dir, 'public/icons.svg'), 'utf-8')
  assert.equal(svg.match(/<symbol /g).length, 2)
  assert.match(svg, /<symbol id="Bell" viewBox="0 0 24 24" fill="none" stroke="currentColor"/)
  assert.match(svg, /<symbol id="TrashSolid" viewBox="0 0 24 24" fill="currentColor"><path fill-rule/)
  await assert.rejects(run('--sprite=Nope'), /No icon called "Nope"/)
})

test('says how to install the package', async (t) => {
  const { run } = await app(t, { install: false })
  await assert.rejects(run('bell'), /npm install tylix-icons/)
})
