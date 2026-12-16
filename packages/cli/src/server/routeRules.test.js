// `form signup from POST /api/signup`: the route's rules travel from the
// API (validated(schema)) to app/types/api.rules.json to the compiler.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Router } from '@tylix/core'
import { validated } from '@tylix/core'
import { required, isEmail, minLength } from '@tylix/shared/validation'
import { createRouteRecorder } from './routeRecorder.js'
import { readRouteRules, withRouteRules } from './routeRules.js'
import { ROUTE_FORM, ROUTE_RULES_FILE, routeRulesJson, writeRouteClient } from '../commands/routesTypes.js'
import { runCheck } from '../commands/check.js'

const schema = { email: [required, isEmail], password: [required, minLength(8)] }

function recorded() {
  const { router, routes } = createRouteRecorder(new Router())
  router.post('/api/signup', validated(schema), () => {})
  router.get('/api/posts', () => {})
  return routes
}

test('the recorder describes a validated route\'s rules', () => {
  const [signup, posts] = recorded()
  assert.deepEqual(signup.validation, [
    { field: 'email', rules: [{ rule: 'required' }, { rule: 'isEmail' }] },
    { field: 'password', rules: [{ rule: 'required' }, { rule: 'minLength', value: 8 }] },
  ])
  assert.equal(posts.validation, undefined)
})

test('api.rules.json lists only the routes with rules', () => {
  const json = JSON.parse(routeRulesJson(recorded()))
  assert.equal(json.version, 1)
  assert.deepEqual(Object.keys(json.routes), ['POST /api/signup'])
})

test('ROUTE_FORM finds a form from a route, and nothing else', () => {
  assert.ok(ROUTE_FORM.test('page P\n\nform signup from POST /api/signup\n'))
  assert.ok(!ROUTE_FORM.test('page P\n\nform signup\n  email: required\n'))
  assert.ok(!ROUTE_FORM.test('const form = from(x)\n'))
})

async function project(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-rules-'))
  await fs.writeFile(path.join(dir, 'package.json'), '{"type":"module"}')
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(dir, rel)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, text)
  }
  return dir
}

test('writeRouteClient writes the rules file (rulesOnly: nothing else); the compiler options read it as it changes', async () => {
  const dir = await project({})
  try {
    const app = { routes: recorded(), features: [], apiDefinitions: [] }
    const options = withRouteRules({ not: 'loose' }, dir)
    assert.equal(options.routeRules, undefined)
    assert.equal(JSON.stringify(options), '{"not":"loose"}')
    const { changed } = await writeRouteClient(dir, app, { rulesOnly: true })
    assert.deepEqual(changed, [ROUTE_RULES_FILE])
    assert.deepEqual(Object.keys(options.routeRules.routes), ['POST /api/signup'])
    assert.equal(readRouteRules(dir), options.routeRules) // cached while unchanged
    assert.deepEqual((await writeRouteClient(dir, app, { rulesOnly: true })).changed, [])
    // A broken file reads as none.
    await fs.writeFile(path.join(dir, ROUTE_RULES_FILE), '{ nope')
    assert.equal(options.routeRules, undefined)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('tylix check compiles a form from a route with the rules file, and says when it is missing', async () => {
  const page = 'page Signup\n\nform signup from POST /api/signup\n\ntemplate\n  <input bind:value="{{ signup.email }}" />\n'
  const dir = await project({ 'app/pages/Signup.tyx': page })
  try {
    let result = await runCheck({ baseDir: dir })
    assert.match(result.files[0].diagnostics[0]?.message ?? '', /api\.rules\.json, which isn't there yet/)
    await writeRouteClient(dir, { routes: recorded(), features: [], apiDefinitions: [] }, { rulesOnly: true })
    result = await runCheck({ baseDir: dir })
    assert.deepEqual(result.files[0].diagnostics, [])
    await fs.writeFile(path.join(dir, 'app/pages/Signup.tyx'), page.replace('POST', 'PUT'))
    result = await runCheck({ baseDir: dir })
    assert.match(result.files[0].diagnostics[0]?.message ?? '', /no route PUT \/api\/signup .* It has POST \/api\/signup/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
