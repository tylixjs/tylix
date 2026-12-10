// Server rendering of a .tyx page (ssr in tylix.config).
//
// Takes the page's finished document (what renderPageDocument or a page
// bundle gives, props filled in) and returns the same document with the
// page's HTML inside <div id="app"> and what the browser needs to adopt it
// (runtime/hydrate.js). The page runs in a context of its own, built for
// this one render: the runtime, the app file and the page script, exactly
// as the browser runs them, against the small DOM in dom.js and the
// environment in environment.js. Nothing is shared between two renders, so
// one visitor's data never reaches another's page.
//
// The caller provides:
//   load(path)       a GET of the app's own /api/... as the visitor, giving
//                    { status, type, body } (body as text)
//   readAsset(src)   the code of a shared asset (/_tylix/assets/runtime.….js)
//
// Resolves { rendered: true, html, status } or { rendered: false, error,
// quiet }: send the original document then (log the error unless quiet).
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { loadingScreenHtml } from '../loadingScreen.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const stripExports = (source) => source.replace(/^export\s+/gm, '')
// In a function scope, so none of its names can clash with the app's own
// top-level declarations; only the two entry points become globals.
const BOOT = new vm.Script(
  `(function () {
${stripExports(fs.readFileSync(path.join(here, 'dom.js'), 'utf8'))}
${stripExports(fs.readFileSync(path.join(here, 'environment.js'), 'utf8'))}
globalThis.__tylixServerEnvironment = __tylixServerEnvironment;
globalThis.__tylixServerRender = __tylixServerRender;
})();`,
  { filename: 'tylix-server-environment.js' },
)

// Compiled scripts by their code: the runtime and the app file are the same
// for every render of an app, and compiling 700 KB again each time would
// cost more than the render.
const scripts = new Map()
const MAX_SCRIPTS = 64
function scriptFor(code, filename) {
  let script = scripts.get(code)
  if (!script) {
    script = new vm.Script(code, { filename })
    if (scripts.size >= MAX_SCRIPTS) scripts.delete(scripts.keys().next().value)
    scripts.set(code, script)
  }
  return script
}

// What a browser has and a fresh context doesn't, from this process.
const PLATFORM = Object.fromEntries(
  [
    'URL',
    'URLSearchParams',
    'TextEncoder',
    'TextDecoder',
    'AbortController',
    'AbortSignal',
    'atob',
    'btoa',
    'structuredClone',
    'crypto',
    'performance',
    'Event',
    'EventTarget',
    'CustomEvent',
    'Blob',
    'FormData',
  ]
    .filter((name) => globalThis[name] !== undefined)
    .map((name) => [name, globalThis[name]]),
)

const APP_DIV = '<div id="app"></div>'
const LOADING_SCREEN = loadingScreenHtml({ root: '#app' }) + '\n  '

const unescapeHtml = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

// The pieces of a page document this needs: the shared asset scripts, in
// order, and the page's own script. null when it isn't a .tyx page.
export function readPageDocument(html) {
  const app = html.indexOf(APP_DIV)
  const open = '<script data-tylix-page>'
  const pageStart = html.indexOf(open, app)
  if (app === -1 || pageStart === -1) return null
  const codeStart = pageStart + open.length
  // The page script escapes "</script" in its code, so the first end tag
  // is its own.
  const codeEnd = html.indexOf('</script>', codeStart)
  if (codeEnd === -1) return null
  const assets = []
  const between = html.slice(app, pageStart)
  for (const m of between.matchAll(/<script src="([^"]+)" data-tylix-asset="[a-z]+"><\/script>/g)) assets.push(unescapeHtml(m[1]))
  return { app, assets, code: html.slice(codeStart, codeEnd) }
}

// JSON inside <script>: <, > and & escaped, so no value can end the tag.
export function scriptJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

export async function renderPageOnServer({
  html,
  url,
  origin = 'http://localhost',
  load,
  readAsset,
  timeoutMs = 2000,
  maxLoads = 32,
  userAgent = '',
  language = '',
  logger = console,
  warn = false,
}) {
  // A bundle page comes as bytes.
  if (typeof html !== 'string') html = Buffer.from(html).toString('utf8')
  const page = readPageDocument(html)
  if (!page) return { rendered: false, error: new Error('Not a .tyx page document.'), quiet: true }

  const pending = new Set()
  const host = {
    url,
    origin,
    userAgent,
    language,
    maxLoads,
    load,
    setTimeout: (fn, ms) => {
      const t = setTimeout(() => {
        pending.delete(t)
        fn()
      }, ms)
      pending.add(t)
      return t
    },
    clearTimeout: (t) => {
      pending.delete(t)
      clearTimeout(t)
    },
    console: logger,
    platform: PLATFORM,
  }
  const context = vm.createContext({ __host: host })
  const started = Date.now()
  const left = () => Math.max(1, timeoutMs - (Date.now() - started))
  let env = null
  let timer = null
  try {
    BOOT.runInContext(context)
    env = vm.runInContext('__tylixServerEnvironment(__host)', context)
    for (const src of page.assets) {
      const code = await readAsset(src)
      if (code == null) throw new Error(`The asset ${src} is missing.`)
      scriptFor(String(code), src).runInContext(context, { timeout: left() })
    }
    new vm.Script(page.code, { filename: 'page.js' }).runInContext(context, { timeout: left() })

    // Until no fetch is in flight across a turn of the event loop (a
    // finished load often starts the next one).
    const settle = async () => {
      for (;;) {
        await new Promise((resolve) => setImmediate(resolve))
        if (env.state.inflight.size === 0) {
          await new Promise((resolve) => setImmediate(resolve))
          if (env.state.inflight.size === 0) return
        }
        await Promise.allSettled([...env.state.inflight])
      }
    }
    context.__env = env
    context.__settle = settle
    const rendering = vm.runInContext('__tylixServerRender(__env, __settle)', context, { timeout: left() })
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`The server render took longer than ${timeoutMs} ms.`)), left())
    })
    const result = await Promise.race([rendering, timeout])

    const payload = {
      page: env.page(),
      order: result.order,
      states: result.states,
      loads: result.loads,
      warn,
    }
    const before = html.slice(0, page.app)
    const after = html.slice(page.app + APP_DIV.length)
    const out =
      before.replace(LOADING_SCREEN, '') +
      `<div id="app">${result.html}</div>\n  <script>window.__TYLIX_PAGE_SSR__=${scriptJson(payload)}</script>` +
      after
    return { rendered: true, html: out }
  } catch (err) {
    return { rendered: false, error: err, quiet: Boolean(err && err.quiet) }
  } finally {
    clearTimeout(timer)
    if (env) env.close()
    for (const t of pending) clearTimeout(t)
    pending.clear()
  }
}
