import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Router } from '@tylix/core'
import { PROPS_SLOT } from '@tylix/compiler'
import { BUNDLE_DIR, PageBundleError, buildPageBundle, loadPageBundle, pageRenderSettings } from './pageBundle.js'
import { registerBundleRoutes, registerPageRoutes } from './createApp.js'

const PAGES = {
  'package.json': JSON.stringify({ name: 'bundle-test' }),
  'public/tailwind.css': 'body{margin:0}',
  'app/head.html': '<meta name="bundle-test" content="1">',
  'app/pages/_layout.tyx': 'component Main\n\ntemplate\n  <div><Badge /><main data-tylix-slot="true"></main></div>\n',
  'app/pages/components/Badge.tyx': '<template>\n<span class="badge">B</span>\n</template>\n',
  'app/pages/Home.tyx': 'page Home\n\ntemplate\n  <h1>Home</h1>\n',
  'app/pages/posts/Index.tyx': 'page PostsIndex\n\ntemplate\n  <h1>Posts</h1>\n',
  'app/pages/posts/create.tyx': 'page PostsCreate\n\ntemplate\n  <h1>New post</h1>\n',
  'app/pages/posts/[id].tyx': 'page PostShow\n\nprops\n  id: string\n\ntemplate\n  <h1>Post {{ id }}</h1>\n  <p>Marker text: /*__TYLIX_PROPS__*/{}</p>\n',
  'app/pages/_not-found.tyx': 'page NotFound\n\ntemplate\n  <h1>Nothing here</h1>\n',
  'app/pages/docs/_not-found.tyx': 'page DocsNotFound\n\ntemplate\n  <h1>No such doc</h1>\n',
  'app/pages/errors/403.tyx':
    'page Forbidden\n\nprops\n  status: number\n  message: string\n  path: string\n\ntemplate\n  <h1>{{ status }} {{ message }} {{ path }}</h1>\n',
  'app/pages/errors/5xx.tyx':
    'page ServerError\n\nprops\n  status: number\n  requestId: string\n\ntemplate\n  <h1>{{ status }} {{ requestId }}</h1>\n',
}

async function makeApp(files = PAGES) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-bundle-'))
  await write(dir, files)
  return dir
}

async function write(dir, files) {
  for (const [file, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true })
    await fs.writeFile(path.join(dir, file), content)
  }
}

const settingsFor = (dir, config = {}) => pageRenderSettings(dir, { channels: { port: 6001 }, ...config })

function fakeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) {
      this.statusCode = code
      return this
    },
    setHeader(k, v) {
      this.headers[k] = v
    },
    end(body) {
      this.body = String(body)
    },
    json(data) {
      this.setHeader('Content-Type', 'application/json')
      this.end(JSON.stringify(data))
    },
  }
}

async function get(router, pages, url) {
  const res = fakeRes()
  const req = { method: 'GET', url, id: 'req-1', headers: { accept: 'text/html' } }
  const match = router.match('GET', url)
  if (match) {
    req.params = match.params
    await match.handler(req, res)
  } else if (!(await pages.renderNotFound(req, res))) {
    return null
  }
  // The page's own code is a script file: `page` is what the server sends
  // for it (null for a page without one).
  const src = /<script src="([^"]+)" data-tylix-page[^>]*><\/script>/.exec(res.body ?? '')?.[1] ?? null
  let page = null
  if (src) {
    const file = fakeRes()
    const asset = router.match('GET', src)
    if (asset) {
      await asset.handler({ method: 'GET', url: src, headers: {}, params: asset.params }, file)
      page = file.statusCode === 200 ? file.body : null
    }
  }
  return { status: res.statusCode, body: res.body, page }
}

