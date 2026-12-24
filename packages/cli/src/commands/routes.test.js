import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { apiRouteEntries, apiRouteProblems, pageRouteTable } from '../server/pageRoutes.js'
import { collectRoutes, compareRoutes, explainRoute, fits, routeGraph, routeManifest, routeRows, sampleUrls } from './routes.js'
import { runCheck } from './check.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')

async function project(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-routes-'))
  await fs.writeFile(path.join(dir, 'package.json'), '{"type":"module"}')
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(dir, rel)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, text)
  }
  return dir
}

const page = (name, sections = '') => `page ${name}\n${sections}template\n  <p>${name}</p>\n`

const APP = {
  'app/pages/Home.tyx': page('Home', 'title "Home"\n'),
  'app/pages/About.tyx': page('About'),
  'app/pages/_layout.tyx': 'page Layout\ntemplate\n  <main><slot /></main>\n',
  'app/pages/_not-found.tyx': page('Missing'),
  'app/pages/errors/404.tyx': page('NotFound'),
  'app/pages/components/Card.tyx': 'component Card\ntemplate\n  <p>card</p>\n',
  'app/pages/posts/Index.tyx': page('Posts'),
  'app/pages/posts/new.tyx': page('NewPost', 'needs\n    Auth\npermissions\n    posts.create\n'),
  'app/pages/posts/[id].tyx': page('Post', 'prefetch\n    Posts.latest\nmeta\n    id "posts.show"\n    transition "fade"\n'),
  'app/pages/admin/_layout.tyx': 'page AdminLayout\ntemplate\n  <section><slot /></section>\n',
  'app/pages/admin/users/[id]/Edit.tyx': page('EditUser'),
}

