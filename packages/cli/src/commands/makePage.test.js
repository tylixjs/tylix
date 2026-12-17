import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { makePage } from './makePage.js'

// A hosted app on the Tylix router: make:page writes the page file and
// touches nothing else.
async function project(driver, { auth = true } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-make-page-'))
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', type: 'module' }))
  await fs.writeFile(
    path.join(dir, 'tylix.config.js'),
    `export default { frontend: { driver: ${JSON.stringify(driver)}, router: "tylix" } }\n`,
  )
  await fs.mkdir(path.join(dir, 'app', 'views', 'pages'), { recursive: true })
  const router = auth ? "guard({ meta }) { if (meta.auth) return '/login' }" : 'createRouter({ pages })'
  await fs.writeFile(path.join(dir, 'app', 'views', driver === 'angular' ? 'router.ts' : 'router.js'), router)
  return dir
}

async function inDir(dir, run) {
  const cwd = process.cwd()
  const log = console.log
  console.log = () => {}
  process.chdir(dir)
  try {
    return await run()
  } finally {
    process.chdir(cwd)
    console.log = log
  }
}

test('make:page on the Tylix router writes pages/<path>, with meta for --auth', async () => {
  const dir = await project('react')
  try {
    await inDir(dir, () => makePage('admin/UserSettings', { auth: true }))
    const source = await fs.readFile(path.join(dir, 'app/views/pages/admin/user-settings.jsx'), 'utf8')
    assert.match(source, /export const meta = \{ auth: true \}/)
    assert.match(source, /export default function UserSettings/)
    assert.equal(await fs.readFile(path.join(dir, 'app/views/router.js'), 'utf8'), "guard({ meta }) { if (meta.auth) return '/login' }")
    await assert.rejects(inDir(dir, () => makePage('admin/UserSettings')), /already exists/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('make:page --auth on the Tylix router needs the guard in the router file', async () => {
  const dir = await project('angular', { auth: false })
  try {
    await assert.rejects(inDir(dir, () => makePage('Settings', { auth: true })), /--auth needs authentication/)
    await inDir(dir, () => makePage('Settings'))
    assert.match(await fs.readFile(path.join(dir, 'app/views/pages/settings.ts'), 'utf8'), /export default class Settings/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
