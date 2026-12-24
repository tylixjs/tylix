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
// Resolves { rendered: true, html } or { rendered: false, error, quiet }:
// send the original document then (log the error unless quiet).
//
// Streaming: with onPart(text, resumeAt), the document is handed over in
// pieces as they are ready, so they can be sent at once:
//   1. the head, before the render begins (documentHead below), so the
//      browser fetches stylesheets and scripts while the page loads data;
//   2. the page, with its {{#await}} blocks as they are when the page's
//      own data (needs, prefetch, capability init) is in, and its scripts;
//   3. each {{#await}} block again once its promise settles: a <template>
//      and a script that swaps it in (runtime/hydrate.js), until no block
//      waits or the time is nearly up (they stay as they are then, and
//      finish in the browser).
// `resumeAt` is where the original document goes on, should the render
// fail after that piece: after the head, the loading screen and the empty
// <div id="app">; after the page, what follows its script. The result then
// also has `rest`, what follows the last piece. The pieces and the rest
// together are `html`, the same as a render without onPart.
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { loadingScreenHtml } from '../loadingScreen.js'
import { HEAD_START, HEAD_END, HOLD_HEAD } from '../codegen/generateHead.js'
import { __tylixMatchLocale as matchLocale } from '../runtime/i18n.js'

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

// `new Date()`, Date.now(), Math.random(), crypto and performance, each
// reported to onVarying. A date made from a value is the same each time.
const WATCH_VARYING = new vm.Script(
  `{
    const varying = globalThis.__varying
    delete globalThis.__varying
    const Real = Date
    globalThis.Date = new Proxy(Real, {
      construct(target, args, self) {
        if (args.length === 0) varying()
        return Reflect.construct(target, args, self === globalThis.Date ? target : self)
      },
      apply(target) {
        varying()
        return target()
      },
      get(target, key) {
        if (key === 'now') varying()
        return Reflect.get(target, key)
      },
    })
    const random = Math.random
    Math.random = () => {
      varying()
      return random()
    }
    for (const name of ['crypto', 'performance']) {
      const real = globalThis[name]
      if (!real) continue
      globalThis[name] = new Proxy(real, {
        get(target, key) {
          varying()
          const value = Reflect.get(target, key)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    }
  }`,
  { filename: 'tylix-varying.js' },
)

// How each page (its script's file, or the script) can be rendered: the
// cheapest of MODES that worked so far (__tylixServerRender in
// environment.js says what they do). They give the same HTML.
const MODES = ['direct', 'twice', 'tracked']
const modes = new Map()
const MAX_PAGES = 1000
function rememberMode(page, mode) {
  if (!modes.has(page) && modes.size >= MAX_PAGES) modes.delete(modes.keys().next().value)
  modes.set(page, mode)
}

const APP_DIV = '<div id="app"></div>'
// {{#await}} pieces streamed per render at most; blocks still waiting after
// that finish in the browser.
const MAX_AWAIT_PIECES = 64
const LOADING_SCREEN = loadingScreenHtml({ root: '#app' }) + '\n  '

const unescapeHtml = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

const PROPS_OPEN = '<script type="application/json" id="tylix-props">'

// The pieces of a page document this needs: the shared asset scripts, in
// order, the page's props (their JSON text), and the page's own script:
// `src` (its file) or `code` (inline). null when it isn't a .tyx page.
export function readPageDocument(html) {
  const app = html.indexOf(APP_DIV)
  if (app === -1) return null
  const propsAt = html.indexOf(PROPS_OPEN, app)
  if (propsAt === -1) return null
  const propsStart = propsAt + PROPS_OPEN.length
  // "<" is \u003c in the props, so the first end tag is theirs.
  const propsEnd = html.indexOf('</script>', propsStart)
  if (propsEnd === -1) return null
  const after = html.slice(propsEnd + '</script>'.length)
  const file = /^\s*<script src="([^"]+)" data-tylix-page( data-tylix-hold-head)?><\/script>/.exec(after)
  const inline = file ? null : /^\s*<script data-tylix-page>/.exec(after)
  if (!file && !inline) return null
  let src = null
  let code = null
  let end
  let hold = false
  if (file) {
    src = unescapeHtml(file[1])
    hold = Boolean(file[2])
    end = propsEnd + '</script>'.length + file[0].length
  } else {
    const codeStart = propsEnd + '</script>'.length + inline[0].length
    // The page script escapes "</script" in its code, so the first end tag
    // is its own.
    const codeEnd = html.indexOf('</script>', codeStart)
    if (codeEnd === -1) return null
    code = html.slice(codeStart, codeEnd)
    end = codeEnd + '</script>'.length
    hold = code.startsWith(HOLD_HEAD)
  }
  const assets = []
  const between = html.slice(app, propsAt)
  for (const m of between.matchAll(/<script src="([^"]+)" data-tylix-asset="[a-z]+"><\/script>/g)) assets.push(unescapeHtml(m[1]))
  return { app, assets, props: html.slice(propsStart, propsEnd), src, code, hold, end }
}

