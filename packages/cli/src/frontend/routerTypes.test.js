import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { generateRouterTypes, writeRouterTypes } from './routerTypes.js'
import { hostedPageTable } from './hostedPages.js'

const ROUTER = path.resolve(import.meta.dirname, '../../../router')
const config = { frontend: { driver: 'react', router: 'tylix' } }

function app(files, { ts = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-router-types-'))
  if (ts) fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{}')
  for (const [file, text] of Object.entries(files)) {
    const full = path.join(dir, 'app', 'views', 'pages', file)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, text)
  }
  return dir
}

const PAGES = {
  'Index.tsx': 'export default function Home() { return null }\n',
  'posts/Index.tsx': `import type { SearchRules } from '@tylix/router/client'
export const search = {
  page: { type: 'integer', default: 1, min: 1 },
  status: ['active', 'draft'],
  tags: 'string[]',
  'sort-by': { type: 'string', oneOf: ['new', 'top'], default: 'new' },
} satisfies SearchRules
export default function Posts() { return null }
`,
  'posts/[id].tsx': "export const meta = { auth: true }\nexport default function Post() { return null }\n",
  'Home.tsx': 'export default function Old() { return null }\n',
}

test('the page table reads each page\'s search rules', async () => {
  const dir = app(PAGES)
  try {
    const table = await hostedPageTable(dir)
    assert.deepEqual(table.problems, [])
    const posts = table.pages.find((p) => p.id === 'posts.index')
    assert.deepEqual(posts.search.page, { type: 'integer', array: false, min: 1, default: 1 })
    assert.equal(table.pages.find((p) => p.id === 'posts.$id').search, null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('bad search rules are problems naming the page', async () => {
  const dir = app({ 'Index.tsx': "export const search = { page: 'date', q: someVariable }\nexport default () => null\n" })
  try {
    const table = await hostedPageTable(dir)
    assert.equal(table.problems.length, 1)
    assert.equal(table.problems[0].file, 'Index.tsx')
    assert.match(table.problems[0].message, /^`export const search` line 1: a value that isn't plain data/)
    fs.writeFileSync(path.join(dir, 'app/views/pages/Index.tsx'), "export const search = { page: 'date' }\n")
    assert.match((await hostedPageTable(dir)).problems[0].message, /^search\.page: unknown type "date"/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the generated types: params from the path, search from the rules', async () => {
  const dir = app(PAGES)
  try {
    const text = generateRouterTypes((await hostedPageTable(dir)).pages)
    assert.match(text, /"posts\.\$id": \{ path: "\/posts\/:id"; params: \{ id: string \}; search: \{\} \}/)
    assert.match(text, /"posts\.index": \{ path: "\/posts"; params: \{\}; search: \{ page: number; status\?: "active" \| "draft"; tags: string\[\]; "sort-by": "new" \| "top" \} \}/)
    // Home's alias at "/" is not a second entry.
    assert.equal(text.match(/"home":/g).length, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('writeRouterTypes: TypeScript or JavaScript file, only when changed, check mode, apps without the router', async () => {
  const dir = app(PAGES)
  const js = app(PAGES, { ts: false })
  try {
    assert.deepEqual((await writeRouterTypes(dir, config)).changed, ['app/views/router.generated.ts'.split('/').join(path.sep)])
    assert.deepEqual((await writeRouterTypes(dir, config)).changed, [])
    fs.writeFileSync(path.join(dir, 'app/views/pages/About.tsx'), 'export default () => null\n')
    assert.equal((await writeRouterTypes(dir, config, { check: true })).changed.length, 1)
    assert.doesNotMatch(fs.readFileSync(path.join(dir, 'app/views/router.generated.ts'), 'utf8'), /"about"/, 'check writes nothing')
    assert.deepEqual((await writeRouterTypes(js, config)).changed, ['app/views/router.generated.d.ts'.split('/').join(path.sep)])
    assert.deepEqual(await writeRouterTypes(dir, { frontend: { driver: 'react' } }), { changed: [], problems: [] })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(js, { recursive: true, force: true })
  }
})

test('the generated file registers the pages: route IDs, params and search are checked', async (t) => {
  const tsc = path.resolve(import.meta.dirname, '../../../../node_modules/.bin/tsc')
  if (!fs.existsSync(tsc)) return t.skip('typescript is not installed')
  const dir = app(PAGES)
  try {
    await writeRouterTypes(dir, config)
    const views = path.join(dir, 'app', 'views')
    fs.mkdirSync(path.join(dir, 'node_modules', '@tylix'), { recursive: true })
    fs.symlinkSync(ROUTER, path.join(dir, 'node_modules', '@tylix', 'router'), 'dir')
    fs.writeFileSync(
      path.join(views, 'use.ts'),
      `import type { Router, PageSearch, LinkTo } from '@tylix/router/client'
declare const router: Router
router.href('posts.$id', { id: 7 })
router.href('posts.index', {}, { page: 2, status: 'draft' })
router.href('/anything')
router.navigate({ to: 'posts.$id', params: { id: '1' } })
const s: PageSearch<'posts.index'> = { page: 1, tags: [], 'sort-by': 'top' }
// @ts-expect-error unknown route ID
router.href('post.$id', { id: 7 })
// @ts-expect-error missing params
router.href('posts.$id')
// @ts-expect-error a status the rules don't allow
router.href('posts.index', {}, { status: 'gone' })
// @ts-expect-error page is a number
router.navigate({ to: 'posts.index', search: { page: 'two' } })

// Strings only known at run time pass; literals are checked.
declare const next: string
router.navigate(next)
router.replace(\`/login?next=\${encodeURIComponent(next)}\`)
router.navigate('posts.index')
router.href(next)
router.isActive(next)
// @ts-expect-error a typo'd route ID
router.navigate('post.index')
// @ts-expect-error a page with params needs them
router.replace('posts.$id')

// Link props (React's Link, NavLink and Navigate take LinkTo<T>).
declare function link<T extends string = string>(props: LinkTo<T>): void
link({ to: 'posts.$id', params: { id: 1 } })
link({ to: 'posts.index', search: { page: 2 } })
link({ to: '/about' })
link({ to: next })
link({ to: \`/posts/\${next}\` })
// @ts-expect-error no such page
link({ to: 'nope' })
// @ts-expect-error a page with params needs them
link({ to: 'posts.$id' })
// @ts-expect-error a status the rules don't allow
link({ to: 'posts.index', search: { status: 'gone' } })
export { s }
`,
    )
    try {
      execFileSync(tsc, ['--noEmit', '--strict', '--target', 'es2022', '--module', 'nodenext', '--moduleResolution', 'nodenext', '--preserveSymlinks', 'app/views/router.generated.ts', 'app/views/use.ts'], { cwd: dir, stdio: 'pipe' })
    } catch (err) {
      assert.fail(String(err.stdout))
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
