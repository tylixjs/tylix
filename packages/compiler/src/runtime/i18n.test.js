// t(), setLocale() and getLocale() (runtime/i18n.js): in the browser
// (jsdom), and through a server render the browser takes over.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import jsdom from 'jsdom'
import { renderPageDocumentParts, renderSharedAssets, ASSETS_PATH } from '../renderPageDocument.js'
import { renderPageOnServer } from '../ssr/renderOnServer.js'

const { JSDOM, requestInterceptor, VirtualConsole } = jsdom

// Every page's own script file by URL path (named by its content, so pages
// never clash); the fake site serves them with the shared files.
const pageFiles = new Map()
async function renderPageDocument(...args) {
  const { html, page } = await renderPageDocumentParts(...args)
  if (page) pageFiles.set(ASSETS_PATH + page.file, page.code)
  return html
}

const missing = '/nonexistent'

const I18N = {
  default: 'en',
  locales: ['en', 'fr', 'pt-BR'],
  messages: {
    en: {
      title: 'Posts',
      only: 'Only in English',
      hello: 'Hello {name}, you have {total} points',
      count: { '=0': 'No posts', one: '{count} post', other: '{count} posts' },
    },
    fr: {
      title: 'Articles',
      hello: 'Bonjour {name}, vous avez {total} points',
      count: { '=0': 'Aucun article', one: '{count} article', other: '{count} articles' },
    },
    'pt-BR': { title: 'Postagens' },
  },
}

const Page = `
page Home

state
  n: 0

template
  <section>
    <h1 id="title">{{ t("title") }}</h1>
    <p id="count">{{ t("count", { count: n }) }}</p>
    <p id="hello">{{ t("hello", { name: "Ann", total: 1234.5 }) }}</p>
    <p id="only">{{ t("only") }}</p>
    <p id="unknown">{{ t("no.such.key") }}</p>
    <p id="locale">{{ getLocale() }}</p>
    <button id="more" onclick="{{ n = n + 1 }}">+</button>
    <button id="fr" onclick="{{ setLocale('fr') }}">fr</button>
  </section>
`

async function build(source = Page, i18n = I18N, { shellFile = missing } = {}) {
  const assets = await renderSharedAssets({ components: {}, capabilitiesDir: missing, i18n })
  const html = await renderPageDocument(source, {}, {
    stylesheets: [],
    capabilitiesDir: missing,
    headFile: missing,
    shellFile,
    loadingFile: missing,
    assets,
    i18n,
  })
  const readAsset = (src) =>
    src === ASSETS_PATH + assets.runtime.file ? assets.runtime.code : src === ASSETS_PATH + assets.app.file ? assets.app.code : (pageFiles.get(src) ?? null)
  return { assets, html, readAsset }
}

async function open(html, assets, { languages = ['en-US'], cookie = '', url = 'http://localhost/' } = {}) {
  const files = new Map([
    [ASSETS_PATH + assets.runtime.file, assets.runtime.code],
    [ASSETS_PATH + assets.app.file, assets.app.code],
  ])
  const logs = []
  const virtualConsole = new VirtualConsole()
  virtualConsole.on('jsdomError', (e) => logs.push('jsdomError ' + e.message))
  for (const level of ['error', 'warn']) virtualConsole.on(level, (...a) => logs.push(level + ' ' + a.join(' ')))
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url,
    pretendToBeVisual: true,
    virtualConsole,
    resources: {
      interceptors: [
        requestInterceptor((request) => {
          const pathname = new URL(request.url).pathname
        const code = files.get(pathname) ?? pageFiles.get(pathname)
          return code === undefined ? new Response('', { status: 404 }) : new Response(code, { headers: { 'Content-Type': 'text/javascript' } })
        }),
      ],
    },
    beforeParse(w) {
      w.matchMedia = () => ({ matches: false })
      Object.defineProperty(w.navigator, 'languages', { get: () => languages })
      Object.defineProperty(w.navigator, 'language', { get: () => languages[0] })
      if (cookie) w.document.cookie = cookie
      w.__events = []
      w.__TYLIX_DEVTOOLS_HOOK__ = { register() {}, attach() {}, unregister() {}, navigation: (e) => w.__events.push(e) }
    },
  })
  await until(() => dom.window.document.querySelector('#title'))
  await new Promise((r) => setTimeout(r, 30))
  const $ = (s) => dom.window.document.querySelector(s)
  return { dom, logs, w: dom.window, $, text: (s) => $(s).textContent }
}

async function until(check, ms = 3000) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 5))
  }
}

const tick = () => new Promise((r) => setTimeout(r, 20))