function parseProps(text) {
  const trimmed = String(text).trim()
  if (!trimmed || trimmed.startsWith('/*__TYLIX_PROPS__*/')) return {}
  try {
    const props = JSON.parse(trimmed)
    return props && typeof props === 'object' ? props : {}
  } catch {
    return {}
  }
}

const escapeAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;')

// The start of a page document that can go out before its server render:
// everything above the loading screen (or above <div id="app"> without
// one), which a render never changes, plus a preload hint for each shared
// script below it, so the browser fetches the stylesheets and scripts while
// the server waits for the page's data. `resumeAt` is where the original
// document goes on after the head. null when it isn't a .tyx page.
//
// A page whose title or head tags follow its data (a title with {{ }}, a
// `head` section: the document has <!--$h--> in its head) can't send its
// title early: the head then stops before <title> (or before <!--$h-->),
// and `cut` says so; the rest goes out with the page (withHead below).
export function documentHead(html, page = readPageDocument(html)) {
  if (!page) return null
  const screenAt = page.app - LOADING_SCREEN.length
  const resumeAt = screenAt >= 0 && html.startsWith(LOADING_SCREEN, screenAt) ? screenAt : page.app
  const hints = [...page.assets, ...(page.src ? [page.src] : [])].map((src) => `<link rel="preload" href="${escapeAttr(src)}" as="script">\n  `).join('')
  const region = html.lastIndexOf(HEAD_START, page.app)
  if (region !== -1) {
    const title = html.lastIndexOf('<title>', region)
    const cut = title !== -1 ? title : region
    // The stylesheets below the cut are fetched early too.
    const headEnd = html.indexOf('</head>', cut)
    const held = html.slice(cut, headEnd === -1 ? page.app : headEnd)
    const styles = [...held.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)]
      .map((m) => `<link rel="preload" href="${m[1]}" as="style">\n  `)
      .join('')
    return { head: html.slice(0, cut) + styles + hints, resumeAt: cut, cut, end: resumeAt }
  }
  return { head: html.slice(0, resumeAt) + hints, resumeAt }
}

const escapeText = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

// The held-back part of the head (`part`, from <title> or <!--$h--> on),
// with the page's title and head tags as the server rendered them.
function withHead(part, rendered) {
  if (!rendered) return part
  let out = part
  if (rendered.title != null) {
    const open = out.indexOf('<title>')
    const close = open === -1 ? -1 : out.indexOf('</title>', open)
    const title = `<title>${escapeText(rendered.title)}</title>`
    if (close !== -1) out = out.slice(0, open) + title + out.slice(close + '</title>'.length)
    else out = out.replace(HEAD_START, () => title + '\n  ' + HEAD_START)
  }
  if (rendered.html != null) {
    const start = out.indexOf(HEAD_START)
    const end = start === -1 ? -1 : out.indexOf(HEAD_END, start)
    if (end !== -1) out = out.slice(0, start + HEAD_START.length) + rendered.html + out.slice(end)
  }
  return out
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

// "fr-CA,fr;q=0.8,en;q=0.5" -> ["fr-CA", "fr", "en"], best first.
function acceptedLanguages(header) {
  return String(header || '')
    .split(',')
    .map((part, i) => {
      const [tag, ...params] = part.trim().split(';')
      const q = params.map((p) => /^\s*q=([\d.]+)/.exec(p)).find(Boolean)
      return { tag: tag.trim(), q: q ? Number(q[1]) : 1, i }
    })
    .filter((l) => l.tag && l.tag !== '*' && /^[A-Za-z0-9-]{1,35}$/.test(l.tag) && l.q > 0)
    .sort((a, b) => b.q - a.q || a.i - b.i)
    .map((l) => l.tag)
}

// ---- the visitor's locale (translations) ----
//
// A document of an app with translations lists its locales on <html>
// (renderPageDocument): <html lang="en" data-tylix-locales="en fr">. The
// locale is picked here, before the head goes out, the way the runtime
// would (runtime/i18n.js): the tylix_locale cookie, then Accept-Language,
// then the default (the first). The head carries it as <html lang>, and
// the render uses the same one.
const HTML_TAG = /<html(?=[\s>])[^>]*>/i
const LOCALE = /^[A-Za-z0-9-]{1,35}$/
const LANG_ATTR = /\slang\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i

function documentLocales(html, end) {
  const tag = HTML_TAG.exec(html.slice(0, end))
  const list = tag && /\sdata-tylix-locales="([^"]*)"/i.exec(tag[0])
  const locales = list ? list[1].split(/\s+/).filter((l) => /^[A-Za-z0-9-]{1,35}$/.test(l)) : []
  return locales.length ? locales : null
}

