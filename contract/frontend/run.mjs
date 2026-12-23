// The hosted-frontend document contract (contract/frontend/README.md,
// rfcs/0003-hosted-frontends-on-every-backend.md step F0).
//
// One app per framework (the create-tylix starter: React, Vue, Svelte,
// Angular), scaffolded from this checkout and built with `tylix build`,
// once with `frontend.ssr: false` and once with `ssr: true`. Each build is
// served by Node (`tylix start`, the reference) and by every other
// backend's frontend fixture (auth and the starter's posts routes) pointed
// at the same app folder and database, and
// every case below is sent to each of them:
//
//   frontend.document   index.html for browser navigations: which requests
//                       get it, its headers, the scripts injected after
//                       <head> and their escaping, the loading screen
//   frontend.files      dist/client files (/assets/* immutable, the rest an
//                       hour), never index.html as a file
//   frontend.protected  frontend.protected, and pages whose meta says
//                       auth: true, redirect guests to the login page
//                       with ?next=
//   frontend.router     the Tylix router's pages (frontend.router: "tylix",
//                       every starter): a URL no page has is a 404 with or
//                       without SSR (router.strictNotFound), router.redirects
//                       answer before the document
//   frontend.links      the page's own scripts and styles are linked in its
//                       document, and nowhere else
//   frontend.session    __TYLIX_SESSION__ from the backend's own /api/me
//   frontend.errors     error statuses on navigations render the document
//                       with __TYLIX_ERROR__
//   frontend.ssr-fallback  SSR builds, on each backend that renders through
//                       a render worker (render.md), started with no Node:
//                       client-rendered documents at SSR-off statuses
//   frontend.worker-environment  the render workers of the other backends
//                       are started without the app's secrets
//
// Every case states what Node must do; every other backend's response must
// match Node's (status, headers, body) once request ids are replaced.
//
//   node contract/frontend/run.mjs                      Node, every framework, both builds
//   node contract/frontend/run.mjs --only rust,go       Node plus those backends (default: every
//                                                       backend with a "frontend" fixture)
//   node contract/frontend/run.mjs --frameworks react   some frameworks
//   node contract/frontend/run.mjs --ssr off            one build (off, on or both)
//   node contract/frontend/run.mjs --rebuild            build again even when nothing changed
//   node contract/frontend/run.mjs --fresh              scaffold the apps again
//
// Apps live in $TYLIX_CONTRACT_DIR (default ~/.cache/tylix-contract/
// frontend), linked to this checkout's packages. Scaffolding installs each
// framework from npm, so the first run takes a few minutes; builds are
// kept per mode and reused while the app and the build code are unchanged.

import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BACKENDS, wanted } from '../lib/backends.mjs'
import { workerEnvironmentProblems } from '../lib/workers.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const option = (name) => {
  const i = args.indexOf(name)
  return i === -1 ? undefined : args[i + 1]
}

const FRAMEWORKS = ['react', 'vue', 'svelte', 'angular']
const WORK = process.env.TYLIX_CONTRACT_DIR ?? path.join(os.homedir(), '.cache', 'tylix-contract', 'frontend')

const ENV = {
  AUTH_SECRET: 'frontend-conformance-secret-not-for-production-0123456789',
  DATABASE_DRIVER: 'sqlite',
  DATABASE_FILENAME: 'storage/contract.sqlite',
  STORE_DRIVER: 'database',
  MAIL_DRIVER: 'log',
  APP_URL: 'http://conformance.test',
  CSP_MODE: 'enforce',
  APP_DEBUG: 'false',
  TRUST_PROXY: 'false',
  AUTO_PORT: 'false',
  LOG_LEVEL: 'error',
  WORKERS: '1',
  METRICS: 'false',
  CHANNELS_PORT: '6123',
  TZ: 'UTC',
}

const { createTokenSigner, sha256Hex } = await import(pathToFileURL(path.join(root, 'packages', 'auth', 'src', 'index.js')).href)
const { prepareBackendConfig } = await import(pathToFileURL(path.join(root, 'packages', 'cli', 'src', 'server', 'backends', 'compiled.js')).href)
const signer = createTokenSigner({ secret: ENV.AUTH_SECRET })

// ---- HTTP --------------------------------------------------------------------

function send(base, { method = 'GET', path: urlPath, headers = {}, body }) {
  const url = new URL(base)
  const all = { ...headers }
  let payload
  if (body !== undefined) {
    payload = JSON.stringify(body)
    all['content-type'] = 'application/json'
    all['content-length'] = Buffer.byteLength(payload)
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ host: url.hostname, port: url.port, method, path: urlPath, headers: all, agent: false }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const raw = Buffer.concat(chunks)
        const text = raw.toString('utf8')
        let json
        try {
          json = text ? JSON.parse(text) : undefined
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, cookies: res.headers['set-cookie'] ?? [], raw, text, json })
      })
      res.on('error', reject)
    })
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

