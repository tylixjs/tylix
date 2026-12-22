import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { buildPageBundle, loadPageBundle, pageRenderSettings } from './pageBundle.js'
import { mayPrerender } from './prerender.js'

const PAGES = {
  'Home.tyx': 'page Home\n\ntemplate\n  <h1>Home</h1>\n',
  'About.tyx': 'page About\n\nstate\n  n: 2\n\ntemplate\n  <p>{{ n + 1 }} {{ new Date(0).getTime() }}</p>\n',
  'Off.tyx': 'page Off\n\nmeta\n  prerender false\n\ntemplate\n  <p>off</p>\n',
  'Clock.tyx': 'page Clock\n\ntemplate\n  <p>{{ new Date().getFullYear() }}</p>\n',
  'Now.tyx': 'page Now\n\ntemplate\n  <p>{{ Date.now() > 0 }}</p>\n',
  'Chance.tyx': 'page Chance\n\ntemplate\n  <p>{{ Math.random() < 2 }}</p>\n',
  'Uuid.tyx': 'page Uuid\n\ntemplate\n  <p>{{ crypto.randomUUID().length }}</p>\n',
  'Host.tyx': 'page Host\n\ntemplate\n  <p>{{ window.location.origin }}</p>\n',
  'Agent.tyx': 'page Agent\n\ntemplate\n  <p>{{ navigator.userAgent }}</p>\n',
  'Broken.tyx': 'page Broken\n\ntemplate\n  <p>{{ missing.name }}</p>\n',
  'Loaded.tyx': 'page Loaded\n\nload\n  me: "/api/me"\n\ntemplate\n  <p>{{ me.ok }}</p>\n',
  'posts/[id].tyx': 'page Post\n\ntemplate\n  <p>post</p>\n',
}

async function app(t, files = PAGES, config = { ssr: true }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-prerender-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(dir, name.startsWith('app/') ? name : `app/pages/${name}`)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, text)
  }
  const settings = await pageRenderSettings(dir, config, { production: true })
  const { manifest } = await buildPageBundle(dir, { settings })
  return { dir, settings, manifest, routes: manifest.pages.filter((p) => p.prerendered).map((p) => p.route).sort() }
}

test('only pages that are the same for everybody are prerendered', async (t) => {
  const { dir, settings, manifest, routes } = await app(t)
  assert.deepEqual(routes, ['/', '/about', '/home'])
  const { bundle } = await loadPageBundle(dir, { settings })
  const about = manifest.pages.find((p) => p.route === '/about')
  assert.deepEqual(about.prerendered.map((d) => d.locale), [''])
  const html = (await bundle.prerendered(about.prerendered[0].file)).toString()
  assert.match(html, /<div id="app"><p>3 0<\/p><\/div>/)
  assert.match(html, /id="tylix-ssr"/)
  assert.ok(!html.includes(manifest.slot))
  // A file the manifest names and the folder lacks is found at startup.
  await fs.rm(path.join(dir, '.tylix', 'pages', about.prerendered[0].file))
  await assert.rejects(loadPageBundle(dir, { settings }), /_prerendered\/\w+\.html is missing/)
})

test('without ssr nothing is prerendered', async (t) => {
  assert.deepEqual((await app(t, PAGES, {})).routes, [])
})

test('translations: a document per locale, the default first', async (t) => {
  const { manifest } = await app(
    t,
    {
      'Hi.tyx': 'page Hi\n\ntemplate\n  <p>{{ t("hi") }}</p>\n',
      'app/lang/fr.json': '{ "hi": "Bonjour" }',
      'app/lang/en.json': '{ "hi": "Hello" }',
    },
    { ssr: true, i18n: { default: 'fr' } },
  )
  assert.deepEqual(manifest.pages.find((p) => p.route === '/hi').prerendered.map((d) => d.locale), ['fr', 'en'])
})

test('pages with a guard or params are not tried', () => {
  assert.equal(mayPrerender({ path: '/a' }), true)
  assert.equal(mayPrerender({ path: '/a', permissions: ['x'] }), false)
  assert.equal(mayPrerender({ path: '/a', meta: { auth: true } }), false)
  assert.equal(mayPrerender({ path: '/a', meta: { prerender: false } }), false)
  assert.equal(mayPrerender({ path: '/:id', params: ['id'] }), false)
})
