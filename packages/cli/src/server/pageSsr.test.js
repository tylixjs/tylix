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
  const res = {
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
      // Another visitor, another page.
      assert.match((await get(router, '/')).body, /<h1 id="greeting">Hello guest<\/h1>/)
      // Client navigation renders in the browser: the plain document.
      const nav = await get(router, '/', { cookie: 'who=Ann', 'x-tylix-navigation': '1' })
      assert.match(nav.body, /<div id="app"><\/div>/)
      assert.doesNotMatch(nav.body, /__TYLIX_PAGE_SSR__/)
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
