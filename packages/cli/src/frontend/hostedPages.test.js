import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHostedRouter, hostedPageTable, hostedRouting, protectedPagePaths, readPageMeta } from './hostedPages.js'
import { isProtectedPath } from './session.js'
import { resolveRedirects } from '../server/pageRoutes.js'

test('readPageMeta reads plain data without running the file', () => {
  assert.equal(readPageMeta('export default function Home() {}'), null)
  assert.deepEqual(
    readPageMeta(`
      import x from 'y'
      // the page
      export const meta = {
        title: 'Dashboard', // shown in the tab
        auth: true,
        permissions: ["posts.create", 'posts.*',],
        'nested': { depth: 2, ratio: -1.5e2, none: null, off: false },
        /* block */ tags: [\`a\`],
      }
      export default function Dashboard() { return <div /> }
    `),
    { title: 'Dashboard', auth: true, permissions: ['posts.create', 'posts.*'], nested: { depth: 2, ratio: -150, none: null, off: false }, tags: ['a'] },
  )
  assert.deepEqual(readPageMeta('export const meta: PageMeta = { auth: true }'), { auth: true })
  assert.throws(() => readPageMeta('export const meta = { title: makeTitle() }'), /line 1: a value that isn't plain data/)
  assert.throws(() => readPageMeta('export const meta = { t: `${x}` }'), /template string/)
  assert.throws(() => readPageMeta('export const meta = ["a"]'), /must be an object/)
})

test('protected patterns: ":name" segments match one segment', () => {
  assert.equal(isProtectedPath(['/posts/:id/edit'], '/posts/7/edit'), true)
  assert.equal(isProtectedPath(['/posts/:id/edit'], '/posts/7/edit/'), true)
  assert.equal(isProtectedPath(['/posts/:id/edit'], '/posts//edit'), false)
  assert.equal(isProtectedPath(['/posts/:id/edit'], '/posts/7/8/edit'), false)
  assert.equal(isProtectedPath(['/posts/:id'], '/posts'), false)
  assert.equal(isProtectedPath(['/dashboard'], '/dashboard'), true)
  assert.deepEqual(
    protectedPagePaths([
      { path: '/dashboard', meta: { auth: true } },
      { path: '/posts/:id/edit', meta: { permissions: ['posts.update'] } },
      { path: '/posts', meta: { permissions: [] } },
      { path: '/', meta: {} },
    ]),
    ['/dashboard', '/posts/:id/edit'],
  )
})

async function app(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-hosted-'))
  for (const [file, text] of Object.entries(files)) {
    const full = path.join(dir, 'app', 'views', 'pages', file)
    await fs.mkdir(path.dirname(full), { recursive: true })
    await fs.writeFile(full, text)
  }
  return dir
}

test('the page table, protected paths, strict 404s and redirects', async () => {
  const dir = await app({
    'Index.jsx': 'export default () => null',
    'Dashboard.jsx': 'export const meta = { auth: true }\nexport default () => null',
    'posts/Index.jsx': 'export default () => null',
    'posts/[id].jsx': 'export default () => null',
    'posts/[id]/Edit.jsx': "export const meta = { permissions: ['posts.update'] }\nexport default () => null",
    '_layout.jsx': 'export default () => null',
    '_not-found.jsx': 'export default () => null',
    'errors/4xx.jsx': 'export default () => null',
    'components/Card.jsx': 'export default () => null',
    'posts/Index.test.jsx': '',
  })
  try {
    const table = await hostedPageTable(dir)
    assert.deepEqual(
      table.pages.map((p) => [p.id, p.path]),
      [
        ['dashboard', '/dashboard'],
        ['index', '/'],
        ['posts.index', '/posts'],
        // posts/[id]/ sorts before posts/[id].jsx, as native pages do.
        ['posts.$id.edit', '/posts/:id/edit'],
        ['posts.$id', '/posts/:id'],
      ],
    )
    const config = {
      frontend: { driver: 'react', router: 'tylix', protected: ['/admin/**'] },
      router: { strictNotFound: true, redirects: [{ from: '/old/:id', to: 'posts.$id', status: 301 }, { from: '/feed', to: '/posts' }] },
    }
    const routing = await hostedRouting(dir, config, { resolveRedirects })
    assert.deepEqual(routing.problems, [])
    assert.deepEqual(routing.protected, ['/admin/**', '/dashboard', '/posts/:id/edit'])
    assert.equal(routing.strictNotFound, true)
    assert.deepEqual(routing.redirects, [
      { from: '/old/:id', to: '/posts/:id', status: 301 },
      { from: '/feed', to: '/posts', status: 302 },
    ])
    const router = await createHostedRouter(routing)
    assert.equal(router.notFound('/posts/7'), false)
    assert.equal(router.notFound('/nope'), true)
    assert.equal(router.isProtected('/posts/7/edit'), true)
    assert.equal(router.isProtected('/posts/7'), false)
    assert.deepEqual(router.redirect('/old/7', '?a=1'), { redirect: { from: '/old/:id', to: '/posts/:id', status: 301 }, status: 301, location: '/posts/7?a=1' })

    // Without frontend.router: "tylix" the app routes itself: no pages, but
    // redirects to paths still apply.
    const own = await hostedRouting(dir, { frontend: { driver: 'react' }, router: { redirects: [{ from: '/feed', to: '/posts' }] } }, { resolveRedirects })
    assert.equal(own.pages, null)
    assert.equal(own.redirects.length, 1)
    assert.equal((await createHostedRouter(own)).notFound('/anything'), false)

    // A meta the server can't read is an error naming the page.
    await fs.writeFile(path.join(dir, 'app/views/pages/Index.jsx'), 'export const meta = { auth: isAuth }')
    const broken = await hostedRouting(dir, config, { resolveRedirects })
    assert.match(broken.problems[0].message, /^app\/views\/pages\/Index\.jsx: `export const meta` line 1/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