test('t() picks the browser language, plural forms, values, and falls back', async () => {
  const { html, assets } = await build()
  const { w, text, $, logs } = await open(html, assets, { languages: ['de-DE', 'fr-CA', 'en'] })
  // de is not offered, fr-CA finds fr.
  assert.equal(text('#locale'), 'fr')
  assert.equal(w.document.documentElement.lang, 'fr')
  assert.equal(text('#title'), 'Articles')
  assert.equal(text('#count'), 'Aucun article')
  // Numbers are formatted for the locale (a narrow no-break space in fr).
  assert.match(text('#hello'), /^Bonjour Ann, vous avez 1\s234,5 points$/)
  // Missing in fr: the English message, then the key itself.
  assert.equal(text('#only'), 'Only in English')
  assert.equal(text('#unknown'), 'no.such.key')
  // Warnings are for dev only (i18n.warn).
  assert.deepEqual(logs, [])

  $('#more').click()
  await tick()
  assert.equal(text('#count'), '1 article')
  $('#more').click()
  await tick()
  assert.equal(text('#count'), '2 articles')
})

test('setLocale() switches every t() without a reload and keeps the choice in a cookie', async () => {
  const { html, assets } = await build()
  const { w, text, $ } = await open(html, assets, { languages: ['en-GB'] })
  assert.equal(text('#locale'), 'en')
  assert.equal(text('#title'), 'Posts')
  const seen = []
  w.addEventListener('tylix:locale', (e) => seen.push(e.detail.locale))
  $('#fr').click()
  await tick()
  assert.equal(text('#title'), 'Articles')
  assert.equal(text('#locale'), 'fr')
  assert.equal(w.document.documentElement.lang, 'fr')
  assert.deepEqual(seen, ['fr'])
  assert.match(w.document.cookie, /tylix_locale=fr/)
  // The cookie wins over the browser's languages on the next visit.
  const again = await open(html, assets, { languages: ['en-GB'], cookie: 'tylix_locale=pt-br' })
  assert.equal(again.text('#locale'), 'pt-BR')
  assert.equal(again.text('#title'), 'Postagens')
  assert.equal(again.text('#count'), 'No posts')
})

test('setLocale() refuses a locale the app does not have; without translations t() returns the key', async () => {
  const picky = `
page Picky

state
  error: ""

action
  pick(name) {
    try {
      setLocale(name)
    } catch (err) {
      this.error = err.message
    }
  }

template
  <h1 id="title">{{ t("title") }}</h1>
  <p id="error">{{ error }}</p>
  <button id="xx" onclick="{{ pick('xx') }}">xx</button>
`
  const { html, assets } = await build(picky)
  const { $, text } = await open(html, assets)
  $('#xx').click()
  await tick()
  assert.equal(text('#error'), 'setLocale: "xx" is not one of the app\'s locales (en, fr, pt-BR)')
  assert.equal(text('#title'), 'Posts')

  const bare = await build(Page, null)
  const plain = await open(bare.html, bare.assets, { languages: ['fr'] })
  assert.equal(plain.text('#title'), 'title')
  assert.equal(plain.text('#count'), 'count')
  assert.equal(plain.text('#locale'), 'en')
  assert.equal(plain.w.document.documentElement.lang, '')
})

test('a page member named t is not replaced by the helper', async () => {
  const own = `
page Own

action
  t(key) {
    return "own " + key
  }

template
  <h1 id="title">{{ t("title") }}</h1>
`
  const { html, assets } = await build(own)
  const { text } = await open(html, assets)
  assert.equal(text('#title'), 'own title')
})

test('dev warns once for each message that is missing', async () => {
  const { html, assets } = await build(Page, { ...I18N, warn: true })
  const { logs } = await open(html, assets, { languages: ['fr'] })
  assert.deepEqual(logs.sort(), [
    'warn [tylix] t("no.such.key"): no such message in app/lang/en.json',
    'warn [tylix] t("only"): no "fr" translation; using "en"',
  ])
})

test('the server renders in the cookie locale, else Accept-Language, and the browser keeps it', async () => {
  const { html, assets, readAsset } = await build()
  const load = async () => ({ status: 404, type: 'application/json', body: '{}' })
  const payloadOf = (out) => JSON.parse(out.html.match(/<script type="application\/json" id="tylix-ssr">(.*?)<\/script>/)[1])

  const fr = await renderPageOnServer({ html, url: '/', load, readAsset, language: 'de-DE,de;q=0.9,fr;q=0.8,en;q=0.5' })
  assert.equal(fr.rendered, true, String(fr.error))
  assert.match(fr.html, /<h1 id="title">Articles<\/h1>/)
  assert.equal(payloadOf(fr).locale, 'fr')

  // q-values decide, not the order they are written in.
  const en = await renderPageOnServer({ html, url: '/', load, readAsset, language: 'fr;q=0.2, en;q=0.9' })
  assert.match(en.html, /<h1 id="title">Posts<\/h1>/)

  const cookie = await renderPageOnServer({ html, url: '/', load, readAsset, language: 'fr', locale: 'pt-BR' })
  assert.match(cookie.html, /<h1 id="title">Postagens<\/h1>/)
  assert.equal(payloadOf(cookie).locale, 'pt-BR')

  // A cookie that is not a locale name is ignored.
  const junk = await renderPageOnServer({ html, url: '/', load, readAsset, language: 'fr', locale: '"><script>' })
  assert.match(junk.html, /<h1 id="title">Articles<\/h1>/)

  // The browser adopts the render in its locale, whatever its own
  // languages, so nothing changes under the visitor.
  const { text, logs } = await open(fr.html, assets, { languages: ['en-US'] })
  assert.equal(text('#title'), 'Articles')
  assert.equal(text('#locale'), 'fr')
  assert.deepEqual(logs, [])
})

