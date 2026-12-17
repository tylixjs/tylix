import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { applyRouterUpgrade, planRouterUpgrade } from './routerUpgrade.js'
import { collectCompat, pathBeforeGroups } from '../commands/routerCompat.js'

async function project(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-upgrade-'))
  await fs.writeFile(path.join(dir, 'package.json'), '{"type":"module"}')
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
    await fs.writeFile(path.join(dir, rel), text)
  }
  return dir
}
const read = (dir, rel) => fs.readFile(path.join(dir, rel), 'utf8')
const has = (dir, rel) => fs.access(path.join(dir, rel)).then(() => true, () => false)

// The shape of the 2.6 React starter.
const REACT = {
  'app/views/AppRoutes.jsx': `import { Route, Routes } from 'react-router'
import { GuestOnly, RequireAuth } from '@tylix/react'
import Layout from './components/Layout'
import { PostProvider } from './providers/PostsProvider'
import Home from './pages/Home'
import Login from './pages/Login'
import PostDetail from './pages/PostDetail'
import Dashboard from './pages/Dashboard'
import DevMail from './pages/DevMail'
import NotFound from './pages/NotFound'

export default function AppRoutes() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Home />} />
        <Route element={<PostProvider />}>
          <Route path="posts/:id" element={<PostDetail />} />
        </Route>
        <Route path="login" element={<GuestOnly fallback={<Home />}><Login /></GuestOnly>} />
        <Route path="dashboard" element={<RequireAuth><Dashboard /></RequireAuth>} />
        {import.meta.env.DEV && <Route path="dev/mail" element={<DevMail />} />}
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  )
}
`,
  'app/views/components/Layout.jsx': "import { Outlet, Link } from 'react-router'\nexport default function Layout() { return <main><Link to=\"/\">Home</Link><Outlet /></main> }\n",
  'app/views/components/Card.jsx': 'export default function Card() { return null }\n',
  'app/views/providers/PostsProvider.jsx': "import { Outlet } from 'react-router'\nexport function PostProvider() { return <Outlet /> }\n",
  'app/views/pages/Home.jsx': "import Card from '../components/Card'\nexport default function Home() { return <Card /> }\n",
  'app/views/pages/Login.jsx': "import { useSearchParams } from 'react-router'\nimport Card from '../components/Card.jsx'\nexport default function Login() { return <Card /> }\n",
  'app/views/pages/PostDetail.jsx': "import { useParams } from 'react-router'\nimport Card from '../components/Card'\nimport ErrorPage from './ErrorPage'\nexport default function PostDetail() { return <Card /> }\n",
  'app/views/pages/Dashboard.jsx': "import Card from '../components/Card'\n\nexport default function Dashboard() { return <Card /> }\n",
  'app/views/pages/DevMail.jsx': 'export default function DevMail() { return null }\n',
  'app/views/pages/NotFound.jsx': 'export default function NotFound() { return null }\n',
  'app/views/pages/ErrorPage.jsx': 'export default function ErrorPage() { return null }\n',
  'app/views/pages/errors/404.jsx': 'export default function E404() { return null }\n',
}

