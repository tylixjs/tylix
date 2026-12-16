import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Router } from '@tylix/core'
import * as compiler from '@tylix/compiler'
import { buildPageBundle, loadPageBundle, pageRenderSettings } from './pageBundle.js'
import { registerBundleRoutes, registerPageRoutes } from './createApp.js'
import { createPageSsr, ssrSettings, wantsServerRender } from './pageSsr.js'

const FILES = {
  'package.json': JSON.stringify({ name: 'ssr-test' }),
  'public/tailwind.css': 'body{margin:0}',
  'app/capabilities/Greeting.tyx':
    'capability Greeting\n\nstate\n  text: ""\n\ninit\n  async {\n    const r = await useApi("/api/greeting")\n    if r.ok {\n      this.text = r.data.text\n    }\n  }\n',
  'app/pages/Home.tyx': 'page Home\n\nneeds Greeting\n\ntemplate\n  <h1 id="greeting">{{ Greeting.text }}</h1>\n',
}

async function makeApp() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-ssr-'))
  for (const [file, content] of Object.entries(FILES)) {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true })
    await fs.writeFile(path.join(dir, file), content)
  }
  return dir
}

function apiRouter() {
  const router = new Router()
  // The visitor's own data: who they are comes from their cookie.
  router.get('/api/greeting', (req, res) => res.json({ text: `Hello ${req.cookies?.who ?? 'guest'}` }))
  return router
}

async function get(router, url, headers = {}) {
  return send(router, url, headers)
}

async function send(router, url, headers) {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    // What went out, write by write: a streamed page is two.
    chunks: [],
    headersSent: false,
    destroyed: false,
    status(code) {
      this.statusCode = code
      return this
    },
    setHeader(k, v) {
      if (this.headersSent) throw new Error(`${k} set after the headers were sent`)
      this.headers[k] = v
    },
    write(chunk) {
      this.headersSent = true
      this.chunks.push(String(chunk))
    },
    end(body) {
      if (body !== undefined) this.chunks.push(String(body))
      this.headersSent = true
      this.body = this.chunks.join('')
    },
    json(data) {
      this.end(JSON.stringify(data))
    },
  }
  const match = router.match('GET', url)
  await match.handler({ method: 'GET', url, id: 'r1', headers: { accept: 'text/html', ...headers }, params: match.params }, res)
  return res
}

test('ssr settings and which requests get a server render', () => {
  assert.deepEqual(ssrSettings(undefined), { ssr: false })
  assert.deepEqual(ssrSettings(true), { ssr: true })
  assert.throws(() => ssrSettings('yes'), /ssr must be true or false/)
  assert.equal(wantsServerRender({ headers: {} }), true)
  assert.equal(wantsServerRender({ headers: { 'sec-fetch-mode': 'navigate' } }), true)
  assert.equal(wantsServerRender({ headers: { 'sec-fetch-mode': 'cors' } }), false)
  assert.equal(wantsServerRender({ headers: { 'x-tylix-navigation': '1' } }), false)
})