test('<html lang>: the document lists the locales, the server sends the visitor\'s in the head it streams', async () => {
  const { html, readAsset } = await build()
  // Without a server render: the default, until the browser picks.
  assert.match(html, /<html lang="en" data-tylix-locales="en fr pt-BR">/)
  const load = async () => ({ status: 404, type: 'application/json', body: '{}' })
  const parts = []
  const out = await renderPageOnServer({ html, url: '/', load, readAsset, language: 'pt-PT,pt;q=0.9', onPart: (text) => parts.push(text) })
  assert.equal(out.rendered, true, String(out.error))
  // The head goes out before the render, already in the visitor's locale,
  // and the render agrees with it.
  assert.match(parts[0], /^<!DOCTYPE html>\s*<html lang="pt-BR" data-tylix-locales="en fr pt-BR">/)
  assert.match(out.html, /<h1 id="title">Postagens<\/h1>/)
  assert.match(out.html, /"locale":"pt-BR"/)

  const cookie = await renderPageOnServer({ html, url: '/', load, readAsset, language: 'pt', locale: 'fr' })
  assert.match(cookie.html, /<html lang="fr" /)
  // A cookie for a locale the app doesn't have: Accept-Language decides.
  const stale = await renderPageOnServer({ html, url: '/', load, readAsset, language: 'fr', locale: 'de' })
  assert.match(stale.html, /<html lang="fr" /)
  assert.match(stale.html, /<h1 id="title">Articles<\/h1>/)

  // The documents Rust and Go fall back to are the document as it was:
  // only the head that goes out changes.
  assert.ok(html.includes('<html lang="en" '))
})

test('<html lang> without Accept-Language is the default locale, in the head and the render alike', async () => {
  const { html, readAsset } = await build(Page, { ...I18N, default: 'fr' })
  assert.match(html, /<html lang="fr" data-tylix-locales="fr en pt-BR">/)
  const out = await renderPageOnServer({ html, url: '/', load: async () => ({ status: 404, type: 'application/json', body: '{}' }), readAsset })
  assert.match(out.html, /<html lang="fr" /)
  assert.match(out.html, /<h1 id="title">Articles<\/h1>/)
  assert.match(out.html, /"locale":"fr"/)
})

test('<html lang> in an app/index.html: its own lang is the default, replaced by the visitor\'s on the server', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-i18n-shell-'))
  const shellFile = path.join(dir, 'index.html')
  fs.writeFileSync(shellFile, "<!DOCTYPE html>\n<html class='h-full' lang='en-US'>\n<head><title>%tylix.title%</title>%tylix.head%</head>\n<body>%tylix.body%</body>\n</html>\n")
  try {
    const { html, readAsset } = await build(Page, I18N, { shellFile })
    assert.match(html, /<html data-tylix-locales="en fr pt-BR" class='h-full' lang='en-US'>/)
    const out = await renderPageOnServer({ html, url: '/', load: async () => ({ status: 404, type: 'application/json', body: '{}' }), readAsset, language: 'fr' })
    assert.equal(out.rendered, true, String(out.error))
    assert.match(out.html, /<html data-tylix-locales="en fr pt-BR" class='h-full' lang="fr">/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('without translations the document is unchanged', async () => {
  const { html } = await build(Page, null)
  assert.match(html, /<html>/)
  assert.doesNotMatch(html, /data-tylix-locales/)
})

test('i18n.prefix: the URL names the locale, in the browser and on the server', async () => {
  const i18n = { ...I18N, prefix: 'except-default' }
  const { html, assets, readAsset } = await build(Page, i18n)
  assert.match(html, /data-tylix-locale-prefix="except-default"/)
  // The browser's language and the cookie don't matter: the URL does.
  const fr = await open(html, assets, { languages: ['en'], cookie: 'tylix_locale=pt-BR', url: 'http://localhost/fr/about' })
  assert.equal(fr.text('#locale'), 'fr')
  assert.equal(fr.text('#title'), 'Articles')
  const plain = await open(html, assets, { languages: ['fr'], url: 'http://localhost/about' })
  assert.equal(plain.text('#locale'), 'en')
  // The server render picks the same one.
  const rendered = await renderPageOnServer({ html, url: '/pt-BR/about', readAsset, language: 'fr', locale: 'fr' })
  assert.equal(rendered.rendered, true)
  assert.match(rendered.html, /<html[^>]* lang="pt-BR"/)
  assert.match(rendered.html, /Postagens/)
})
