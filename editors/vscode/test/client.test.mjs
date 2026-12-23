// The parts of the client that need no VS Code, and the manifest.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { FIELDS, NAME, readCheck } = require('../src/cli.js')
const { LANGUAGES, languageFor, statusOf } = require('../src/languages.js')
const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf-8'))

test('only names and fields reach the terminal', () => {
  for (const ok of ['Card', 'admin/Card', 'Post2']) assert.match(ok, NAME)
  for (const bad of ['', 'a b', 'a;rm -rf /', '../x', '$(x)', 'a/', '`x`', 'a\nb', '--force']) assert.doesNotMatch(bad, NAME)
  for (const ok of ['title:string', 'title:string body:text:nullable']) assert.match(ok, FIELDS)
  for (const bad of ['title', 'title:string; ls', 'a:b && c', 'a:$(x)']) assert.doesNotMatch(bad, FIELDS)
})

test('reads what tylix check printed, with a config that logs first', () => {
  assert.deepEqual(readCheck('[]\n'), [])
  assert.deepEqual(readCheck('[config] loaded\n[\n  { "file": "a.tyx" }\n]\n'), [{ file: 'a.tyx' }])
  assert.equal(readCheck('npm error could not find tylix'), null)
})

test('languages: each says what provides it, once', () => {
  const ids = LANGUAGES.flatMap((l) => l.ids)
  assert.equal(new Set(ids).size, ids.length)
  for (const l of LANGUAGES) assert.ok(l.own || l.builtIn || l.extensions.length > 0, l.name)
  const go = languageFor('go')
  assert.deepEqual(statusOf(go, () => false), { state: 'missing', extension: 'golang.go' })
  assert.deepEqual(statusOf(go, (id) => id === 'golang.go'), { state: 'installed', extension: 'golang.go' })
  assert.equal(statusOf(languageFor('typescript'), () => false).state, 'built-in')
  assert.equal(languageFor('cobol'), null)
})

test('manifest: menus name commands that exist, settings are described, files are there', () => {
  const { commands, menus, configuration, views, viewsContainers } = manifest.contributes
  const known = new Set(commands.map((c) => c.command))
  for (const item of Object.values(menus).flat()) assert.ok(known.has(item.command), item.command)
  for (const [key, setting] of Object.entries(configuration.properties)) assert.ok(setting.description, key)
  assert.ok(views[viewsContainers.activitybar[0].id])
  assert.ok(fs.existsSync(new URL(`../${viewsContainers.activitybar[0].icon}`, import.meta.url)))
  // Commands that write to the app or its database wait for trust.
  for (const id of ['makePage', 'makeComponent', 'makeFeature', 'migrate', 'checkProject']) {
    assert.match(commands.find((c) => c.command === `tylix.${id}`).enablement, /isWorkspaceTrusted/)
  }
})