test('tylix upgrade (React): pages move to their URLs, guards become meta, imports follow', async () => {
  const dir = await project(REACT)
  try {
    const plan = await planRouterUpgrade(dir)
    assert.equal(plan.framework, 'react')
    const rel = (f) => path.relative(dir, f).split(path.sep).join('/')
    assert.deepEqual(
      plan.moves.map((m) => [m.path, rel(m.to)]),
      [
        ['/', 'app/views/pages/Index.jsx'],
        ['/posts/:id', 'app/views/pages/posts/[id].jsx'],
        ['/login', 'app/views/pages/login.jsx'],
        ['/dashboard', 'app/views/pages/dashboard.jsx'],
        ['/dev/mail', 'app/views/pages/dev/mail.jsx'],
        ['*', 'app/views/pages/_not-found.jsx'],
      ],
    )
    assert.deepEqual(plan.metas.map((m) => [rel(m.file), m.meta]), [['app/views/pages/login.jsx', { guest: true }], ['app/views/pages/dashboard.jsx', { auth: true }]])
    assert.ok(plan.manual.some((m) => m.startsWith('/posts/:id: was wrapped in <PostProvider>')))
    assert.ok(plan.manual.some((m) => m.startsWith('/dev/mail: was a development-only route')))
    assert.deepEqual(plan.unrouted.map((u) => rel(u.to)), ['app/views/pages/components/ErrorPage.jsx'])
    const useSearch = plan.imports.find((i) => i.file.endsWith('Login.jsx')).names[0]
    assert.deepEqual(useSearch, { name: 'useSearchParams', becomes: 'useSearch() (typed values and setSearch)' })

    await applyRouterUpgrade(dir, plan)
    // The route file imports the moved pages, so react-router still works.
    const routes = await read(dir, 'app/views/AppRoutes.jsx')
    assert.match(routes, /import Home from '\.\/pages\/Index'/)
    assert.match(routes, /import PostDetail from '\.\/pages\/posts\/\[id\]'/)
    assert.match(routes, /import NotFound from '\.\/pages\/_not-found'/)
    // Moved pages reach what they imported from their new folder, keeping
    // the specifier's spelling (with or without the extension).
    const post = await read(dir, 'app/views/pages/posts/[id].jsx')
    assert.match(post, /from '\.\.\/\.\.\/components\/Card'/)
    assert.match(post, /from '\.\.\/components\/ErrorPage'/)
    assert.match(await read(dir, 'app/views/pages/login.jsx'), /from '\.\.\/components\/Card\.jsx'\n\nexport const meta = \{ guest: true \}\n/)
    assert.match(await read(dir, 'app/views/pages/dashboard.jsx'), /export const meta = \{ auth: true \}/)
    assert.equal(await read(dir, 'app/views/pages/_layout.jsx'), "// The layout around every page (the Tylix router's pages/_layout).\nexport { default } from '../components/Layout'\n")
    for (const gone of ['Home.jsx', 'PostDetail.jsx', 'Login.jsx', 'ErrorPage.jsx']) assert.equal(await has(dir, `app/views/pages/${gone}`), false, gone)
    // Error pages stay.
    assert.equal(await has(dir, 'app/views/pages/errors/404.jsx'), true)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('tylix upgrade (Vue, Angular, Svelte): route objects, guards and their meta', async () => {
  const vue = await project({
    'app/views/router.ts': `import { createRouter } from 'vue-router'
import Home from './pages/Home.vue'
import Dashboard from './pages/Dashboard.vue'
import NotFound from './pages/NotFound.vue'
export function createAppRouter({ history }) {
  return createRouter({ history, routes: [
    { path: '/', component: Home },
    { path: '/dashboard', component: Dashboard, meta: { access: 'auth' } },
    { path: '/settings', component: () => import('./pages/Settings.vue') },
    { path: '/old', redirect: '/' },
    { path: '/:pathMatch(.*)*', component: NotFound },
  ] })
}
`,
    'app/views/pages/Home.vue': '<template><p>home</p></template>\n',
    'app/views/pages/Dashboard.vue': '<script setup lang="ts">\nimport Card from "../components/Card.vue"\n</script>\n<template><Card /></template>\n',
    'app/views/pages/Settings.vue': '<template><p>settings</p></template>\n',
    'app/views/pages/NotFound.vue': '<template><p>404</p></template>\n',
    'app/views/components/Card.vue': '<template><p>card</p></template>\n',
  })
  const angular = await project({
    'app/views/app.routes.ts': `import type { Routes } from '@angular/router'
import { authGuard, guestGuard } from '@tylix/angular'
import { Home } from './pages/home'
import { Login } from './pages/login'
export const routes: Routes = [
  { path: '', component: Home },
  { path: 'login', component: Login, canActivate: [guestGuard], data: { access: 'guest' } },
  { path: 'posts/:id', loadComponent: () => import('./pages/post-detail').then((m) => m.PostDetail) },
  { path: 'admin', component: Home, canActivate: [adminGuard] },
]
`,
    'app/views/pages/home.ts': "import { Component } from '@angular/core'\nimport { PostStore } from '../providers/posts.store'\n@Component({ selector: 'app-home', template: '' })\nexport class Home {}\n",
    'app/views/providers/posts.store.ts': 'export class PostStore {}\n',
    'app/views/pages/login.ts': "import { Component } from '@angular/core'\n@Component({ selector: 'app-login', template: '' })\nexport class Login {}\n",
    'app/views/pages/post-detail.ts': "import { Component } from '@angular/core'\n@Component({ selector: 'app-post', template: '' })\nexport class PostDetail {}\n",
  })
  const svelte = await project({
    'app/views/App.svelte': `<script>
  import { matchPath } from '@tylix/svelte'
  import Home from './pages/Home.svelte'
  import Dashboard from './pages/Dashboard.svelte'
  import NotFound from './pages/NotFound.svelte'
  const routes = [
    { path: '/', page: Home, access: 'any' },
    { path: '/dashboard', page: Dashboard, access: 'auth' },
  ]
</script>
`,
    'app/views/pages/Home.svelte': '<p>home</p>\n',
    'app/views/pages/Dashboard.svelte': '<script lang="ts">\n  let x = 1\n</script>\n<p>{x}</p>\n',
    'app/views/pages/NotFound.svelte': '<p>404</p>\n',
  })
  try {
    const rel = (dir) => (f) => path.relative(dir, f).split(path.sep).join('/')
    let plan = await planRouterUpgrade(vue)
    assert.equal(plan.framework, 'vue')
    assert.deepEqual(plan.moves.map((m) => [m.path, rel(vue)(m.to)]), [
      ['/', 'app/views/pages/Index.vue'],
      ['/dashboard', 'app/views/pages/dashboard.vue'],
      ['/settings', 'app/views/pages/settings.vue'],
      ['*', 'app/views/pages/_not-found.vue'],
    ])
    assert.ok(plan.problems.some((p) => /\/old: a redirect: add it to router.redirects/.test(p)))
    await applyRouterUpgrade(vue, plan)
    // A Vue page gets its meta in a plain <script> with the same lang.
    assert.match(await read(vue, 'app/views/pages/dashboard.vue'), /^<script lang="ts">\nexport const meta = \{ auth: true \}\n<\/script>\n\n<script setup lang="ts">\nimport Card from "\.\.\/components\/Card\.vue"/)
    assert.match(await read(vue, 'app/views/router.ts'), /import\('\.\/pages\/settings\.vue'\)/)

    plan = await planRouterUpgrade(angular)
    assert.equal(plan.framework, 'angular')
    assert.deepEqual(plan.moves.map((m) => [m.path, rel(angular)(m.to), m.imported]), [
      ['/', 'app/views/pages/Index.ts', 'Home'],
      ['/login', 'app/views/pages/login.ts', 'Login'],
      ['/posts/:id', 'app/views/pages/posts/[id].ts', 'PostDetail'],
    ])
    assert.ok(plan.problems.some((p) => /canActivate \[adminGuard\] has no meta equivalent/.test(p)))
    assert.ok(plan.manual.some((m) => /\/admin shows the same component as \//.test(m)))
    await applyRouterUpgrade(angular, plan)
    const home = await read(angular, 'app/views/pages/Index.ts')
    // "./posts.store" has no extension to keep: only the folder changes.
    assert.match(home, /from '\.\.\/providers\/posts\.store'/)
    assert.match(home, /export default Home\n$/)
    assert.match(await read(angular, 'app/views/pages/login.ts'), /export const meta = \{ guest: true \}/)

    plan = await planRouterUpgrade(svelte)
    assert.equal(plan.framework, 'svelte')
    // No catch-all route: the NotFound page becomes _not-found anyway.
    assert.deepEqual(plan.moves.map((m) => [m.path, rel(svelte)(m.to)]), [
      ['/', 'app/views/pages/Index.svelte'],
      ['/dashboard', 'app/views/pages/dashboard.svelte'],
      ['*', 'app/views/pages/_not-found.svelte'],
    ])
    await applyRouterUpgrade(svelte, plan)
    assert.match(await read(svelte, 'app/views/pages/dashboard.svelte'), /^<script module lang="ts">\n  export const meta = \{ auth: true \}\n<\/script>\n\n<script lang="ts">/)
  } finally {
    for (const d of [vue, angular, svelte]) await fs.rm(d, { recursive: true, force: true })
  }
})

test('tylix router:compat: native pages that behave differently on the router engine, and URLs groups changed', async () => {
  assert.equal(pathBeforeGroups('_marketing/Pricing.tyx'), '/_marketing/pricing')
  assert.equal(pathBeforeGroups('_app/posts/[id]/Index.tyx'), '/_app/posts/:id')
  const page = (name, sections = '') => `page ${name}\n${sections}template\n  <p>${name}</p>\n`
  const dir = await project({
    'tylix.config.js': "export default { navigation: { mode: 'client', engine: 'classic' }, ssr: true }\n",
    'app/pages/Home.tyx': page('Home'),
    'app/pages/admin/Index.tyx': page('Admin', 'permissions\n    admin.view\n'),
    'app/pages/posts/Index.tyx': page('Posts', 'prefetch\n    Posts.latest\n'),
    'app/pages/_marketing/Pricing.tyx': 'page Pricing\ntemplate\n  <input autofocus />\n',
  })
  try {
    const result = await collectCompat(dir)
    assert.equal(result.kind, 'native')
    const byPath = Object.fromEntries(result.pages.map((p) => [p.path, p.changes.map((c) => c.when)]))
    assert.deepEqual(byPath, {
      '/admin': ['router engine'],
      '/posts': ['router engine with ssr'],
      '/pricing': ['router engine', 'since 3.0'],
    })
    assert.match(result.pages.find((p) => p.path === '/pricing').changes[1].change, /before route groups it was \/_marketing\/pricing/)
    assert.ok(result.notes.some((n) => n.startsWith('navigateTo() and router.navigate() resolve to { status }')))
    // No engine named: the router engine, the default since 3.0, and how to go back.
    const plain = await project({ 'tylix.config.js': "export default { navigation: 'client' }\n", 'app/pages/Home.tyx': page('Home') })
    try {
      const upgraded = await collectCompat(plain)
      assert.equal(upgraded.engine, 'router')
      assert.ok(upgraded.notes.some((n) => n.includes('the default since 3.0')))
      assert.ok(upgraded.notes.some((n) => n.includes('engine: "classic"')))
    } finally {
      await fs.rm(plain, { recursive: true, force: true })
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