// What a browser sends for a page load, and for a fetch() from a page.
const NAVIGATE = { accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }
const FETCH = { accept: '*/*', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' }

// ---- The document --------------------------------------------------------------

const GLOBALS_OPEN = '<script type="application/json" id="tylix-globals">'
// The script after the block: the same bytes on every backend, so a
// Content-Security-Policy allows it by its hash.
const GLOBALS_SCRIPT =
  '(function(){var e=document.getElementById("tylix-globals");if(!e)return;var d=JSON.parse(e.textContent);for(var k in d)window["__TYLIX_"+k+"__"]=d[k]})()'

// The globals block right after <head>, in order: [{ name, value, raw }],
// name being the window global the script sets. null without one.
function injected(html) {
  const open = /<head[^>]*>/i.exec(html)
  if (!open) return null
  const at = open.index + open[0].length
  if (!html.startsWith(GLOBALS_OPEN, at)) return []
  const start = at + GLOBALS_OPEN.length
  const end = html.indexOf('</script>', start)
  const raw = html.slice(start, end)
  check(html.startsWith(`</script><script>${GLOBALS_SCRIPT}</script>`, end), 'the globals script follows the block')
  // Each value's own text, for the escaping check: split at the top level.
  const values = JSON.parse(raw)
  return Object.entries(values).map(([key, value]) => ({ name: `__TYLIX_${key}__`, value, raw: rawValue(raw, key) }))
}

// The JSON text of one top-level key's value in `raw`.
function rawValue(raw, key) {
  const from = raw.indexOf(`"${key}":`) + key.length + 3
  let depth = 0
  let inString = false
  for (let i = from; i < raw.length; i++) {
    const c = raw[i]
    if (inString) {
      if (c === '\\') i++
      else if (c === '"') inString = false
    } else if (c === '"') inString = true
    else if (c === '{' || c === '[') depth++
    else if (c === '}' || c === ']') {
      if (depth === 0) return raw.slice(from, i)
      depth--
    } else if (c === ',' && depth === 0) return raw.slice(from, i)
  }
  return raw.slice(from)
}

// Text that is never written as is inside an injected script.
const UNSAFE = /[<>&\u2028\u2029]/

class Failed extends Error {}
function check(condition, message) {
  if (!condition) throw new Failed(message)
}
function eq(actual, expected, what) {
  check(JSON.stringify(actual) === JSON.stringify(expected), `${what}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`)
}

const LOADING_SCREEN = '<div id="tylix-loading-screen"'

// A document response: index.html with the globals the case expects.
//   session   the expected __TYLIX_SESSION__ (undefined: not checked)
//   error     the expected __TYLIX_ERROR__ fields, or null for none
//   status    expected status (default 200; with SSR, the render's status)
function documentResponse(r, ctx, { session, error = null, status = 200, cacheControl = 'no-store' } = {}) {
  eq(r.status, status, 'status')
  eq(r.headers['content-type'], 'text/html; charset=utf-8', 'content-type')
  eq(r.headers['cache-control'], cacheControl, 'cache-control')
  check(r.text.startsWith('<!DOCTYPE html>'), 'the body is index.html')
  const globals = injected(r.text)
  check(globals, 'the document has a <head>')
  const names = globals.map((g) => g.name)
  // Order: channels port, session, error, server render.
  const expected = ['__TYLIX_CHANNELS_PORT__', '__TYLIX_SESSION__']
  if (error) expected.push('__TYLIX_ERROR__')
  if (ctx.ssrRendered) expected.push('__TYLIX_SSR__', '__TYLIX_DATA__')
  eq(names, expected, 'globals after <head>')
  for (const g of globals) check(!UNSAFE.test(g.raw), `${g.name} is written with <, >, &, U+2028 and U+2029 escaped`)
  const value = (name) => globals.find((g) => g.name === name)?.value
  eq(value('__TYLIX_CHANNELS_PORT__'), Number(ENV.CHANNELS_PORT), '__TYLIX_CHANNELS_PORT__ (CHANNELS_PORT)')
  if (session !== undefined) eq(value('__TYLIX_SESSION__'), session, '__TYLIX_SESSION__')
  if (error) {
    const got = value('__TYLIX_ERROR__')
    for (const [k, v] of Object.entries(error)) eq(got?.[k], v, `__TYLIX_ERROR__.${k}`)
    for (const k of ['status', 'code', 'title', 'message', 'requestId', 'path']) check(got && k in got, `__TYLIX_ERROR__ has ${k}`)
  }
  // The loading screen covers a page the browser renders from scratch.
  eq(r.text.includes(LOADING_SCREEN), !ctx.ssrRendered, 'loading screen present')
  check(!r.text.includes('<!--ssr-outlet-->'), 'the outlet is replaced')
  if (ctx.framework === 'angular' && !ctx.ssrRendered) check(r.text.includes('<app-root></app-root>'), 'Angular gets <app-root> back')
  for (const name of ['x-content-type-options', 'x-frame-options', 'referrer-policy']) check(r.headers[name], `${name} is set`)
}

// The document links the files of page `id` right before the render's head,
// and no other page's; with `id` null it links no page's files.
function linksOf(r, ctx, id) {
  const { pages } = JSON.parse(fs.readFileSync(path.join(ctx.appDir, '.tylix', 'frontend', 'manifest.json'), 'utf8'))
  const own = id === null ? '' : pages.find((page) => page.id === id)?.links
  check(own !== undefined, `the manifest has page "${id}" with links`)
  if (id !== null) check(own.includes('rel="modulepreload"'), `page "${id}" links its scripts`)
  const head = r.text.slice(0, r.text.indexOf('</head>'))
  if (own) {
    eq(head.split(own).length, 2, 'times the links are in <head>')
    for (const [, href] of own.matchAll(/ href="([^"]+)"/g)) check(fs.existsSync(path.join(ctx.appDir, 'dist', 'client', href)), `${href} is a built file`)
  }
  for (const tag of new Set(pages.flatMap((page) => (page.links ?? '').match(/<link [^>]*>/g) ?? []))) {
    if (!own.includes(tag)) check(!head.includes(tag), `no link of another page: ${tag}`)
  }
}

// The session object a page sees for the signed-in user.
const signedIn = (ctx) => ({ user: ctx.user })

// ---- Cases -------------------------------------------------------------------

// A case: { id, req, expect(r), as }: `as` is 'user' (the signed-in
// user's access-token cookie), another string (that cookie value) or
// absent (a guest). `ctx.ssrRendered` says whether the document is
// server rendered.
function cases(ctx) {
  const guest = { user: null }
  const list = [
    // -- which requests get the document --
    { id: 'frontend.document.root', req: { path: '/', headers: NAVIGATE }, expect: (r) => documentResponse(r, ctx, { session: guest }) },
    {
      id: 'frontend.document.index-html',
      req: { path: '/index.html', headers: NAVIGATE },
      // No page has the path: 404 (router.strictNotFound).
      expect: (r) => documentResponse(r, ctx, { session: guest, status: 404 }),
    },
    { id: 'frontend.document.deep-link', req: { path: '/posts?page=2', headers: NAVIGATE }, expect: (r) => documentResponse(r, ctx, { session: guest }) },
    {
      id: 'frontend.document.unknown-path',
      req: { path: '/no/such/page', headers: NAVIGATE },
      // No page has the path: the app shows its own 404 page, at status 404
      // with or without SSR (router.strictNotFound).
      expect: (r) => documentResponse(r, ctx, { session: guest, status: 404 }),
    },
    { id: 'frontend.document.accept-only', req: { path: '/posts', headers: { accept: 'text/html' } }, expect: (r) => documentResponse(r, ctx, { session: guest }) },
    {
      // A service worker passing a navigation on: Sec-Fetch-Dest is
      // "empty", the mode stays "navigate" (fixed in 2.4.3).
      id: 'frontend.document.service-worker',
      req: { path: '/posts', headers: { accept: '*/*', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'empty' } },
      expect: (r) => documentResponse(r, ctx, { session: guest }),
    },
    {
      id: 'frontend.document.fetch-is-not-a-navigation',
      req: { path: '/posts', headers: FETCH },
      expect: (r) => {
        eq(r.status, 404, 'status')
        check(!r.text.includes('<!DOCTYPE html>'), 'not the document')
      },
    },
    {
      id: 'frontend.document.dest-not-document',
      req: { path: '/posts', headers: { accept: 'text/html', 'sec-fetch-dest': 'image' } },
      expect: (r) => check(!r.text.includes('<!DOCTYPE html>'), 'not the document'),
    },
    {
      id: 'frontend.document.post',
      req: { method: 'POST', path: '/posts', headers: NAVIGATE, body: {} },
      expect: (r) => check(!r.text.includes('<!DOCTYPE html>'), 'not the document'),
    },
    {
      id: 'frontend.document.api-json',
      req: { path: '/api/no-such-route', headers: { accept: 'application/json' } },
      expect: (r) => {
        eq(r.status, 404, 'status')
        check(String(r.headers['content-type']).startsWith('application/json'), 'JSON')
      },
    },
    {
      id: 'frontend.document.api-navigation',
      req: { path: '/api/no-such-route', headers: NAVIGATE },
      expect: (r) => eq(r.status, 404, 'status'),
    },

    // -- dist/client files --
    {
      id: 'frontend.files.asset-js',
      req: { path: `/assets/${ctx.assets.js}`, headers: { accept: '*/*', 'sec-fetch-dest': 'script' } },
      expect: (r) => {
        eq(r.status, 200, 'status')
        eq(r.headers['cache-control'], 'public, max-age=31536000, immutable', 'cache-control')
        check(/javascript/.test(r.headers['content-type']), 'JavaScript content type')
        check(r.raw.equals(fs.readFileSync(path.join(ctx.appDir, 'dist', 'client', 'assets', ctx.assets.js))), 'the built file')
      },
    },
    ...(ctx.assets.css
      ? [
          {
            id: 'frontend.files.asset-css',
            req: { path: `/assets/${ctx.assets.css}`, headers: { accept: 'text/css,*/*;q=0.1', 'sec-fetch-dest': 'style' } },
            expect: (r) => {
              eq(r.status, 200, 'status')
              eq(r.headers['cache-control'], 'public, max-age=31536000, immutable', 'cache-control')
              check(String(r.headers['content-type']).startsWith('text/css'), 'CSS content type')
            },
          },
        ]
      : []),
    {
      id: 'frontend.files.other',
      req: { path: '/contract-file.txt', headers: { accept: '*/*' } },
      expect: (r) => {
        eq(r.status, 200, 'status')
        eq(r.headers['cache-control'], 'public, max-age=3600', 'cache-control')
        eq(r.text, 'served from dist/client\n', 'body')
      },
    },
    {
      id: 'frontend.files.missing-asset',
      req: { path: '/assets/no-such-file.js', headers: { accept: '*/*', 'sec-fetch-dest': 'script' } },
      expect: (r) => eq(r.status, 404, 'status'),
    },
    {
      id: 'frontend.files.public-first',
      // public/ is served before dist/client.
      req: { path: '/favicon.svg', headers: { accept: 'image/*' } },
      expect: (r) => {
        eq(r.status, 200, 'status')
        check(r.raw.equals(fs.readFileSync(path.join(ctx.appDir, 'public', 'favicon.svg'))), 'public/favicon.svg')
      },
    },

    // -- frontend.protected --
    {
      id: 'frontend.protected.guest',
      req: { path: '/dashboard', headers: NAVIGATE },
      expect: (r) => {
        eq(r.status, 302, 'status')
        eq(r.headers.location, '/login?next=%2Fdashboard', 'location')
        eq(r.headers['cache-control'], 'no-store', 'cache-control')
        eq(r.text, '', 'no body')
      },
    },
    {
      id: 'frontend.protected.guest-deep-query',
      req: { path: '/dashboard/?tab=a&b=c%20d', headers: NAVIGATE },
      expect: (r) => {
        eq(r.status, 302, 'status')
        eq(r.headers.location, `/login?next=${encodeURIComponent('/dashboard/?tab=a&b=c%20d')}`, 'location')
      },
    },
    {
      id: 'frontend.protected.guest-trailing-slash',
      req: { path: '/dashboard/', headers: NAVIGATE },
      expect: (r) => eq(r.status, 302, 'status'),
    },
    {
      id: 'frontend.protected.lookalike',
      // The dashboard page protects /dashboard, not /dashboards (no page:
      // 404).
      req: { path: '/dashboards', headers: NAVIGATE },
      expect: (r) => documentResponse(r, ctx, { session: guest, status: 404 }),
    },
    {
      id: 'frontend.protected.below-a-page',
      // A page's path is protected, not the paths below it (no page there).
      req: { path: '/dashboard/settings', headers: NAVIGATE },
      expect: (r) => documentResponse(r, ctx, { session: guest, status: 404 }),
    },
    {
      id: 'frontend.protected.bad-token',
      req: { path: '/dashboard', headers: NAVIGATE },
      as: 'not.a.token',
      expect: (r) => eq(r.status, 302, 'status'),
    },
    {
      id: 'frontend.protected.user',
      req: { path: '/dashboard', headers: NAVIGATE },
      as: 'user',
      expect: (r) => documentResponse(r, ctx, { session: signedIn(ctx) }),
    },
    {
      id: 'frontend.protected.fetch-not-redirected',
      req: { path: '/dashboard', headers: FETCH },
      expect: (r) => check(r.status !== 302, 'not redirected'),
    },

    // -- frontend.links --
    { id: 'frontend.links.page', req: { path: '/register', headers: NAVIGATE }, expect: (r) => linksOf(r, ctx, 'register') },
    { id: 'frontend.links.page-with-param', req: { path: '/posts/123', headers: NAVIGATE }, expect: (r) => linksOf(r, ctx, 'posts.$id') },
    { id: 'frontend.links.unknown-path', req: { path: '/no/such/page', headers: NAVIGATE }, expect: (r) => linksOf(r, ctx, null) },
    { id: 'frontend.links.error-document', req: { path: '/posts/%E0%A4%A', headers: NAVIGATE }, expect: (r) => linksOf(r, ctx, null) },

    // -- frontend.router --
    {
      id: 'frontend.router.page-with-param',
      req: { path: '/posts/123', headers: NAVIGATE },
      // A page matches: the render decides the status (the post page's own
      // 404 for a post that doesn't exist), 200 without SSR.
      expect: (r) => documentResponse(r, ctx, { session: guest, status: ctx.ssrRendered ? r.status : 200 }),
    },
    {
      id: 'frontend.router.redirect',
      req: { path: '/old-posts/7?ref=mail', headers: NAVIGATE },
      expect: (r) => {
        eq(r.status, 301, 'status')
        eq(r.headers.location, '/posts/7?ref=mail', 'location')
        eq(r.headers['cache-control'], 'no-store', 'cache-control')
        eq(r.text, '', 'no body')
      },
    },
    {
      id: 'frontend.router.redirect-to-route-id',
      req: { path: '/start', headers: NAVIGATE },
      expect: (r) => {
        eq(r.status, 302, 'status (the default)')
        eq(r.headers.location, '/', 'location: the page "index"')
      },
    },
    {
      id: 'frontend.router.redirect-any-request',
      // Not only navigations: a fetch is redirected too.
      req: { path: '/old-posts/7', headers: FETCH },
      expect: (r) => {
        eq(r.status, 301, 'status')
        eq(r.headers.location, '/posts/7', 'location')
      },
    },
    {
      id: 'frontend.router.redirect-before-protected',
      // Redirects come before the protected check.
      req: { path: '/old-dashboard', headers: NAVIGATE },
      expect: (r) => {
        eq(r.status, 302, 'status')
        eq(r.headers.location, '/dashboard', 'location')
      },
    },

    // -- the page cache (contract/pages, "Page cache"): with SSR, a guest's
    // page is rendered once; without, there is no render to keep --
    ...['miss', 'hit'].map((id) => ({
      id: `frontend.page-cache.${id}`,
      req: { path: '/register?kept=1', headers: NAVIGATE },
      expect: (r) => {
        documentResponse(r, ctx, { session: guest, cacheControl: ctx.ssrRendered ? 'private, no-cache' : 'no-store' })
        eq(r.headers['cache-status'], ctx.ssrRendered ? (id === 'hit' ? 'Tylix; hit' : 'Tylix; fwd=miss') : undefined, 'cache-status')
      },
    })),
    {
      // Signed in: rendered for the user, as without a rule.
      id: 'frontend.page-cache.user',
      req: { path: '/register?kept=1', headers: NAVIGATE },
      as: 'user',
      expect: (r) => {
        eq(r.headers['cache-control'], 'no-store', 'cache-control')
        eq(r.headers['cache-status'], undefined, 'cache-status')
      },
    },

    // -- the session --
    {
      id: 'frontend.session.user',
      req: { path: '/', headers: NAVIGATE },
      as: 'user',
      expect: (r) => {
        documentResponse(r, ctx, { session: signedIn(ctx) })
        // The user's name has </script>, & and U+2028 in it.
        check(r.text.includes('\\u003c/script\\u003e'), 'the name is escaped')
      },
    },
    { id: 'frontend.session.bad-token', req: { path: '/', headers: NAVIGATE }, as: 'not.a.token', expect: (r) => documentResponse(r, ctx, { session: guest }) },

    // -- error documents --
    {
      id: 'frontend.errors.bad-escape',
      req: { path: '/posts/%E0%A4%A', headers: NAVIGATE },
      expect: (r) => documentResponse(r, ctx, { session: guest, status: 400, error: { status: 400, path: '/posts/%E0%A4%A' } }),
    },
    {
      id: 'frontend.errors.bad-escape-user',
      req: { path: '/%ZZ', headers: NAVIGATE },
      as: 'user',
      expect: (r) => documentResponse(r, ctx, { session: signedIn(ctx), status: 400, error: { status: 400, path: '/%ZZ' } }),
    },
    {
      // Not a navigation: nobody decodes the path, so it is the JSON 404.
      id: 'frontend.errors.bad-escape-fetch',
      req: { path: '/posts/%E0%A4%A', headers: FETCH },
      expect: (r) => {
        eq(r.status, 404, 'status')
        check(!r.text.includes('<!DOCTYPE html>'), 'not the document')
      },
    },
  ]
  return list
}


// Server rendering that can't happen (render.md: no Node, a crashed or
// timed-out worker) gives the client-rendered document, at the status
// SSR off would give, and never an error page.
function fallbackCases(ctx) {
  const csr = { ...ctx, ssrRendered: false }
  const guest = { user: null }
  return [
    { id: 'frontend.ssr-fallback.root', req: { path: '/', headers: NAVIGATE }, expect: (r) => documentResponse(r, csr, { session: guest }) },
    // No page has the path: 404, rendered or not (router.strictNotFound).
    { id: 'frontend.ssr-fallback.unknown-path', req: { path: '/no/such/page', headers: NAVIGATE }, expect: (r) => documentResponse(r, csr, { session: guest, status: 404 }) },
    { id: 'frontend.ssr-fallback.user', req: { path: '/dashboard', headers: NAVIGATE }, as: 'user', expect: (r) => documentResponse(r, csr, { session: signedIn(ctx) }) },
    {
      id: 'frontend.ssr-fallback.error',
      req: { path: '/posts/%E0%A4%A', headers: NAVIGATE },
      expect: (r) => documentResponse(r, csr, { session: guest, status: 400, error: { status: 400, path: '/posts/%E0%A4%A' } }),
    },
  ]
}

// ---- Comparing with Node -----------------------------------------------------

const COMPARED_HEADERS = [
  'content-type',
  'cache-control',
  'cache-status',
  'location',
  'vary',
  'x-content-type-options',
  'x-frame-options',
  'referrer-policy',
  'permissions-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
  'content-security-policy',
  'content-security-policy-report-only',
]

// Request ids differ per response; everything else must not.
function normalize(r) {
  const requestId = r.headers['x-request-id']
  let body = r.text
  if (requestId) body = body.split(requestId).join('<request-id>')
  body = body.replace(/"requestId":"[^"]*"/g, '"requestId":"<request-id>"')
  const headers = {}
  for (const name of COMPARED_HEADERS) {
    let value = r.headers[name]
    if (value !== undefined && requestId) value = String(value).split(requestId).join('<request-id>')
    headers[name] = value
  }
  return { status: r.status, headers, body }
}

function differences(reference, other) {
  const out = []
  if (reference.status !== other.status) out.push(`status ${other.status}, Node ${reference.status}`)
  for (const name of COMPARED_HEADERS) {
    if (JSON.stringify(reference.headers[name]) !== JSON.stringify(other.headers[name])) {
      out.push(`${name}: ${JSON.stringify(other.headers[name])}, Node ${JSON.stringify(reference.headers[name])}`)
    }
  }
  if (reference.body !== other.body) {
    let at = 0
    while (at < reference.body.length && reference.body[at] === other.body[at]) at++
    const around = (s) => JSON.stringify(s.slice(Math.max(0, at - 60), at + 60))
    out.push(`body differs at ${at} (${other.body.length} vs Node ${reference.body.length} chars):\n        got  ${around(other.body)}\n        Node ${around(reference.body)}`)
  }
  return out
}

// ---- Apps --------------------------------------------------------------------

function run(cmd, cmdArgs, opts = {}) {
  const result = spawnSync(cmd, cmdArgs, { stdio: 'pipe', encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts })
  if (result.status !== 0) throw new Error(`${cmd} ${cmdArgs.join(' ')} failed (${result.status ?? result.signal}):\n${result.stdout}\n${result.stderr}`)
  return result.stdout
}

const appEnv = (extra = {}) => ({ ...process.env, ...ENV, ...extra })
const cliOf = (appDir) => path.join(appDir, 'node_modules', '@tylix', 'cli', 'src', 'index.js')

// The @tylix packages are links to this checkout, so TypeScript would
// resolve "vue" or "@angular/core" from the checkout's node_modules.
// preserveSymlinks makes it use the app's, as an installed app does.
function linkSafeTypes(appDir) {
  const file = path.join(appDir, 'app', 'views', 'tsconfig.json')
  if (!fs.existsSync(file)) return
  const text = fs.readFileSync(file, 'utf8')
  if (text.includes('preserveSymlinks')) return
  fs.writeFileSync(file, text.replace(/"compilerOptions"\s*:\s*\{/, (open) => `${open}\n    "preserveSymlinks": true,`))
}

function scaffold(framework, appDir) {
  fs.rmSync(appDir, { recursive: true, force: true })
  fs.mkdirSync(path.dirname(appDir), { recursive: true })
  console.log(`  scaffolding ${framework} (create-tylix, npm install)...`)
  run(
    process.execPath,
    [
      path.join(root, 'packages', 'create-tylix', 'src', 'index.js'),
      path.basename(appDir),
      '--yes',
      '--frontend',
      framework,
      '--language',
      'ts',
      '--database',
      'sqlite',
      '--auth',
      'yes',
      '--styling',
      'tailwind',
      '--no-git',
    ],
    { cwd: path.dirname(appDir), env: { ...process.env, TYLIX_LOCAL: '1' } },
  )
}

// What the build depends on: the app's frontend and the CLI's build code.
function buildKey(appDir, ssr) {
  const hash = createHash('sha256').update(`ssr=${ssr}\nNODE_ENV=production\n`)
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return
    if (fs.statSync(dir).isFile()) {
      hash.update(`${path.relative(root, dir)}\n`).update(fs.readFileSync(dir))
      return
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(file)
      else hash.update(`${path.relative(root, file)}\n`).update(fs.readFileSync(file))
    }
  }
  walk(path.join(appDir, 'app', 'views'))
  walk(path.join(root, 'packages', 'cli', 'src', 'frontend'))
  walk(path.join(root, 'packages', 'cli', 'src', 'commands', 'build.js'))
  hash.update(fs.readFileSync(path.join(appDir, 'tylix.config.ts')))
  return hash.digest('hex')
}

function setSsr(appDir, ssr) {
  const file = path.join(appDir, 'tylix.config.ts')
  const text = fs.readFileSync(file, 'utf8')
  const next = text.replace(/ssr:\s*(true|false)/, `ssr: ${ssr}`)
  if (!/ssr:\s*(true|false)/.test(text)) throw new Error(`no "ssr:" in ${file}`)
  fs.writeFileSync(file, next)
}

// The folders a build writes, kept per mode in <app>/.contract/<mode>.
const BUILT = ['dist', path.join('.tylix', 'frontend')]

function useBuild(appDir, ssr) {
  const mode = ssr ? 'ssr' : 'csr'
  const stash = path.join(appDir, '.contract', mode)
  setSsr(appDir, ssr)
  const key = buildKey(appDir, ssr)
  const keyFile = path.join(stash, 'key')
  if (!flag('--rebuild') && fs.existsSync(keyFile) && fs.readFileSync(keyFile, 'utf8') === key) {
    for (const rel of BUILT) {
      fs.rmSync(path.join(appDir, rel), { recursive: true, force: true })
      if (fs.existsSync(path.join(stash, rel))) fs.cpSync(path.join(stash, rel), path.join(appDir, rel), { recursive: true })
    }
    return 'reused'
  }
  // As a deploy builds: production, or React's server bundle would use the
  // development JSX runtime that a production server doesn't have.
  run(process.execPath, [cliOf(appDir), 'build'], { cwd: appDir, env: appEnv({ NODE_ENV: 'production' }) })
  // A file that isn't fingerprinted, to check its cache header.
  fs.writeFileSync(path.join(appDir, 'dist', 'client', 'contract-file.txt'), 'served from dist/client\n')
  fs.rmSync(stash, { recursive: true, force: true })
  for (const rel of BUILT) {
    if (fs.existsSync(path.join(appDir, rel))) fs.cpSync(path.join(appDir, rel), path.join(stash, rel), { recursive: true })
  }
  fs.writeFileSync(keyFile, key)
  return 'built'
}

// The redirects the frontend.router cases ask for, in the starter's
// router block (frontend.router: "tylix", router.strictNotFound).
const REDIRECTS = `redirects: [
      { from: "/old-posts/:id", to: "/posts/:id", status: 301 },
      { from: "/start", to: "index" },
      { from: "/old-dashboard", to: "dashboard" },
    ],`

function addRedirects(appDir) {
  const file = path.join(appDir, 'tylix.config.ts')
  const text = fs.readFileSync(file, 'utf8')
  if (text.includes('/old-posts/:id')) return
  const next = text.replace(/strictNotFound: true,/, (m) => `${m}\n    ${REDIRECTS}`)
  if (next === text) throw new Error(`no "strictNotFound: true," in ${file}`)
  fs.writeFileSync(file, next)
}

// The rule the frontend.page-cache cases ask for.
function addPageCache(appDir) {
  const file = path.join(appDir, 'tylix.config.ts')
  const text = fs.readFileSync(file, 'utf8')
  if (text.includes('cache: { server:')) return
  const next = text.replace(/strictNotFound: true,/, (m) => `${m}\n    rules: [{ path: "/register", cache: { server: "1m" } }],`)
  if (next === text) throw new Error(`no "strictNotFound: true," in ${file}`)
  fs.writeFileSync(file, next)
}

function prepareApp(framework) {
  const appDir = path.join(WORK, `contract-${framework}`)
  // An app scaffolded before the starters moved to the Tylix router (RT6)
  // is made again.
  const stale = (dir) => !fs.readFileSync(path.join(dir, 'tylix.config.ts'), 'utf8').includes('router: "tylix"')
  if (flag('--fresh') || !fs.existsSync(path.join(appDir, 'node_modules')) || stale(appDir)) scaffold(framework, appDir)
  addRedirects(appDir)
  addPageCache(appDir)
  linkSafeTypes(appDir)
  fs.writeFileSync(path.join(appDir, '.env'), Object.entries(ENV).map(([k, v]) => `${k}=${v}`).join('\n') + '\n')
  fs.mkdirSync(path.join(appDir, 'storage'), { recursive: true })
  return appDir
}

async function freshDatabase(appDir) {
  fs.rmSync(path.join(appDir, ENV.DATABASE_FILENAME), { force: true })
  run(process.execPath, [cliOf(appDir), 'migrate'], { cwd: appDir, env: appEnv({ NODE_ENV: 'development' }) })
}

function assetsOf(appDir) {
  const files = fs.readdirSync(path.join(appDir, 'dist', 'client', 'assets')).sort()
  return { js: files.find((f) => f.endsWith('.js')), css: files.find((f) => f.endsWith('.css')) }
}

// ---- Servers -----------------------------------------------------------------

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
    server.on('error', reject)
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function startServer(label, cmd, cmdArgs, { cwd, env = {} }) {
  const port = await freePort()
  const child = spawn(cmd, cmdArgs, { cwd, env: appEnv({ NODE_ENV: 'production', PORT: String(port), ...env }), stdio: ['ignore', 'pipe', 'pipe'] })
  child.output = ''
  child.stdout.on('data', (d) => (child.output += d))
  child.stderr.on('data', (d) => (child.output += d))
  const target = { label, base: `http://127.0.0.1:${port}`, child }
  const started = Date.now()
  while (Date.now() - started < 60000) {
    if (child.exitCode !== null) throw new Error(`${label} exited with ${child.exitCode}:\n${child.output}`)
    try {
      if ((await send(target.base, { path: '/health' })).status === 200) return target
    } catch {}
    await sleep(200)
  }
  child.kill('SIGKILL')
  throw new Error(`${label} did not answer /health within 60 s:\n${child.output}`)
}

async function stopServer(target) {
  if (target.child.exitCode !== null) return
  target.child.kill('SIGTERM')
  for (let i = 0; i < 50 && target.child.exitCode === null; i++) await sleep(100)
  if (target.child.exitCode === null) target.child.kill('SIGKILL')
}

// ---- A signed-in user --------------------------------------------------------

const USER = { name: 'Ann </script><b>& \u2028', email: 'ann@conformance.test', password: 'correct-horse-battery-staple-9' }

async function signIn(base) {
  const reg = await send(base, { method: 'POST', path: '/api/register', body: USER })
  check(reg.status === 201 || reg.status === 200, `register: ${reg.status} ${reg.text}`)
  const user = reg.json?.user ?? reg.json
  const eh = (await sha256Hex(`email-verify:${user.email}`)).slice(0, 32)
  const token = await signer.sign({ uid: user.id, eh }, { type: 'email-verify', expiresIn: '24h' })
  const verify = await send(base, { path: `/api/auth/verify-email?token=${token}` })
  check(verify.status === 200, `verify: ${verify.status} ${verify.text}`)
  const login = await send(base, { method: 'POST', path: '/api/login', body: { email: USER.email, password: USER.password } })
  check(login.status === 200, `login: ${login.status} ${login.text}`)
  const access = login.cookies.map((c) => /^tylix_access_token=([^;]+)/.exec(c)?.[1]).find(Boolean)
  check(access, 'login sets tylix_access_token')
  const me = await send(base, { path: '/api/me', headers: { cookie: `tylix_access_token=${access}`, accept: 'application/json' } })
  check(me.status === 200, `/api/me: ${me.status}`)
  return { access, user: me.json }
}

// ---- Main --------------------------------------------------------------------

async function runCases(target, ctx, list = cases(ctx)) {
  const transcript = new Map()
  let passed = 0
  let failed = 0
  for (const c of list) {
    const cookie = c.as === 'user' ? `tylix_access_token=${ctx.access}` : c.as ? `tylix_access_token=${c.as}` : null
    const headers = { ...(c.req.headers ?? {}), ...(cookie ? { cookie } : {}) }
    try {
      const r = await send(target.base, { ...c.req, headers })
      transcript.set(c.id, normalize(r))
      c.expect(r)
      passed++
    } catch (err) {
      failed++
      console.log(`    ✘ ${c.id} (${target.label}): ${err instanceof Failed ? err.message : err.stack}`)
    }
  }
  return { transcript, passed, failed }
}

function compare(reference, result, label) {
  let differ = 0
  for (const [id, expected] of reference) {
    const got = result.get(id)
    if (!got) continue
    const diffs = differences(expected, got)
    if (diffs.length) {
      differ++
      console.log(`    ✘ ${id} (${label} vs node):\n      ${diffs.join('\n      ')}`)
    }
  }
  return differ
}

const only = option('--only')
const others = Object.values(BACKENDS).filter((b) => (only ? wanted(only, b.name) : b.modules.includes('frontend')))
for (const b of others) {
  if (!b.modules.includes('frontend')) {
    console.error(`The ${b.label} backend has no fixture for contract/frontend yet.`)
    process.exit(2)
  }
}
const frameworks = option('--frameworks')?.split(',') ?? FRAMEWORKS
for (const f of frameworks) {
  if (!FRAMEWORKS.includes(f)) {
    console.error(`Unknown framework "${f}": use ${FRAMEWORKS.join(', ')}.`)
    process.exit(2)
  }
}
const ssrModes = { off: [false], on: [true], both: [false, true] }[option('--ssr') ?? 'both']
if (!ssrModes) {
  console.error('--ssr takes off, on or both.')
  process.exit(2)
}

console.log(`Frontend document contract (contract/frontend): ${frameworks.join(', ')}; node${others.map((b) => `, ${b.name}`).join('')}; apps in ${WORK}`)
const fixtures = Object.fromEntries(others.map((b) => [b.name, b.fixture('frontend')]))
let ok = true
const summary = []

for (const framework of frameworks) {
  let appDir
  try {
    appDir = prepareApp(framework)
  } catch (err) {
    console.log(`✘ ${framework}: ${err.message}`)
    ok = false
    continue
  }
  for (const ssr of ssrModes) {
    const label = `${framework} (${ssr ? 'SSR' : 'client rendered'})`
    const targets = []
    try {
      const how = useBuild(appDir, ssr)
      await freshDatabase(appDir)
      await prepareBackendConfig(appDir)
      targets.push(await startServer('node', process.execPath, [cliOf(appDir), 'start'], { cwd: appDir }))
      // SSR on other backends is the render worker (F3, render.md).
      for (const b of others) {
        if (ssr && !b.modules.includes('frontend-ssr')) continue
        targets.push(await startServer(b.name, fixtures[b.name], ['--app', appDir], { cwd: appDir }))
      }
      const { access, user } = await signIn(targets[0].base)
      // ssrRendered: every document of an SSR build is server rendered,
      // error documents and unknown pages included (the app's own error
      // and 404 pages render on the server too).
      const ctx = { framework, ssr, ssrRendered: ssr, appDir, access, user, assets: assetsOf(appDir) }
      console.log(`  ${label}: ${how}, ${cases(ctx).length} cases`)

      const results = []
      for (const t of targets) {
        const r = await runCases(t, ctx)
        results.push(r)
        const good = r.failed === 0
        if (!good) ok = false
        console.log(`  ${good ? '✔' : '✘'} ${label} on ${t.label}: ${r.passed}/${r.passed + r.failed}`)
        summary.push([label, t.label, good])
      }
      // frontend.worker-environment: no secrets in the render workers.
      for (const t of ssr ? targets.slice(1) : []) {
        const problems = workerEnvironmentProblems(t.child.pid, [ENV.AUTH_SECRET])
        console.log(`  ${problems.length === 0 ? '✔' : '✘'} ${label}: ${t.label}'s render workers have no secrets${problems.map((p) => `\n      ${p}`).join('')}`)
        if (problems.length) ok = false
      }
      for (let i = 1; i < targets.length; i++) {
        const differ = compare(results[0].transcript, results[i].transcript, targets[i].label)
        console.log(`  ${differ === 0 ? '✔' : '✘'} ${label}: ${targets[i].label} matches node on ${results[0].transcript.size - differ}/${results[0].transcript.size}`)
        if (differ) ok = false
      }
      // SSR builds: each backend again with no Node to run its render
      // worker.
      if (ssr) {
        for (const b of others) {
          if (!b.modules.includes('frontend-ssr')) continue
          const label2 = `${b.name} without a render worker`
          const down = await startServer(label2, fixtures[b.name], ['--app', appDir], { cwd: appDir, env: { TYLIX_NODE: path.join(WORK, 'no-such-node') } })
          targets.push(down)
          const r = await runCases(down, ctx, fallbackCases(ctx))
          if (r.failed) ok = false
          console.log(`  ${r.failed === 0 ? '✔' : '✘'} ${label} on ${label2}: ${r.passed}/${r.passed + r.failed} client-rendered`)
          summary.push([label, label2, r.failed === 0])
        }
      }
    } catch (err) {
      ok = false
      console.log(`  ✘ ${label}: ${err.stack ?? err}`)
    } finally {
      for (const t of targets) await stopServer(t)
      if (!ok) for (const t of targets) if (t.child.output.trim()) console.log(`  --- ${t.label} output (${label}) ---\n${t.child.output.slice(-3000)}`)
    }
  }
}

console.log(ok ? '\nALL FRONTEND CONTRACT CASES PASSED' : '\nSOME FRONTEND CONTRACT CASES FAILED')
process.exit(ok ? 0 : 1)
