import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runCheck } from './check.js'

async function project(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-check-'))
  await fs.writeFile(path.join(dir, 'package.json'), '{"type":"module"}')
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(dir, rel)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, text)
  }
  return dir
}

test('runCheck reports every broken .tyx file with positions', async () => {
  const dir = await project({
    'app/pages/Index.tyx': 'page Home\n\ntemplate\n  <p>hi</p>\n',
    'app/pages/Bad.tyx':
      'page Bad\n\naction\n  inc() {\n    this.n = = 1\n  }\n\ntemplate\n  <div>\n',
    'app/components/Card.tyx': 'component Card\n\ntemplate\n  <p>{{ a b }}</p>\n',
    'app/capabilities/posts.tyx': 'capability Posts\n\nstate\n  data: []\n',
    // generator templates share the extension and are skipped
    'app/components/gen.tyx': '/** Generated */\nimport { {{Model}} } from "x"\n',
  })
  try {
    const result = await runCheck({ baseDir: dir })
    assert.equal(result.checked, 4)
    assert.equal(result.typecheck, false)
    const found = result.files
      .flatMap((f) =>
        f.diagnostics.map((d) => `${path.relative(dir, f.file)}:${d.line}:${d.column}`),
      )
      .sort()
    assert.deepEqual(found, [
      'app/components/Card.tyx:4:11',
      'app/pages/Bad.tyx:5:14',
      'app/pages/Bad.tyx:9:3',
    ])
    assert.equal(result.errorCount, 3)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('runCheck can be limited to paths and forced to typecheck', async () => {
  const dir = await project({
    'app/pages/Typed.tyx':
      'page Typed\n\nstate\n  n(number): 0\n\ntemplate\n  <p>{{ n.toUpperCase() }}</p>\n',
    'app/pages/Bad.tyx': 'page Bad\n\ntemplate\n  <div>\n',
  })
  try {
    const result = await runCheck({
      baseDir: dir,
      paths: ['app/pages/Typed.tyx'],
      typecheck: true,
    })
    assert.equal(result.checked, 1)
    assert.deepEqual(
      result.files[0].diagnostics.map((d) => `${d.origin}:${d.line}`),
      ['typecheck:7'],
    )
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('runBackendLint: nothing to lint without a compiled backend', async () => {
  const { runBackendLint } = await import('./check.js')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-check-lint-'))
  try {
    await fs.writeFile(path.join(dir, 'package.json'), '{"type":"module"}')
    await fs.writeFile(path.join(dir, 'tylix.config.js'), 'export default {}\n')
    assert.equal(await runBackendLint({ baseDir: dir }), null)
    // backend: "go" without server/go.mod: still nothing to lint.
    await fs.writeFile(path.join(dir, 'tylix.config.js'), 'export default { backend: "go" }\n')
    assert.equal(await runBackendLint({ baseDir: dir }), null)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('runCheck reports translation keys the default locale lacks, and gaps', async () => {
  const dir = await project({
    'app/lang/en.json': JSON.stringify({ posts: { title: 'Posts', count: { one: '{count} post', other: '{count} posts' } } }),
    'app/lang/fr.json': JSON.stringify({ posts: { title: 'Articles' }, extra: 'x' }),
    'app/pages/Index.tyx':
      'page Home\n\ntemplate\n  <h1>{{ t("posts.title") }}</h1>\n  <p>{{ t("posts.count", { count: 2 }) }} {{ t(\'posts.nope\') }}</p>\n',
  })
  try {
    const result = await runCheck({ baseDir: dir })
    assert.equal(result.errorCount, 1)
    const [d] = result.files[0].diagnostics
    assert.equal(d.origin, 'i18n')
    assert.equal(d.message, 'No message "posts.nope" in app/lang/en.json')
    assert.deepEqual([d.line, d.column, d.endColumn], [5, 49, 59])
    assert.deepEqual(result.i18n.gaps, [{ locale: 'fr', missing: ['posts.count'], extra: ['extra'] }])
    assert.equal(result.i18n.error, null)

    await fs.writeFile(path.join(dir, 'app/lang/fr.json'), '{ nope')
    const broken = await runCheck({ baseDir: dir })
    assert.match(broken.i18n.error, /fr\.json: not valid JSON/)
    assert.equal(broken.errorCount, 1)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
