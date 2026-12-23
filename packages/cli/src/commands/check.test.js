import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { runCheck } from './check.js'

const CLI = fileURLToPath(new URL('../index.js', import.meta.url))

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

test('--backend checks only the compiled backend', async () => {
  const dir = await project({
    'tylix.config.js': 'export default { backend: "go" }\n',
    'app/pages/Broken.tyx': 'page Broken\n\ntemplate\n  <div>\n',
  })
  const cli = (...args) => spawnSync(process.execPath, [CLI, 'check', ...args], { cwd: dir, encoding: 'utf8' })
  try {
    const none = cli('--backend')
    assert.deepEqual([none.status, none.stdout], [0, 'No Rust or Go backend here: nothing to check.\n'])
    if (spawnSync('go', ['version']).status !== 0) return
    await fs.mkdir(path.join(dir, 'server'))
    await fs.writeFile(path.join(dir, 'server/go.mod'), 'module app\n\ngo 1.21\n')
    await fs.writeFile(path.join(dir, 'server/go.sum'), '')
    await fs.writeFile(path.join(dir, 'server/main.go'), 'package main\n\nfunc main() {\n\tmissing()\n}\n')
    const broken = cli('--backend', '--format=json')
    assert.equal(broken.status, 1)
    assert.deepEqual(JSON.parse(broken.stdout).map((d) => [d.file, d.line, d.column, d.message]), [['server/main.go', 4, 2, 'undefined: missing']])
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

test('runCheck: a hosted app on the Tylix router has its route IDs checked', async () => {
  const dir = await project({
    'tylix.config.js': 'export default { frontend: { driver: "react", router: "tylix" } }\n',
    'app/views/pages/Index.jsx': "import { Link } from '@tylix/router/react'\nexport default () => <Link to=\"posts.$id\">x</Link>\n",
    'app/views/pages/posts/[id].jsx': "export const search = { tab: ['a', 'b'] }\nexport default () => null\n",
    'app/views/components/Nav.jsx': "export const go = (router) => router.navigate({ to: 'posts.$id', params: { id: 1 }, search: { tab: 'c' } })\nexport const ok = (router) => router.href('posts.$id', { id: 2 })\n",
    'app/views/router.generated.d.ts': "router.navigate('ignored')\n",
  })
  try {
    const result = await runCheck({ baseDir: dir })
    assert.deepEqual(
      result.routeErrors.map((e) => `${e.file}:${e.line}:${e.column} ${e.message}`),
      [
        'app/views/components/Nav.jsx:1:47 "posts.$id" search.tab: This field must be one of: a, b.',
        'app/views/pages/Index.jsx:2:28 "posts.$id" (/posts/:id) needs params: id',
      ],
    )
    assert.equal(result.errorCount, 2)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
  // Not on the Tylix router: nothing to check.
  const other = await project({
    'tylix.config.js': 'export default { frontend: { driver: "react" } }\n',
    'app/views/components/Nav.jsx': "export const go = (navigate) => navigate('nope')\n",
  })
  try {
    assert.deepEqual((await runCheck({ baseDir: other })).routeErrors, [])
  } finally {
    await fs.rm(other, { recursive: true, force: true })
  }
})

test('runCheck: route IDs in .tyx pages are checked, and app/types/router.d.ts types them', async () => {
  const { writeNativeRouterTypes, NATIVE_ROUTER_TYPES_FILE } = await import('../routes/nativeRouterTypes.js')
  const dir = await project({
    'app/pages/Index.tyx': 'page Home\n\ntemplate\n  <p>hi</p>\n',
    'app/pages/posts/index.tyx':
      "page Posts\n\nsearch\n  page: { type: 'integer', default: 1, min: 1 }\n\ntemplate\n  <p>{{ search.page }}</p>\n",
    'app/pages/posts/[id].tyx': 'page Post\n\nprops\n  id: string\n\ntemplate\n  <p>{{ id }}</p>\n',
    'app/pages/Go.tyx':
      "page Go\n\naction\n  go() {\n    navigateTo('post.index')\n    navigateTo({ to: 'posts.$id', params: { id: 7 } })\n  }\n\ntemplate\n  <a href=\"{{ href('posts.$id') }}\">a</a>\n  <a href=\"{{ href('posts.index', {}, { page: 0 }) }}\">b</a>\n",
  })
  try {
    const result = await runCheck({ baseDir: dir })
    const go = result.files.find((f) => f.file.endsWith('Go.tyx'))
    assert.deepEqual(
      go.diagnostics.map((d) => `${d.origin}:${d.line}: ${d.message}`),
      [
        'routes:5: No page has the route ID "post.index" (did you mean "posts.index"?)',
        'routes:10: "posts.$id" (/posts/:id) needs params: id',
        'routes:11: "posts.index" search.page: This field must be at least 1.',
      ],
    )

    // The page types, then the type check with them.
    assert.deepEqual((await writeNativeRouterTypes(dir)).changed, [NATIVE_ROUTER_TYPES_FILE])
    const types = await fs.readFile(path.join(dir, NATIVE_ROUTER_TYPES_FILE), 'utf8')
    assert.match(types, /"posts\.index": \{ path: "\/posts\/index"; params: \{\}; search: \{ page: number \} \}/)
    assert.match(types, /"posts\.\$id": \{ path: "\/posts\/:id"; params: \{ id: string \}; search: \{\} \}/)
    assert.doesNotMatch(types, /^(import|export)\b/m)
    assert.deepEqual((await writeNativeRouterTypes(dir)).changed, [])

    const typed = await runCheck({ baseDir: dir, paths: ['app/pages/Go.tyx'], typecheck: true })
    assert.deepEqual(
      typed.files[0].diagnostics.map((d) => `${d.origin}:${d.line}`),
      ['typecheck:5', 'typecheck:10'],
    )
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('{{@html}} with an unwrapped value is a warning: shown, and check passes', async () => {
  const dir = await project({
    'app/pages/Index.tyx': 'page Home\n\nstate\n  body: "x"\n\ntemplate\n  <p>{{@html body}}</p>\n',
    'app/pages/Fine.tyx': 'page Fine\n\nstate\n  body: "x"\n\ntemplate\n  <p>{{@html sanitizeHtml(body)}}</p>\n',
  })
  try {
    const result = await runCheck({ baseDir: dir })
    assert.equal(result.errorCount, 0)
    assert.deepEqual(result.files.flatMap((f) => f.warnings.map((w) => `${path.relative(dir, f.file)}:${w.line}:${w.column}`)), ['app/pages/Index.tyx:7:6'])
    const cli = (format) => spawnSync(process.execPath, [CLI, 'check', ...format], { cwd: dir, encoding: 'utf8' })
    const pretty = cli([])
    assert.equal(pretty.status, 0, pretty.stdout + pretty.stderr)
    assert.match(pretty.stdout, /⚠ app\/pages\/Index\.tyx[\s\S]*sanitizeHtml\(value\)[\s\S]*no problems/)
    assert.match(cli(['--format=github']).stdout, /^::warning file=app\/pages\/Index\.tyx,line=7,col=6/m)
    assert.equal(JSON.parse(cli(['--format=json']).stdout)[0].severity, 'warning')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('unknown names and components are warnings: shown, and check passes', async () => {
  const dir = await project({
    'app/pages/Index.tyx': 'page Home\n\nstate\n  posts: []\n\ntemplate\n  <div>\n    <Crad />\n    <Card />\n    <IconX />\n    {{#each p in posts}}{{ p.title }}{{ pots }}{{/each}}\n    {{ Auth.user }}\n  </div>\n',
    'app/pages/Broken.tyx': 'page Broken\n\ntemplate\n  <div>{{#if nope}}\n  </div>\n',
    'app/pages/components/Card.tyx': 'component Card\n\nimport { IconX } from "tylix-icons"\n\ntemplate\n  <IconX />\n',
    'app/capabilities/Auth.tyx': 'capability Auth\n\nstate\n  user: null\n',
  })
  try {
    const only = ['app/pages/Index.tyx']
    const result = await runCheck({ baseDir: dir, paths: only })
    assert.equal(result.errorCount, 0)
    // One file, with what the rest of the app gives it.
    assert.deepEqual(
      result.files[0].warnings.map((w) => [w.code, w.origin, w.line, w.column, w.endColumn]),
      [['unknown-component', 'names', 8, 6, 10], ['unknown-name', 'names', 11, 41, 45]],
    )
    assert.deepEqual((await runCheck({ baseDir: dir, paths: only, lint: false })).files[0].warnings, [])
    // A file with a syntax error has only that.
    const all = await runCheck({ baseDir: dir })
    const broken = all.files.find((f) => f.file.endsWith('Broken.tyx'))
    assert.deepEqual([broken.diagnostics.length, broken.warnings.length], [1, 0])

    const cli = (...args) => spawnSync(process.execPath, [CLI, 'check', ...only, ...args], { cwd: dir, encoding: 'utf8' })
    const pretty = cli()
    assert.equal(pretty.status, 0, pretty.stdout + pretty.stderr)
    assert.match(pretty.stdout, /⚠ app\/pages\/Index\.tyx[\s\S]*:8:6 {2}No component is called <Crad>[\s\S]*:11:41 {2}Nothing declares "pots"[\s\S]*no problems, 2 warning\(s\)\./)
    assert.match(cli('--format=github').stdout, /^::warning file=app\/pages\/Index\.tyx,line=8,col=6,title=tylix names::No component/m)
    assert.deepEqual(JSON.parse(cli('--format=json').stdout).map((d) => [d.severity, d.code]), [['warning', 'unknown-component'], ['warning', 'unknown-name']])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