test('pageRouteTable: ids, paths, order, layouts, meta, the Home alias', async () => {
  const dir = await project(APP)
  try {
    const { routes, problems } = await pageRouteTable(dir)
    assert.deepEqual(problems, [])
    assert.deepEqual(
      routes.map((r) => [r.id, r.path, r.source, r.layouts.join(','), r.alias ?? '']),
      [
        ['about', '/about', 'app/pages/About.tyx', '_layout.tyx', ''],
        ['home', '/home', 'app/pages/Home.tyx', '_layout.tyx', ''],
        ['posts.index', '/posts', 'app/pages/posts/Index.tyx', '_layout.tyx', ''],
        ['posts.new', '/posts/new', 'app/pages/posts/new.tyx', '_layout.tyx', ''],
        ['admin.users.$id.edit', '/admin/users/:id/edit', 'app/pages/admin/users/[id]/Edit.tyx', 'admin/_layout.tyx', ''],
        ['posts.show', '/posts/:id', 'app/pages/posts/[id].tyx', '_layout.tyx', ''],
        ['home', '/', 'app/pages/Home.tyx', '_layout.tyx', 'home'],
      ],
    )
    const show = routes.find((r) => r.id === 'posts.show')
    assert.equal(show.idFrom, 'meta')
    assert.deepEqual(show.meta, { id: 'posts.show', transition: 'fade' })
    assert.deepEqual(show.prefetch, ['Posts.latest'])
    assert.deepEqual([show.line, show.column], [5, 5])
    const create = routes.find((r) => r.id === 'posts.new')
    assert.deepEqual([create.needs, create.permissions], [['Auth'], ['posts.create']])
    assert.equal(routes[1].title, 'Home')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('pageRouteTable: duplicate and bad ids, unreachable pages', async () => {
  const dir = await project({
    'app/pages/a/[id].tyx': page('A'),
    'app/pages/a/[slug].tyx': page('B'),
    'app/pages/Contact.tyx': page('Contact', 'meta\n    id "about"\n'),
    'app/pages/About.tyx': page('About'),
    'app/pages/Odd.tyx': page('Odd', 'meta\n    id "no spaces"\n'),
  })
  try {
    const { problems } = await pageRouteTable(dir)
    const brief = problems.map((p) => `${p.code} ${p.file}:${p.line}:${p.column}`).sort()
    assert.deepEqual(brief, [
      'bad-id app/pages/Odd.tyx:3:5',
      'duplicate-id app/pages/Contact.tyx:3:5',
      'unreachable app/pages/a/[slug].tyx:1:1',
    ])
    const unreachable = problems.find((p) => p.code === 'unreachable')
    assert.equal(unreachable.severity, 'warning')
    assert.match(unreachable.message, /\/a\/:slug .* is never shown: \/a\/:id \(app\/pages\/a\/\[id\]\.tyx\) comes first/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('apiRouteProblems: pages behind API routes, API routes behind each other', () => {
  const api = apiRouteEntries([
    { method: 'GET', pattern: '/api/:thing', auth: false, source: 'routes' },
    { method: 'GET', pattern: '/api/posts', auth: true, source: 'routes' },
    { method: 'POST', pattern: '/api/posts', auth: true, source: 'routes' },
  ])
  const pages = [{ path: '/api/help', source: 'app/pages/api/Help.tyx', line: 1, column: 1 }, { path: '/about', source: 'app/pages/About.tyx', line: 1, column: 1 }]
  const problems = apiRouteProblems(api, pages)
  assert.deepEqual(problems.map((p) => p.code), ['shadowed-by-api', 'api-unreachable'])
  assert.match(problems[0].message, /GET \/api\/:thing is matched before pages/)
  assert.match(problems[1].message, /GET \/api\/posts \(routes\) is never reached/)
})

test('routes:check --compare: classic and router agree on the sample app', async () => {
  const dir = await project(APP)
  try {
    const { routes } = await pageRouteTable(dir)
    const result = await compareRoutes(dir, routes)
    assert.deepEqual(result.differences, [])
    assert.equal(result.routes, 7)
    assert.ok(result.urls > 20)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('fits and sampleUrls follow contract/pages', () => {
  assert.equal(fits('/posts/:id', '/posts/7'), true)
  assert.equal(fits('/posts/:id', '/posts/'), false)
  assert.equal(fits('/posts', '/Posts'), false)
  assert.equal(fits('/', '/'), true)
  const urls = sampleUrls(['/', '/posts', '/posts/:id'])
  for (const url of ['/', '/posts', '/posts/', '/POSTS', '/posts/x1']) assert.ok(urls.includes(url), url)
})

test('explainRoute: the winner, what it beats, a bad escape, the not-found page', async () => {
  const dir = await project(APP)
  try {
    const { routes } = await pageRouteTable(dir)
    const api = apiRouteEntries([{ method: 'GET', pattern: '/about', auth: false, source: 'routes' }])
    const e = await explainRoute(dir, '/posts/new?x=1', { pages: routes, api: [] })
    assert.equal(e.matched.id, 'posts.new')
    assert.deepEqual(e.alsoFits.map((r) => r.id), ['posts.show'])
    assert.deepEqual(e.params, {})
    const bad = await explainRoute(dir, '/posts/%zz', { pages: routes, api: [] })
    assert.equal(bad.error, 'bad-escape')
    const none = await explainRoute(dir, '/nope/deeper', { pages: routes, api: [] })
    assert.equal(none.matched, null)
    assert.equal(none.notFound, 'app/pages/_not-found.tyx')
    const shadowed = await explainRoute(dir, '/about', { pages: routes, api })
    assert.equal(shadowed.matched.type, 'api')
    assert.deepEqual(shadowed.alsoFits.map((r) => r.id), ['about'])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('routeGraph and routeRows', async () => {
  const dir = await project(APP)
  try {
    const { routes } = await pageRouteTable(dir)
    const text = routeGraph(routes)
    assert.match(text, /^_layout\.tyx\n├─ \/about/)
    assert.match(text, /admin\/_layout\.tyx\n└─ \/admin\/users\/:id\/edit {2}admin\.users\.\$id\.edit/)
    assert.match(routeGraph(routes, 'mermaid'), /^flowchart LR/)
    assert.match(routeGraph(routes, 'dot'), /^digraph routes \{/)
    const rows = routeRows({ pages: routes, api: apiRouteEntries([{ method: 'POST', pattern: '/api/posts', auth: true, permissions: ['posts.create'], source: 'rust' }]) })
    assert.deepEqual(rows[0], ['api', 'POST', '/api/posts', '-', 'posts.create', 'server/ (Rust)'])
    assert.deepEqual(rows.at(-1), ['page', 'GET', '/', 'home', 'no', 'app/pages/Home.tyx (also /home)'])
    assert.deepEqual(rows.find((r) => r[3] === 'posts.new'), ['page', 'GET', '/posts/new', 'posts.new', 'posts.create', 'app/pages/posts/new.tyx'])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('tylix check reports route ID errors in the page and unreachable pages as warnings', async () => {
  const dir = await project({
    'app/pages/About.tyx': page('About'),
    'app/pages/Contact.tyx': page('Contact', 'meta\n    id "about"\n'),
    'app/pages/a/[id].tyx': page('A'),
    'app/pages/a/[slug].tyx': page('B'),
  })
  try {
    const result = await runCheck({ baseDir: dir })
    assert.equal(result.errorCount, 1)
    const contact = result.files.find((f) => f.file.endsWith('Contact.tyx'))
    assert.deepEqual(contact.diagnostics.map((d) => [d.line, d.column, d.origin]), [[3, 5, 'routes']])
    assert.deepEqual(result.routeWarnings.map((w) => w.code), ['unreachable'])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

// The Node golden: contract/http's fixture app, API routes included.
// TYLIX_UPDATE_GOLDEN=1 rewrites it.
test('golden: tylix routes --json on the contract/http fixture (Node)', async () => {
  const fixture = path.join(ROOT, 'contract', 'http', 'fixture')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-routes-golden-'))
  const cwd = process.cwd()
  try {
    await fs.cp(fixture, dir, { recursive: true })
    await fs.symlink(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'dir')
    process.chdir(dir)
    const manifest = routeManifest(await collectRoutes(dir))
    const golden = path.join(ROOT, 'contract', 'router', 'golden', 'http-fixture.node.json')
    const text = JSON.stringify(manifest, null, 2) + '\n'
    if (process.env.TYLIX_UPDATE_GOLDEN) await fs.writeFile(golden, text)
    assert.equal(text, await fs.readFile(golden, 'utf8'))
  } finally {
    process.chdir(cwd)
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('resolveRedirects: route IDs become paths, mistakes are reported', async () => {
  const { resolveRedirects, redirectProblems } = await import('../server/pageRoutes.js')
  const pages = [
    { id: 'posts.show', path: '/posts/:id', source: 'app/pages/posts/[id].tyx', line: 1, column: 1 },
    { id: 'legacy', path: '/legacy', source: 'app/pages/Legacy.tyx', line: 1, column: 1 },
  ]
  const { redirects, problems } = resolveRedirects(
    [
      { from: '/old/:id', to: 'posts.show', status: 301 },
      { from: '/legacy', to: '/posts/1' },
      { from: '/a', to: 'nope' },
      { from: '/b', to: 'https://evil.example' },
      { from: '/c/:x', to: '/d/:y' },
      { from: '/e', to: '/e' },
    ],
    pages,
  )
  assert.deepEqual(redirects, [
    { from: '/old/:id', to: '/posts/:id', status: 301, target: 'posts.show' },
    { from: '/legacy', to: '/posts/1', status: 302, target: '/posts/1' },
  ])
  assert.deepEqual(problems.map((p) => `${p.index} ${p.code}`), ['2 unknown-id', '3 to-path', '4 to-param', '5 loop'])
  const shadow = redirectProblems(redirects, pages, [{ method: 'GET', path: '/old/:id' }])
  assert.deepEqual(shadow.map((p) => p.code), ['redirect-shadowed-by-api', 'shadowed-by-redirect'])
})

test('explainRoute: a redirect, with its raw params and Location', async () => {
  const dir = await project(APP)
  try {
    const { routes } = await pageRouteTable(dir)
    const redirects = [{ type: 'redirect', method: 'GET', from: '/old/:id', to: '/posts/:id', status: 301, target: 'posts.show' }]
    const e = await explainRoute(dir, '/old/%zz?x=1', { pages: routes, api: [], redirects })
    assert.equal(e.matched.type, 'redirect')
    assert.equal(e.error, null)
    assert.deepEqual(e.params, { id: '%zz' })
    assert.deepEqual(e.redirect, { status: 301, location: '/posts/%zz?x=1' })
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('make:redirect adds to router.redirects, and refuses a wrong one', async () => {
  const { addRedirectToConfig, makeRedirect } = await import('./makeRedirect.js')
  assert.equal(
    addRedirectToConfig('export default {\n  router: {\n    redirects: [\n      { from: "/a", to: "/b" }\n    ],\n  },\n}\n', { from: '/c', to: 'x.y', status: 301 }),
    'export default {\n  router: {\n    redirects: [\n      { from: "/a", to: "/b" },\n      { from: "/c", to: "x.y", status: 301 },\n    ],\n  },\n}\n',
  )
  const dir = await project({ ...APP, 'tylix.config.js': 'export default {\n}\n' })
  const cwd = process.cwd()
  const log = console.log
  const error = console.error
  const out = []
  console.log = console.error = (...a) => out.push(a.join(' '))
  try {
    process.chdir(dir)
    await makeRedirect(['/old/:id', 'posts.show', '--status=301'])
    await makeRedirect(['/x', 'missing.page'])
    await makeRedirect(['/old/:id', '/elsewhere'])
    const text = await fs.readFile(path.join(dir, 'tylix.config.js'), 'utf8')
    assert.match(text, /redirects: \[\n {6}\{ from: "\/old\/:id", to: "posts\.show", status: 301 \},\n {4}\]/)
    assert.doesNotMatch(text, /missing\.page|elsewhere/)
    assert.match(out.join('\n'), /no page has the route ID "missing\.page"/)
    assert.match(out.join('\n'), /already has a redirect from "\/old\/:id"/)
    const config = (await import(`${path.join(dir, 'tylix.config.js')}?t=${Date.now()}`)).default
    assert.deepEqual(config.router.redirects, [{ from: '/old/:id', to: 'posts.show', status: 301 }])
  } finally {
    console.log = log
    console.error = error
    process.exitCode = 0
    process.chdir(cwd)
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('collectRoutes lists the pages of a hosted frontend on the Tylix router, and redirects resolve to them', async () => {
  const dir = await project({
    'package.json': JSON.stringify({ name: 'app', type: 'module' }),
    'tylix.config.js': 'export default { frontend: { driver: "react", router: "tylix" }, router: { redirects: [{ from: "/old", to: "dashboard" }] } }\n',
    'app/views/pages/Index.jsx': 'export default () => null\n',
    'app/views/pages/Dashboard.jsx': 'export const meta = { auth: true, title: "Dashboard" }\nexport default () => null\n',
    'app/views/pages/posts/[id].jsx': 'export default () => null\n',
    'app/views/pages/components/Card.jsx': 'export default () => null\n',
  })
  try {
    const result = await collectRoutes(dir, { api: false })
    assert.deepEqual(result.pages.map((p) => [p.path, p.id]), [['/dashboard', 'dashboard'], ['/', 'index'], ['/posts/:id', 'posts.$id']])
    const rows = routeRows(result)
    assert.deepEqual(rows.find((r) => r[2] === '/dashboard'), ['page', 'GET', '/dashboard', 'dashboard', 'yes', 'app/views/pages/Dashboard.jsx'])
    assert.deepEqual(result.redirects.map((r) => [r.from, r.to, r.target]), [['/old', '/dashboard', 'dashboard']])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('router.routes: the table names paths, ids, layouts and permissions; --compare and the bundle follow it', async () => {
  const dir = await project({
    ...APP,
    'app/pages/admin/_shell.tyx': 'page Shell\ntemplate\n  <div class="shell"><slot /></div>\n',
    'tylix.config.js': `export default { router: { routes: [
      { id: 'home', path: '/', page: 'Home' },
      { group: 'admin', layout: ['_layout.tyx', 'admin/_layout.tyx'], permissions: ['admin.view'], meta: { area: 'admin' }, children: [
        { path: '/manage', children: [
          { id: 'users.edit', path: 'users/:id', page: 'admin/users/[id]/Edit' },
        ] },
      ] },
      { path: '/posts/:id', page: 'posts/[id]', layout: null },
      { path: '/about-us', page: 'About' },
    ] } }\n`,
  })
  try {
    const { routes, problems } = await pageRouteTable(dir)
    assert.deepEqual(problems, [])
    assert.deepEqual(
      routes.map((r) => [r.id, r.path, r.layouts.join(','), r.idFrom]),
      [
        ['home', '/', '_layout.tyx', 'table'],
        ['users.edit', '/manage/users/:id', '_layout.tyx,admin/_layout.tyx', 'table'],
        ['posts.show', '/posts/:id', '', 'meta'],
        ['about', '/about-us', '_layout.tyx', 'file'],
      ],
    )
    const edit = routes[1]
    assert.deepEqual(edit.permissions, ['admin.view'])
    assert.deepEqual(edit.meta, { area: 'admin' })
    assert.deepEqual(await compareRoutes(dir, routes).then((c) => c.differences), [])

    // An unknown page is an error on tylix.config; a page listed twice
    // with other layouts too (and, without ids, twice the same id).
    const bad = await pageRouteTable(dir, { routes: [{ path: '/x', page: 'Nope' }, { path: '/a', page: 'About' }, { path: '/b', page: 'About', layout: null }] })
    assert.deepEqual(bad.problems.map((p) => [p.code, p.file]), [['unknown-page', 'tylix.config'], ['page-conflict', 'tylix.config'], ['duplicate-id', 'app/pages/About.tyx']])
    assert.deepEqual(bad.routes.map((r) => r.path), ['/a', '/b'])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('route groups: a `_name` folder adds no segment; its layout and not-found page apply, and --compare agrees', async () => {
  const { discoverPages, pickNotFound } = await import('../server/pageSources.js')
  const dir = await project({
    'app/pages/Home.tyx': page('Home'),
    'app/pages/_not-found.tyx': page('Missing'),
    'app/pages/_marketing/_layout.tyx': 'page MarketingLayout\ntemplate\n  <main><slot /></main>\n',
    'app/pages/_marketing/Pricing.tyx': page('Pricing'),
    'app/pages/_marketing/_not-found.tyx': page('MarketingMissing'),
    'app/pages/_app/settings/[tab].tyx': page('Settings'),
    'app/pages/_app/settings/_not-found.tyx': page('SettingsMissing'),
  })
  try {
    const { routes, problems } = await pageRouteTable(dir)
    assert.deepEqual(problems, [])
    assert.deepEqual(
      routes.map((r) => [r.id, r.path, r.layouts.join(',')]),
      [
        ['home', '/home', ''],
        ['pricing', '/pricing', '_marketing/_layout.tyx'],
        ['settings.$tab', '/settings/:tab', ''],
        ['home', '/', ''],
      ],
    )
    assert.deepEqual(await compareRoutes(dir, routes).then((c) => c.differences), [])
    const found = await discoverPages(path.join(dir, 'app', 'pages'))
    const rel = (file) => path.relative(path.join(dir, 'app', 'pages'), file).split(path.sep).join('/')
    // The page outside the group wins the tie at "/".
    assert.equal(rel(pickNotFound(found.notFound, '/nope')), '_not-found.tyx')
    assert.equal(rel(pickNotFound(found.notFound, '/settings/a/b')), '_app/settings/_not-found.tyx')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('router.rules: a public cache over a guarded page is an error, at its locale-prefixed URL too', async () => {
  const dir = await project({
    'package.json': JSON.stringify({ name: 'app', type: 'module' }),
    'tylix.config.js': 'export default { i18n: { default: "en", prefix: true }, router: { rules: [{ path: "/fr/**", cache: "public, max-age=60" }, { path: "/about", cache: "public, max-age=60" }] } }\n',
    'app/lang/en.json': '{"hi":"Hi"}',
    'app/lang/fr.json': '{"hi":"Salut"}',
    'app/pages/About.tyx': page('About'),
    'app/pages/Admin.tyx': page('Admin', 'permissions\n    admin.view\n'),
  })
  try {
    const result = await collectRoutes(dir, { api: false })
    const found = result.problems.filter((p) => p.code === 'cache-public-guarded')
    assert.equal(found.length, 1)
    assert.match(found[0].message, /router\.rules\[0\].*\/fr\/admin/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('routes:types ends when it is done, whatever the app keeps running', async () => {
  const dir = await project({
    'app/pages/Home.tyx': page('Home'),
    'app/routes/web.js': 'setInterval(() => {}, 1000)\nexport const publicRoutes = (router) => router.get("/api/ping", (req, res) => res.json({ ok: true }))\n',
    '.env': 'DATABASE_DRIVER=sqlite\nDATABASE_FILE=./database.sqlite\n',
  })
  const run = (...args) =>
    new Promise((resolve) => {
      execFile(process.execPath, [path.join(ROOT, 'packages/cli/src/index.js'), 'routes:types', ...args], { cwd: dir, timeout: 30_000 }, (error, stdout, stderr) => {
        resolve({ code: error ? (error.killed ? 'never ended' : error.code) : 0, output: stdout + stderr })
      })
    })
  try {
    const written = await run()
    assert.equal(written.code, 0, written.output)
    assert.match(written.output, /Route types/)
    assert.match(await fs.readFile(path.join(dir, 'app/types/api.d.ts'), 'utf8'), /\/api\/ping/)
    assert.equal((await run('--check')).code, 0)
    await fs.appendFile(path.join(dir, 'app/types/api.d.ts'), '// changed\n')
    assert.equal((await run('--check')).code, 1)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