// i18n.prefix ("except-default" or "all"): the URL names the locale.
function documentLocalePrefix(html, end) {
  const tag = HTML_TAG.exec(html.slice(0, end))
  const mode = tag && /\sdata-tylix-locale-prefix="(except-default|all)"/i.exec(tag[0])
  return mode ? mode[1] : null
}

// /fr/about -> "fr" when fr is a locale; the default (the first) otherwise.
function urlLocale(locales, url) {
  let pathname = '/'
  try {
    pathname = new URL(url, 'http://localhost').pathname
  } catch {}
  const first = pathname.split('/')[1]
  return locales.includes(first) ? first : locales[0]
}

function pickLocale(locales, cookie, languages) {
  const fromCookie = matchLocale(cookie, locales)
  if (fromCookie) return fromCookie
  for (const lang of languages) {
    const found = matchLocale(lang, locales)
    if (found) return found
  }
  return locales[0]
}

// The locale a document is rendered in for a visitor (their tylix_locale
// cookie and Accept-Language), for a cache of rendered pages: null when the
// document has no translations, or its URL names the locale.
export function visitorLocale(html, cookie = '', acceptLanguage = '') {
  const end = html.indexOf('</head>')
  const at = end === -1 ? html.length : end
  const locales = documentLocales(html, at)
  if (!locales || documentLocalePrefix(html, at)) return null
  return chooseLocale(locales, cookie, acceptLanguage)
}

// Which of `locales` (the default first) a visitor gets.
export function chooseLocale(locales, cookie = '', acceptLanguage = '') {
  return pickLocale(locales, LOCALE.test(cookie) ? cookie : '', acceptedLanguages(acceptLanguage))
}