test('the bundle lists pages in the order the server registers them', async () => {
  const dir = await makeApp()
  try {
    const { manifest } = await buildPageBundle(dir, { settings: await settingsFor(dir) })
    assert.deepEqual(
      manifest.pages.map((p) => [p.route, p.file, p.params]),
      [
        ['/home', 'Home.html', []],
        ['/posts', 'posts/Index.html', []],
        ['/posts/create', 'posts/create.html', []],
        ['/posts/:id', 'posts/[id].html', ['id']],
        ['/', 'Home.html', []],
      ],
    )
    assert.deepEqual(manifest.notFound, [
      { prefix: '/', file: '_not-found.html' },
      { prefix: '/docs', file: 'docs/_not-found.html' },
    ])
    assert.deepEqual(manifest.errors, { 403: 'errors/403.html', '5xx': 'errors/5xx.html' })
    assert.equal(manifest.slot, PROPS_SLOT)
    assert.match(manifest.stylesheets[0], /^\/tailwind\.css\?v=[0-9a-f]{10}$/)

    // Each file has the marker at its recorded byte offset (the [id] page
    // prints the marker text too, so that file has it twice).
    for (const [name, { slot }] of Object.entries(manifest.files)) {
      const html = await fs.readFile(path.join(dir, BUNDLE_DIR, name))
      assert.equal(html.subarray(slot, slot + PROPS_SLOT.length).toString(), PROPS_SLOT, name)
    }
    assert.equal(await fs.readFile(path.join(dir, '.tylix', '.gitignore'), 'utf-8'), '*\n')

    // The runtime and the shared components are two files every page loads.
    const assets = Object.entries(manifest.assets)
    const H = (s) => s.replace(/[0-9a-f]{12}/, 'H')
    assert.deepEqual(
      assets.slice(0, 2).map(([url, entry]) => [H(url), H(entry.file), H(entry.br), H(entry.gzip)]),
      [
        ['/_tylix/assets/runtime.H.js', '_assets/runtime.H.js', '_assets/runtime.H.js.br', '_assets/runtime.H.js.gz'],
        ['/_tylix/assets/app.H.js', '_assets/app.H.js', '_assets/app.H.js.br', '_assets/app.H.js.gz'],
      ],
    )
    // Then each page's own code, once per distinct file, so no page has an
    // inline script of its own (a strict Content-Security-Policy works).
    const pageAssets = assets.slice(2)
    assert.ok(pageAssets.length > 0)
    for (const [url, entry] of pageAssets) {
      assert.deepEqual([H(url), H(entry.file), H(entry.br), H(entry.gzip)], ['/_tylix/assets/page.H.js', '_assets/page.H.js', '_assets/page.H.js.br', '_assets/page.H.js.gz'])
    }
    for (const name of Object.keys(manifest.files)) {
      const html = await fs.readFile(path.join(dir, BUNDLE_DIR, name), 'utf-8')
      const src = /<script src="([^"]+)" data-tylix-page[^>]*><\/script>/.exec(html)?.[1]
      assert.ok(src && manifest.assets[src], `${name} loads its page file`)
      assert.ok(!html.includes('<script data-tylix-page>'), name)
    }
    // The inline scripts the pages still have (the theme script), hashed
    // for script-src.
    assert.ok(manifest.csp.scriptHashes.length > 0)
    for (const hash of manifest.csp.scriptHashes) assert.match(hash, /^'sha256-[A-Za-z0-9+/]+=*'$/)
    assert.deepEqual(manifest.csp.scriptHashes, [...manifest.csp.scriptHashes].sort())
    const app = await fs.readFile(path.join(dir, BUNDLE_DIR, assets[1][1].file), 'utf-8')
    // The compressed copies hold the same file.
    const zlib = await import('node:zlib')
    assert.equal(zlib.brotliDecompressSync(await fs.readFile(path.join(dir, BUNDLE_DIR, assets[1][1].br))).toString(), app)
    assert.equal(zlib.gunzipSync(await fs.readFile(path.join(dir, BUNDLE_DIR, assets[1][1].gzip))).toString(), app)
    assert.match(app, /__S0_Badge/)
    const home = await fs.readFile(path.join(dir, BUNDLE_DIR, 'Home.html'), 'utf-8')
    for (const [url] of assets.slice(0, 2)) assert.ok(home.includes(`<script src="${url}"`), url)
    assert.ok(!home.includes('__S0_Badge'))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('serving from the bundle gives the same responses as compiling each page', async () => {
  const dir = await makeApp()
  try {
    const settings = await settingsFor(dir)
    await buildPageBundle(dir, { settings })
    const loaded = await loadPageBundle(dir, { settings })
    assert.equal(loaded.status, 'ok')

    const compiledRouter = new Router()
    const compiled = await registerPageRoutes(compiledRouter, dir, {
      production: true,
      compilerOptions: settings.language,
      ...settings,
    })
    const bundleRouter = new Router()
    const bundled = registerBundleRoutes(bundleRouter, loaded.bundle)

    assert.deepEqual(bundled.routes, compiled.routes)

    const urls = ['/', '/home', '/posts', '/posts/create', '/posts/42', '/posts/%3C%2Fscript%3E%3C!--', '/docs/missing', '/nope']
    for (const url of urls) {
      const a = await get(compiledRouter, compiled, url)
      const b = await get(bundleRouter, bundled, url)
      assert.ok(a, url)
      assert.deepEqual(b, a, url)
    }
    assert.match((await get(bundleRouter, bundled, '/docs/missing')).body, /DocsNotFound/)

    // Both serve the same script files, cached for good.
    const assetUrls = [...(await get(bundleRouter, bundled, '/')).body.matchAll(/<script src="([^"]+)" data-tylix-(?:asset|page)/g)].map((m) => m[1])
    assert.equal(assetUrls.length, 3)
    for (const url of assetUrls) {
      const res = fakeRes()
      await bundleRouter.match('GET', url).handler({ params: bundleRouter.match('GET', url).params }, res)
      assert.equal(res.statusCode, 200)
      assert.equal(res.headers['Content-Type'], 'text/javascript; charset=utf-8')
      assert.equal(res.headers['Cache-Control'], 'public, max-age=31536000, immutable')
      assert.deepEqual(await get(compiledRouter, compiled, url), { status: 200, body: res.body, page: null })

      // Brotli, else gzip, when the browser accepts it.
      for (const [accept, encoding] of [['gzip, deflate, br', 'br'], ['gzip', 'gzip'], ['identity', undefined]]) {
        const compressed = fakeRes()
        compressed.end = function (body) {
          this.raw = body
        }
        const m = bundleRouter.match('GET', url)
        await m.handler({ params: m.params, headers: { 'accept-encoding': accept } }, compressed)
        assert.equal(compressed.headers['Content-Encoding'], encoding, accept)
        assert.equal(compressed.headers.Vary, 'Accept-Encoding')
        const zlib = await import('node:zlib')
        const decoded = encoding === 'br' ? zlib.brotliDecompressSync(compressed.raw) : encoding === 'gzip' ? zlib.gunzipSync(compressed.raw) : compressed.raw
        assert.equal(decoded.toString(), res.body)
      }
    }
    assert.equal((await get(bundleRouter, bundled, '/_tylix/assets/app.000000000000.js')).status, 404)
    assert.equal((await get(bundleRouter, bundled, '/nope')).status, 404)

    const req = { url: '/admin?x=1', id: 'req-9' }
    for (const [status, info] of [
      [403, { message: 'Not yours </script>' }],
      [500, { requestId: 'abc' }],
      [503, {}],
      [404, {}],
      [418, {}],
    ]) {
      const a = await compiled.renderAppErrorPage(req, status, info)
      const b = await bundled.renderAppErrorPage(req, status, info)
      assert.equal(b === null ? null : String(b), a, String(status))
    }
    assert.equal(await bundled.renderAppErrorPage(req, 404, {}), null)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('a bundle is only used while it matches the app', async () => {
  const dir = await makeApp({
    ...PAGES,
    'app/pages/Shared.tyx': 'page Shared\n\nimport Card from "../../shared/Card"\n\ntemplate\n  <Card />\n',
    'shared/Card.tyx': '<template>\n<b>card</b>\n</template>\n',
  })
  try {
    const settings = await settingsFor(dir)
    assert.deepEqual(await loadPageBundle(dir, { settings }), { status: 'missing' })

    const { manifest } = await buildPageBundle(dir, { settings })
    assert.deepEqual(manifest.extraInputs, ['shared/Card.tyx'])
    assert.equal((await loadPageBundle(dir, { settings })).status, 'ok')

    // Other settings than the build used.
    const other = await loadPageBundle(dir, { settings: { ...settings, loadingBar: false } })
    assert.equal(other.status, 'stale')
    assert.match(other.reason, /settings/)

    // A component outside app/ that a page imports.
    await write(dir, { 'shared/Card.tyx': '<template>\n<b>new card</b>\n</template>\n' })
    assert.deepEqual(await loadPageBundle(dir, { settings }), { status: 'stale', reason: 'shared/Card.tyx changed since the build' })
    await buildPageBundle(dir, { settings })

    await write(dir, { 'app/pages/About.tyx': 'page About\n\ntemplate\n  <h1>About</h1>\n' })
    assert.deepEqual(await loadPageBundle(dir, { settings }), { status: 'stale', reason: 'app/pages/About.tyx was added since the build' })
    await buildPageBundle(dir, { settings })

    await write(dir, { 'public/tailwind.css': 'body{margin:1px}' })
    assert.match((await loadPageBundle(dir, { settings })).reason, /stylesheets/)
    await buildPageBundle(dir, { settings })
    assert.equal((await loadPageBundle(dir, { settings })).status, 'ok')

    // A file whose slot moved is refused, not served wrong.
    const file = path.join(dir, BUNDLE_DIR, 'Home.html')
    await fs.writeFile(file, 'x' + (await fs.readFile(file, 'utf-8')))
    await assert.rejects(loadPageBundle(dir, { settings }), /no props slot at byte/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('a page that fails to compile fails the build and keeps the previous bundle', async () => {
  const dir = await makeApp()
  try {
    const settings = await settingsFor(dir)
    await buildPageBundle(dir, { settings })
    const before = await fs.readFile(path.join(dir, BUNDLE_DIR, 'manifest.json'), 'utf-8')

    await write(dir, { 'app/pages/Broken.tyx': 'page Broken\n\nimport Missing from "./components/Missing"\n\ntemplate\n  <Missing />\n' })
    const err = await buildPageBundle(dir, { settings }).catch((e) => e)
    assert.ok(err instanceof PageBundleError)
    assert.deepEqual(
      err.failures.map((f) => path.relative(dir, f.file)),
      [path.join('app', 'pages', 'Broken.tyx')],
    )
    assert.match(err.failures[0].error.message, /Cannot find component file/)
    assert.equal(await fs.readFile(path.join(dir, BUNDLE_DIR, 'manifest.json'), 'utf-8'), before)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('navigation.engine picks the runtime file; changing it makes the bundle stale', async () => {
  const dir = await makeApp()
  try {
    // The router engine is the default since 3.0, and settings always
    // name the engine: a 2.x bundle (classic, no navigationEngine) is stale.
    const router = await settingsFor(dir, { navigation: 'client' })
    assert.equal(router.navigationEngine, 'router')
    assert.equal((await settingsFor(dir, { navigation: { mode: 'client', engine: 'router' } })).navigationEngine, 'router')
    const classic = await settingsFor(dir, { navigation: { mode: 'client', engine: 'classic' } })
    assert.equal(classic.navigationEngine, 'classic')
    await assert.rejects(settingsFor(dir, { navigation: { mode: 'client', engine: 'fast' } }), /navigation\.engine must be "classic" or "router", got "fast"/)

    const runtimeOf = async (manifest) => {
      const [, entry] = Object.entries(manifest.assets).find(([url]) => /\/runtime\.[0-9a-f]+\.js$/.test(url))
      return fs.readFile(path.join(dir, BUNDLE_DIR, entry.file), 'utf-8')
    }
    const built = await buildPageBundle(dir, { settings: router })
    const code = await runtimeOf(built.manifest)
    assert.ok(code.includes('function createNavigator('))
    assert.ok(!code.includes('async function __tylixNavigate('))
    assert.equal((await loadPageBundle(dir, { settings: router })).status, 'ok')
    assert.equal((await loadPageBundle(dir, { settings: classic })).status, 'stale')
    // Compiling each page (tylix dev) loads the same runtime file.
    const compiledRouter = new Router()
    const compiled = await registerPageRoutes(compiledRouter, dir, { production: true, compilerOptions: router.language, ...router })
    const runtimeUrl = Object.keys(built.manifest.assets).find((url) => url.includes('/runtime.'))
    assert.ok((await get(compiledRouter, compiled, '/')).body.includes(`src="${runtimeUrl}"`))

    const again = await buildPageBundle(dir, { settings: classic })
    assert.ok((await runtimeOf(again.manifest)).includes('async function __tylixNavigate('))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('nested layouts: a layout with `nested true` renders inside the one above it', async () => {
  const dir = await makeApp({
    'package.json': JSON.stringify({ name: 'bundle-nested' }),
    'app/pages/_layout.tyx': 'component Root\n\ntemplate\n  <div class="root"><main data-tylix-slot="true"></main></div>\n',
    'app/pages/dash/_layout.tyx': 'component Dash\n\nmeta\n  nested true\n\ntemplate\n  <section class="dash"><div data-tylix-slot="true"></div></section>\n',
    'app/pages/dash/Index.tyx': 'page DashIndex\n\ntemplate\n  <h1>Dash</h1>\n',
    'app/pages/other/_layout.tyx': 'component Other\n\ntemplate\n  <section class="other"><div data-tylix-slot="true"></div></section>\n',
    'app/pages/other/Index.tyx': 'page OtherIndex\n\ntemplate\n  <h1>Other</h1>\n',
    'app/pages/Home.tyx': 'page Home\n\ntemplate\n  <h1>Home</h1>\n',
  })
  try {
    const settings = await settingsFor(dir)
    const { manifest } = await buildPageBundle(dir, { settings })
    const layouts = Object.fromEntries(manifest.pages.map((p) => [p.route, p.layouts]))
    assert.deepEqual(layouts['/dash'], ['_layout.tyx', 'dash/_layout.tyx'])
    // Without `nested`, a layout replaces the one above it, as before.
    assert.deepEqual(layouts['/other'], ['other/_layout.tyx'])
    assert.deepEqual(layouts['/home'], ['_layout.tyx'])

    const loaded = await loadPageBundle(dir, { settings })
    const bundleRouter = new Router()
    const bundled = registerBundleRoutes(bundleRouter, loaded.bundle)
    const compiledRouter = new Router()
    const compiled = await registerPageRoutes(compiledRouter, dir, { production: true, compilerOptions: settings.language, ...settings })
    for (const url of ['/dash', '/other', '/home']) assert.deepEqual(await get(bundleRouter, bundled, url), await get(compiledRouter, compiled, url), url)
    const dash = (await get(bundleRouter, bundled, '/dash')).page
    assert.match(dash, /layers: \[/)
    assert.match(dash, /class __Layout0\b/)
    assert.match(dash, /class __Layout1\b/)
    assert.doesNotMatch((await get(bundleRouter, bundled, '/other')).page, /layers: \[/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('router.routes: the table gives pages their paths, layouts and permissions, in the bundle and the compiled server alike', async () => {
  const routes = [
    { group: 'dash', layout: ['_layout.tyx', 'dash/_shell.tyx'], permissions: ['dash.view'], children: [{ id: 'dash', path: '/dashboard', page: 'dash/Index' }] },
    { path: '/', page: 'Home', layout: null },
  ]
  const dir = await makeApp({
    'package.json': JSON.stringify({ name: 'bundle-table', type: 'module' }),
    'tylix.config.js': `export default { router: { routes: ${JSON.stringify(routes)} } }\n`,
    'app/pages/_layout.tyx': 'component Root\n\ntemplate\n  <div class="root"><main data-tylix-slot="true"></main></div>\n',
    // Any file can be a layout in a table; this one has no `nested`.
    'app/pages/dash/_shell.tyx': 'component Shell\n\ntemplate\n  <section class="shell"><div data-tylix-slot="true"></div></section>\n',
    'app/pages/dash/Index.tyx': 'page DashIndex\n\ntemplate\n  <h1>Dash</h1>\n',
    'app/pages/Home.tyx': 'page Home\n\ntemplate\n  <h1>Home</h1>\n',
    'app/pages/Unlisted.tyx': 'page Unlisted\n\ntemplate\n  <h1>Unlisted</h1>\n',
  })
  try {
    const settings = await settingsFor(dir, { router: { routes } })
    const { manifest } = await buildPageBundle(dir, { settings })
    assert.deepEqual(
      manifest.pages.map((p) => [p.route, p.id, p.layouts, p.permissions]),
      [
        ['/dashboard', 'dash', ['_layout.tyx', 'dash/_shell.tyx'], ['dash.view']],
        ['/', 'home', [], []],
      ],
    )
    const loaded = await loadPageBundle(dir, { settings })
    const bundleRouter = new Router()
    const bundled = registerBundleRoutes(bundleRouter, loaded.bundle)
    const compiledRouter = new Router()
    const compiled = await registerPageRoutes(compiledRouter, dir, { production: true, compilerOptions: settings.language, ...settings })
    for (const url of ['/dashboard', '/']) assert.deepEqual(await get(bundleRouter, bundled, url), await get(compiledRouter, compiled, url), url)
    const dash = (await get(bundleRouter, bundled, '/dashboard')).page
    assert.match(dash, /class __Layout1\b/)
    assert.match(dash, /dash\.view/)
    assert.doesNotMatch((await get(bundleRouter, bundled, '/')).page, /__Layout/)
    // A page the table doesn't list is no route.
    assert.equal((await get(bundleRouter, bundled, '/unlisted'))?.status ?? 404, 404)

    // A changed table makes the bundle stale.
    const changed = await settingsFor(dir, { router: { routes: routes.slice(1) } })
    assert.notDeepEqual(changed.routeTable, settings.routeTable)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('_loading.tyx: the nearest one replaces app/loading.tyx for the pages below it, and is no route', async () => {
  const dir = await makeApp({
    'package.json': JSON.stringify({ name: 'bundle-loading' }),
    'app/loading.tyx': 'component Loading\n\ntemplate\n  <div class="main-loading"></div>\n',
    'app/pages/admin/_loading.tyx': 'component AdminLoading\n\ntemplate\n  <div class="admin-loading"></div>\n',
    'app/pages/admin/users/Index.tyx': 'page Users\n\ntemplate\n  <h1>Users</h1>\n',
    'app/pages/Home.tyx': 'page Home\n\ntemplate\n  <h1>Home</h1>\n',
  })
  try {
    const settings = await settingsFor(dir)
    const { manifest } = await buildPageBundle(dir, { settings })
    assert.deepEqual(manifest.pages.map((p) => p.route), ['/home', '/admin/users', '/'])
    const loaded = await loadPageBundle(dir, { settings })
    const bundleRouter = new Router()
    const bundled = registerBundleRoutes(bundleRouter, loaded.bundle)
    const compiledRouter = new Router()
    const compiled = await registerPageRoutes(compiledRouter, dir, { production: true, compilerOptions: settings.language, ...settings })
    for (const url of ['/admin/users', '/home']) assert.deepEqual(await get(bundleRouter, bundled, url), await get(compiledRouter, compiled, url), url)
    // The loading page is part of the page's code (its own file).
    const both = ({ body, page }) => body + (page ?? '')
    const users = both(await get(bundleRouter, bundled, '/admin/users'))
    assert.match(users, /admin-loading/)
    assert.doesNotMatch(users, /main-loading/)
    assert.match(both(await get(bundleRouter, bundled, '/home')), /main-loading/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