test('pages are rendered on the server, from the bundle and compiled alike', async () => {
  const dir = await makeApp()
  try {
    const settings = await pageRenderSettings(dir, { ssr: true })
    assert.equal(settings.ssr, true)
    const { manifest } = await buildPageBundle(dir, { settings })
    assert.equal(manifest.ssr, true)
    const loaded = await loadPageBundle(dir, { settings })
    assert.equal(loaded.status, 'ok')

    const bundleRouter = apiRouter()
    registerBundleRoutes(bundleRouter, loaded.bundle, { ssr: createPageSsr(bundleRouter, { production: true }), compiler })
    const compiledRouter = apiRouter()
    await registerPageRoutes(compiledRouter, dir, {
      production: true,
      compilerOptions: settings.language,
      ...settings,
      ssr: createPageSsr(compiledRouter, { production: true }),
    })

    for (const router of [bundleRouter, compiledRouter]) {
      const ann = await get(router, '/', { cookie: 'who=Ann', 'sec-fetch-mode': 'navigate' })
      assert.equal(ann.statusCode, 200)
      assert.match(ann.body, /<div id="app"><h1 id="greeting">Hello Ann<\/h1><\/div>/)
      assert.match(ann.body, /window\.__TYLIX_PAGE_SSR__=/)
      assert.equal(ann.headers['Cache-Control'], 'private, no-cache')
      // Streamed: the head first, with preload hints for the shared
      // scripts and without the loading screen, then the rendered page,
      // then the end of the document.
      assert.equal(ann.chunks.length, 3)
      assert.match(ann.chunks[2], /^\s*<\/body>/)
      assert.equal(ann.headers['X-Accel-Buffering'], 'no')
      assert.match(ann.chunks[0], /<link rel="stylesheet" href="\/tailwind\.css[^"]*">/)
      assert.match(ann.chunks[0], /<link rel="preload" href="\/_tylix\/assets\/runtime\.[0-9a-f]+\.js" as="script">/)
      assert.doesNotMatch(ann.chunks[0], /tylix-loading-screen|<div id="app">/)
      assert.ok(ann.chunks[1].startsWith('<div id="app"><h1 id="greeting">'))
      // Another visitor, another page.
      assert.match((await get(router, '/')).body, /<h1 id="greeting">Hello guest<\/h1>/)
      // Client navigation renders in the browser: the plain document.
      const nav = await get(router, '/', { cookie: 'who=Ann', 'x-tylix-navigation': '1' })
      assert.match(nav.body, /<div id="app"><\/div>/)
      assert.doesNotMatch(nav.body, /__TYLIX_PAGE_SSR__/)
      assert.equal(nav.chunks.length, 1)
    }

    // A render that takes too long: the head is out, the plain document
    // follows it, loading screen and all, and the page renders in the
    // browser.
    const slowRouter = new Router()
    slowRouter.get('/api/greeting', async (req, res) => {
      await new Promise((r) => setTimeout(r, 200))
      res.json({ text: 'late' })
    })
    registerBundleRoutes(slowRouter, loaded.bundle, { ssr: createPageSsr(slowRouter, { production: true, timeoutMs: 30 }), compiler })
    const logged = []
    const error = console.error
    console.error = (...args) => logged.push(args.join(' '))
    let slow
    try {
      slow = await get(slowRouter, '/')
    } finally {
      console.error = error
    }
    assert.equal(slow.chunks.length, 2)
    assert.equal(slow.statusCode, 200)
    assert.ok(slow.chunks[1].startsWith('<div id="tylix-loading-screen"'))
    assert.match(slow.chunks[1], /<div id="app"><\/div>/)
    assert.doesNotMatch(slow.body, /__TYLIX_PAGE_SSR__/)
    assert.match(logged.join('\n'), /longer than 30 ms/)
    const plain = await loaded.bundle.render('Home.html', {})
    assert.equal(slow.body.replace(/<link rel="preload" [^>]+>\n {2}/g, ''), Buffer.isBuffer(plain) ? plain.toString('utf8') : String(plain))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('translations: the server renders in the visitor\'s locale, from the bundle and compiled alike', async () => {
  const dir = await makeApp()
  try {
    await fs.mkdir(path.join(dir, 'app/lang'), { recursive: true })
    await fs.writeFile(path.join(dir, 'app/lang/en.json'), JSON.stringify({ hi: 'Hello' }))
    await fs.writeFile(path.join(dir, 'app/lang/fr.json'), JSON.stringify({ hi: 'Bonjour' }))
    await fs.writeFile(path.join(dir, 'app/pages/Hi.tyx'), 'page Hi\n\ntemplate\n  <h1 id="hi">{{ t("hi") }}</h1>\n')
    const settings = await pageRenderSettings(dir, { ssr: true })
    assert.deepEqual(settings.i18n.locales, ['en', 'fr'])
    await buildPageBundle(dir, { settings })
    const loaded = await loadPageBundle(dir, { settings })
    assert.equal(loaded.status, 'ok')

    const bundleRouter = apiRouter()
    registerBundleRoutes(bundleRouter, loaded.bundle, { ssr: createPageSsr(bundleRouter, { production: true }), compiler })
    const compiledRouter = apiRouter()
    await registerPageRoutes(compiledRouter, dir, {
      production: true,
      compilerOptions: settings.language,
      ...settings,
      ssr: createPageSsr(compiledRouter, { production: true }),
    })
    for (const router of [bundleRouter, compiledRouter]) {
      const fr = await get(router, '/hi', { 'accept-language': 'fr-CA,fr;q=0.9,en;q=0.5' })
      assert.match(fr.body, /<h1 id="hi">Bonjour<\/h1>/)
      assert.match(fr.body, /"locale":"fr"/)
      assert.match(fr.chunks[0], /<html lang="fr" data-tylix-locales="en fr">/)
      const chosen = await get(router, '/hi', { 'accept-language': 'fr', cookie: 'tylix_locale=en' })
      assert.match(chosen.body, /<h1 id="hi">Hello<\/h1>/)
      assert.match(chosen.body, /<html lang="en" /)
      // Rendered in the browser: the default until the runtime picks.
      assert.match((await get(router, '/hi', { 'accept-language': 'fr', 'x-tylix-navigation': '1' })).body, /<html lang="en" data-tylix-locales="en fr">/)
      assert.match((await get(router, '/hi')).body, /<h1 id="hi">Hello<\/h1>/)
    }

    // A changed message file makes the bundle stale.
    await fs.writeFile(path.join(dir, 'app/lang/fr.json'), JSON.stringify({ hi: 'Salut' }))
    assert.equal((await loadPageBundle(dir, { settings })).status, 'stale')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