function withLang(text, locale) {
  return text.replace(HTML_TAG, (tag) =>
    LANG_ATTR.test(tag) ? tag.replace(LANG_ATTR, ` lang="${locale}"`) : tag.replace(/^<html/i, `<html lang="${locale}"`),
  )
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
  // The request's Accept-Language: the whole header ("fr-CA,fr;q=0.8,en;q=0.5")
  // or its first language.
  language = '',
  // The visitor's tylix_locale cookie (setLocale), for t().
  locale = '',
  logger = console,
  warn = false,
  onPart = null,
  // Called when the page reads the clock or random numbers while it
  // renders: its HTML is then another one each time (`tylix build`'s
  // prerendering asks).
  onVarying = null,
  // For tests: the first of MODES to try, instead of what this page's
  // earlier renders found.
  mode: firstMode = null,
}) {
  // A bundle page comes as bytes.
  if (typeof html !== 'string') html = Buffer.from(html).toString('utf8')
  const page = readPageDocument(html)
  if (!page) return { rendered: false, error: new Error('Not a .tyx page document.'), quiet: true }
  const streamed = typeof onPart === 'function'
  let out = ''
  let resume = 0
  const emit = (text, resumeAt) => {
    out += text
    resume = resumeAt
    if (streamed) onPart(text, resumeAt)
  }
  const head = documentHead(html, page)
  const cookieLocale = typeof locale === 'string' && LOCALE.test(locale) ? locale : ''
  const languages = acceptedLanguages(language)
  const locales = documentLocales(html, page.app)
  const renderLocale = locales ? (documentLocalePrefix(html, page.app) ? urlLocale(locales, url) : pickLocale(locales, cookieLocale, languages)) : ''
  if (head && renderLocale) head.head = withLang(head.head, renderLocale)
  // Sent before the render, unless the page holds it: with required loads
  // its answer may be an error page instead (codegen/generateHead.js).
  let headSent = false
  if (head && !page.hold) {
    emit(head.head, head.resumeAt)
    headSent = true
  }

  const pending = new Set()
  // Answers a render that has to start again already got, by path: it gets
  // the same ones, in the same order.
  let known = new Map()
  let taken = new Map()
  const loadOnce = async (path) => {
    const queue = known.get(path)
    const answer = queue && queue.length ? queue.shift() : await load(path)
    if (!taken.has(path)) taken.set(path, [])
    taken.get(path).push(answer)
    return answer
  }
  const host = {
    url,
    origin,
    userAgent,
    language: languages[0] ?? '',
    languages,
    locale: cookieLocale,
    renderLocale,
    maxLoads,
    load: loadOnce,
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
    props: parseProps(page.props),
  }
  const started = Date.now()
  const left = () => Math.max(1, timeoutMs - (Date.now() - started))
  const tookTooLong = () => new Error(`The server render took longer than ${timeoutMs} ms.`)
  let env = null
  let timer = null
  let result = null
  try {
    // The page's own script file, after the head went out (like the
    // shared files below).
    if (page.src) {
      const code = await readAsset(page.src)
      if (code == null) throw new Error(`The asset ${page.src} is missing.`)
      page.code = String(code)
    }
    const assets = []
    for (const src of page.assets) {
      const code = await readAsset(src)
      if (code == null) throw new Error(`The asset ${src} is missing.`)
      assets.push(scriptFor(String(code), src))
    }
    const script = scriptFor(page.code, page.src ?? 'page.js')
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(tookTooLong()), left())
    })
    timeout.catch(() => {})

    const key = page.src ?? page.code
    let mode = firstMode ?? modes.get(key) ?? MODES[0]
    let context
    for (;;) {
      context = vm.createContext({ __host: host, ...(onVarying ? { __varying: onVarying } : {}) })
      BOOT.runInContext(context)
      const current = (env = vm.runInContext('__tylixServerEnvironment(__host)', context))
      if (onVarying) WATCH_VARYING.runInContext(context)
      for (const asset of assets) asset.runInContext(context, { timeout: left() })
      script.runInContext(context, { timeout: left() })

      // Until no fetch is in flight across a turn of the event loop (a
      // finished load often starts the next one).
      const settle = async () => {
        for (;;) {
          await new Promise((resolve) => setImmediate(resolve))
          if (current.state.inflight.size === 0) {
            await new Promise((resolve) => setImmediate(resolve))
            if (current.state.inflight.size === 0) return
          }
          await Promise.allSettled([...current.state.inflight])
        }
      }
      context.__env = env
      context.__settle = settle
      context.__mode = mode
      const rendering = vm.runInContext('__tylixServerRender(__env, __settle, __mode)', context, { timeout: left() })
      result = await Promise.race([rendering, timeout])
      if (!result.again) break
      // Not a page this mode can render: start over, with the answers it
      // got, and don't try it for this page again.
      result = null
      env.close()
      mode = MODES[MODES.indexOf(mode) + 1]
      rememberMode(key, mode)
      known = taken
      taken = new Map()
    }
    clearTimeout(timer)

    const payload = {
      page: env.page(),
      order: result.order,
      // Lazy components' own orders, when the page has any.
      ...(result.islands && Object.keys(result.islands).length ? { islands: result.islands } : {}),
      // {{#try}} blocks that failed: the browser starts them from {{#catch}}.
      ...(result.failed && Object.keys(result.failed).length ? { failed: result.failed } : {}),
      states: result.states,
      loads: result.loads,
      warn,
    }
    // The locale t() rendered with: the browser takes the page over in it.
    const renderedLocale = vm.runInContext('typeof __tylixRenderedLocale === "function" ? __tylixRenderedLocale() : null', context)
    if (renderedLocale) payload.locale = renderedLocale
    emit(
      (headSent ? '' : head.head) +
        (head.cut !== undefined ? withHead(html.slice(head.cut, head.end), result.head) : '') +
        `<div id="app">${result.html}</div>\n  <script type="application/json" id="tylix-ssr">${scriptJson(payload)}</script>` +
        html.slice(page.app + APP_DIV.length, page.end),
      page.end,
    )

    // The {{#await}} blocks and streamed loads, as they settle. They stop a little before the
    // time is up, so a Rust or Go backend gets the rest before it gives up.
    if (result.awaiting) {
      const until = started + Math.max(timeoutMs / 2, timeoutMs - 200)
      try {
        for (let pieces = 0; pieces < MAX_AWAIT_PIECES; pieces++) {
          const piece = await result.next(until)
          if (!piece) break
          // A `load ... stream` sends only its answer.
          if (piece.data.blocks.length === 0 && piece.data.loads.length === 0) continue
          emit(`\n  ${piece.html}<script type="application/json" data-tylix-arrived>${scriptJson(piece.data)}</script>`, page.end)
        }
      } catch (err) {
        logger.error('Tylix: streaming the {{#await}} blocks stopped:', err)
      }
    }
    const rest = html.slice(page.end)
    return { rendered: true, html: out + rest, mode, ...(streamed ? { rest } : {}) }
  } catch (thrown) {
    // Stopped while a script ran: Node names the time that was left, not the
    // limit.
    const err = thrown?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ? tookTooLong() : thrown
    const failed = { rendered: false, error: err, quiet: Boolean(err && err.quiet) }
    // A `required` load answered 4xx/5xx (nothing was sent): answer with the
    // app's error page for this status, as abort(status, message) would.
    if (err && typeof err.status === 'number' && !headSent) {
      failed.status = err.status
      failed.message = String(err.statusMessage ?? '')
    }
    if (streamed) failed.rest = html.slice(resume)
    return failed
  } finally {
    clearTimeout(timer)
    if (result && result.discard) {
      try {
        result.discard()
      } catch {}
    }
    if (env) env.close()
    for (const t of pending) clearTimeout(t)
    pending.clear()
  }
}
