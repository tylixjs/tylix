// Component and page tests for native .tyx apps: render a component or a
// page in jsdom, compiled exactly as `tylix dev` compiles it (the app's
// components, capabilities, useApi helpers and compiler options), then
// click, type and read the DOM.
//
//   import { render, respond } from '@tylix/cli/testing'
//
//   const view = await render('app/pages/components/Counter.tyx', { props: { start: 2 } })
//   await view.click('button')
//   assert.equal(view.text('p'), '3')
//
// The API is answered by the test (`api`), never by a server: an
// unanswered request gets 404 and is listed in view.unanswered.
import fs from 'node:fs/promises'
import path from 'node:path'
import { detectLanguage, loadConfig } from '@tylix/shared'
import { assemblePage, loadApiHelpers, loadComponents } from '../server/pageSources.js'
import { withRouteRules } from '../server/routeRules.js'
import { pageRouteTable } from '../server/pageRoutes.js'
import { LANG_DIR, loadTranslations } from '../server/i18n.js'

const ANSWER = Symbol.for('tylix.testAnswer')
const WRAPPER = 'TylixTest'

// An answer other than 200 JSON: respond(422, { errors: { email: ['Taken.'] } }).
export function respond(status, body = null, headers = {}) {
  if (!Number.isInteger(status) || status < 100 || status > 599) throw new TypeError(`respond(status, body): status must be an HTTP status, got ${status}`)
  return { [ANSWER]: true, status, body, headers }
}

let jsdomModule = null
async function loadJsdom() {
  if (jsdomModule) return jsdomModule
  try {
    jsdomModule = await import('jsdom')
  } catch {
    throw new Error('render() runs pages in jsdom, which is not installed: npm install --save-dev jsdom')
  }
  return jsdomModule
}

// "GET /api/posts/:id" -> { method, test(path) -> params | null }
function compileRoute(spec) {
  const match = /^([A-Z]+)\s+(\S+)$/.exec(String(spec).trim())
  if (!match) throw new Error(`render(): api keys are "METHOD /path", like "GET /api/posts/:id", got ${JSON.stringify(spec)}`)
  const [, method, pattern] = match
  const names = []
  const source = pattern
    .replace(/\/+$/, '')
    .split('/')
    .map((part) => {
      if (part.startsWith(':')) {
        names.push(part.slice(1))
        return '([^/]+)'
      }
      if (part === '*') return '.*'
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    })
    .join('/')
  const re = new RegExp(`^${source || ''}/?$`)
  return {
    spec,
    method,
    test(p) {
      const m = re.exec(p)
      if (!m) return null
      const params = {}
      names.forEach((name, i) => (params[name] = decodeURIComponent(m[i + 1])))
      return params
    },
  }
}

// The component's name, from its header (`component Counter`), else the file.
function componentName(source, file) {
  const header = /^\s*component\s+([A-Z][A-Za-z0-9_]*)/m.exec(source)
  return header ? header[1] : path.basename(file, '.tyx')
}

function kindOf(source) {
  const first = source
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('//') && !l.startsWith('import ') && !l.startsWith('/*') && !l.startsWith('*'))
  if (first && /^page\b/.test(first)) return 'page'
  if (first && /^component\b/.test(first)) return 'component'
  if (/^\s*<(script|template)\b/m.test(source)) return 'component'
  return 'page'
}

// The test page around a component: its props come from the test (and
// change with setProps), its children from `slot`.
function wrapperPage(name, props, slot) {
  const attrs = Object.keys(props)
    .filter((key) => /^[A-Za-z_$][\w$-]*$/.test(key))
    .map((key) => `${key}="{{ ${/^[A-Za-z_$][\w$]*$/.test(key) ? `testProps.${key}` : `testProps['${key}']`} }}"`)
    .join(' ')
  const body = slot ? `<${name} ${attrs}>${slot}</${name}>` : `<${name} ${attrs} />`
  return `page ${WRAPPER}\n\nstate\n  testProps: window.__tylixTestProps\n\ntemplate\n  <div data-tylix-test>${body}</div>\n`
}

/**
 * Renders a .tyx component or page and resolves once it has settled.
 *
 * options:
 *   props     a component's props, or a page's route params
 *   slot      markup for a component's default slot
 *   api       { "GET /api/posts": [...], "POST /api/posts": (req) => respond(422, {...}) }
 *   url       the page's URL (default "/")
 *   layout    a page with its layout (default false)
 *   storage   localStorage entries to start with
 *   locale    the visitor's locale for t() (app/lang); default: the browser's (en-US)
 *   baseDir   the app (default process.cwd())
 *   allowErrors  don't fail on errors the page logs
 */
export async function render(target, options = {}) {
  const {
    props = {},
    slot = '',
    api = {},
    url = '/',
    layout: withLayout = false,
    storage = {},
    locale = null,
    baseDir = process.cwd(),
    allowErrors = false,
  } = options
  const compiler = await import('@tylix/compiler')
  const { JSDOM, VirtualConsole } = await loadJsdom()

  // The file (or { source, name }).
  let file
  let rawSource
  if (typeof target === 'string') {
    file = path.resolve(baseDir, target)
    rawSource = await fs.readFile(file, 'utf8').catch(() => {
      throw new Error(`render(): no file ${path.relative(baseDir, file) || file}`)
    })
  } else if (target && typeof target.source === 'string') {
    rawSource = target.source
    file = path.join(baseDir, 'app', 'pages', target.name ? `${target.name}.tyx` : '__test__.tyx')
  } else {
    throw new TypeError('render(target): a path to a .tyx file, or { source }')
  }

  const language = await detectLanguage(baseDir)
  const config = await loadConfig(baseDir, language).catch(() => ({}))
  const compilerOptions = withRouteRules(config?.compiler, baseDir)
  const pagesDir = path.join(baseDir, 'app', 'pages')
  const { extractImports, resolveImportedComponents, transpileTsToJs } = compiler
  const loaded = await loadComponents(pagesDir, { baseDir, extractImports, resolveImportedComponents })
  const { imports, source } = extractImports(rawSource)
  const kind = kindOf(source)

  // The app's pages, for href() and route IDs in navigateTo().
  const pageRoutes = await pageRouteTable(baseDir, { language: compilerOptions }).then((t) => t.routes, () => [])
  // With router.routes, the page's layouts are the table's.
  const ownRoute = config?.router?.routes ? pageRoutes.find((r) => r.source === path.relative(baseDir, file).split(path.sep).join('/')) : null

  let pageSource
  let components
  let layout = null
  if (kind === 'page') {
    const assembled = await assemblePage({ baseDir, pagesDir, filePath: file, pageImports: imports, loaded, extractImports, resolveImportedComponents, layoutFiles: ownRoute?.layouts ?? null })
    pageSource = source
    components = assembled.components
    if (withLayout) layout = assembled.layout
  } else {
    const name = componentName(source, file)
    const own = imports.length ? await resolveImportedComponents(imports, { baseDir, fromFile: file }) : {}
    components = { ...loaded.imported, ...loaded.components, ...own, [name]: source }
    pageSource = wrapperPage(name, props, slot)
  }

  const apiHelpers = await loadApiHelpers(baseDir, transpileTsToJs)
  const translations = loadTranslations(baseDir, config?.i18n)
  if (locale !== null) {
    if (!translations) throw new Error(`render(): locale "${locale}" given, but the app has no ${LANG_DIR}/<locale>.json`)
    const base = String(locale).toLowerCase().split('-')[0]
    if (!translations.locales.some((l) => l.toLowerCase().split('-')[0] === base)) {
      throw new Error(`render(): locale "${locale}" is not one of the app's (${translations.locales.join(', ')})`)
    }
  }
  const missing = path.join(baseDir, '.tylix', '__none__')
  const html = await compiler.renderPageDocument(pageSource, components, {
    routes: pageRoutes,
    layout,
    props: kind === 'page' ? props : {},
    apiHelpers,
    language: compilerOptions,
    // app/lang, warning about missing messages as `tylix dev` does.
    i18n: translations ? { ...translations, warn: true } : null,
    loadingBar: false,
    loadingScreen: false,
    stylesheets: [],
    capabilitiesDir: path.join(baseDir, 'app', 'capabilities'),
    headFile: missing,
    shellFile: missing,
    loadingFile: missing,
  })

  // ---- The browser ----
  const routes = Object.entries(api).map(([spec, answer]) => ({ route: compileRoute(spec), answer }))
  const requests = []
  const unanswered = []
  const navigations = []
  const errors = []
  const logs = []
  let pending = 0

  const virtualConsole = new VirtualConsole()
  virtualConsole.on('jsdomError', (err) => {
    // A link or form the page didn't handle itself: jsdom can't navigate.
    if (/Not implemented: navigation/.test(err.message)) return
    errors.push(err.message)
  })
  virtualConsole.on('error', (...args) => {
    const text = args.map((a) => (a instanceof Error ? a.stack || a.message : String(a))).join(' ')
    errors.push(text)
  })
  for (const level of ['warn', 'log', 'info']) virtualConsole.on(level, (...args) => logs.push(`${level}: ${args.join(' ')}`))

  const origin = 'http://localhost'
  const answerFetch = async (input, init = {}) => {
    const href = typeof input === 'string' ? input : input.url
    const full = new URL(href, origin + url)
    const method = String(init.method || 'GET').toUpperCase()
    let body = init.body
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body)
      } catch {}
    }
    const request = {
      method,
      url: full.pathname + full.search,
      path: full.pathname,
      query: Object.fromEntries(full.searchParams),
      headers: { ...(init.headers || {}) },
      body: body ?? null,
      params: {},
    }
    requests.push(request)
    pending++
    try {
      let found = null
      for (const entry of routes) {
        if (entry.route.method !== method) continue
        const params = entry.route.test(full.pathname)
        if (params) {
          found = entry
          request.params = params
          break
        }
      }
      if (!found) {
        unanswered.push(`${method} ${request.url}`)
        return new Response(JSON.stringify({ error: `No test answer for ${method} ${full.pathname}` }), { status: 404, headers: { 'content-type': 'application/json' } })
      }
      let value = found.answer
      if (typeof value === 'function') value = await value(request)
      const answer = value && value[ANSWER] ? value : { status: 200, body: value === undefined ? null : value, headers: {} }
      const text = answer.body === null || answer.body === undefined ? '' : typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body)
      return new Response(answer.status === 204 ? null : text, { status: answer.status, headers: { 'content-type': 'application/json', ...answer.headers } })
    } finally {
      // Settled once the page has read the answer.
      setTimeout(() => pending--, 0)
    }
  }

  const records = []
  const dom = new JSDOM(html, {
    url: origin + url,
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole,
    beforeParse(window) {
      window.fetch = answerFetch
      // What jsdom lacks: no media query matches (so no reduced motion,
      // light scheme), scrolling does nothing.
      window.matchMedia = (query) => ({ matches: false, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })
      window.scrollTo = () => {}
      window.scrollBy = () => {}
      window.Element.prototype.scrollIntoView = function () {}
      window.__tylixTestProps = props
      window.__tylixTestNavigate = (href, opts) => navigations.push({ url: href.startsWith(origin) ? href.slice(origin.length) : href, replace: !!opts?.replace })
      // As if the visitor had picked it (setLocale keeps it in this cookie).
      if (locale !== null) window.document.cookie = `tylix_locale=${encodeURIComponent(locale)}; path=/`
      for (const [key, value] of Object.entries(storage)) window.localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value))
      // Instances, as the devtools hook gets them.
      let runtime = null
      window.__TYLIX_DEVTOOLS_HOOK__ = {
        register(instance, meta, rt) {
          if (rt) runtime = rt
          records.push({ instance, kind: meta?.kind ?? 'component', name: meta?.name ?? 'Anonymous' })
        },
        unregister(instance) {
          const i = records.findIndex((r) => r.instance === instance)
          if (i >= 0) records.splice(i, 1)
        },
        attach() {},
        get runtime() {
          return runtime
        },
      }
      // Links the page doesn't handle: recorded, not followed.
      window.addEventListener('click', (event) => {
        const link = event.target && event.target.closest ? event.target.closest('a[href]') : null
        if (!link || event.defaultPrevented) return
        event.preventDefault()
        const href = new URL(link.getAttribute('href'), window.location.href).href
        navigations.push({ url: href.startsWith(origin) ? href.slice(origin.length) : href, replace: false })
      })
    },
  })
  const { window } = dom
  const { document } = window

  const tick = () => new Promise((resolve) => window.setTimeout(resolve, 0))
  async function settled() {
    let idle = 0
    for (let i = 0; i < 200 && idle < 3; i++) {
      await tick()
      idle = pending === 0 ? idle + 1 : 0
    }
    await new Promise((resolve) => window.requestAnimationFrame(() => resolve()))
    await tick()
  }

  let reported = 0
  const failOnErrors = () => {
    if (allowErrors || errors.length === reported) return
    const fresh = errors.slice(reported)
    reported = errors.length
    throw new Error(`The page logged ${fresh.length === 1 ? 'an error' : `${fresh.length} errors`}:\n${fresh.join('\n')}`)
  }

  await new Promise((resolve) => (document.readyState === 'complete' ? resolve() : window.addEventListener('load', resolve)))
  await settled()
  failOnErrors()

  const container = kind === 'page' ? document.body : document.querySelector('[data-tylix-test]')
  const element = (target) => {
    if (target && typeof target === 'object' && target.nodeType) return target
    const found = container.querySelector(target)
    if (!found) throw new Error(`No element matches "${target}" in:\n${container.innerHTML.slice(0, 2000)}`)
    return found
  }
  const act = async (fn) => {
    fn()
    await settled()
    failOnErrors()
  }
  const fire = (el, type, init = {}) => el.dispatchEvent(new window.Event(type, { bubbles: true, cancelable: true, ...init }))

  const subjectRecord = () => {
    if (kind === 'page') return records.find((r) => r.kind === 'page' && r.name !== WRAPPER) ?? records.find((r) => r.kind === 'page')
    const name = componentName(source, file)
    return records.find((r) => r.kind !== 'page' && r.name === name) ?? records.find((r) => r.kind !== 'page' && r.kind !== 'layout')
  }
  const wrapper = () => records.find((r) => r.kind === 'page' && r.name === WRAPPER)

  const view = {
    window,
    document,
    container,
    requests,
    unanswered,
    navigations,
    errors,
    logs,
    get instance() {
      return subjectRecord()?.instance
    },
    get(selector) {
      return element(selector)
    },
    find(selector) {
      return container.querySelector(selector)
    },
    getAll(selector) {
      return Array.from(container.querySelectorAll(selector))
    },
    // The innermost element whose text is `text` (or matches a RegExp).
    getByText(text) {
      const matches = (value) => (text instanceof RegExp ? text.test(value) : value === text)
      const all = Array.from(container.querySelectorAll('*')).filter((el) => matches(el.textContent.trim()))
      const innermost = all.filter((el) => !all.some((other) => other !== el && el.contains(other)))
      if (!innermost.length) throw new Error(`No element has the text ${text} in:\n${container.textContent.trim().slice(0, 2000)}`)
      return innermost[0]
    },
    text(selector) {
      return (selector ? element(selector) : container).textContent.replace(/\s+/g, ' ').trim()
    },
    html(selector) {
      return (selector ? element(selector) : container).innerHTML
    },
    click(target) {
      return act(() => {
        const el = element(target)
        el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
      })
    },
    // Replaces the value, as typing it would: input, then change.
    type(target, value) {
      return act(() => {
        const el = element(target)
        el.focus?.()
        el.value = String(value)
        fire(el, 'input')
        fire(el, 'change')
      })
    },
    select(target, value) {
      return act(() => {
        const el = element(target)
        el.value = String(value)
        fire(el, 'input')
        fire(el, 'change')
      })
    },
    check(target, checked = true) {
      return act(() => {
        const el = element(target)
        if (el.checked === checked) return
        el.checked = checked
        fire(el, 'input')
        fire(el, 'change')
      })
    },
    // Leaves the field (a form shows its message from then on).
    blur(target) {
      return act(() => {
        const el = element(target)
        el.blur?.()
        el.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true }))
      })
    },
    submit(target = 'form') {
      return act(() => {
        const el = element(target)
        el.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
      })
    },
    // Any event: fire('input', 'keydown', { key: 'Enter' }).
    fire(target, type, init = {}) {
      return act(() => {
        const el = element(target)
        const Ctor = /^key/.test(type) ? window.KeyboardEvent : /^(mouse|click|dblclick|contextmenu)/.test(type) ? window.MouseEvent : window.Event
        el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, ...init }))
      })
    },
    // A component's new props (the page re-renders it, as a parent would).
    async setProps(next) {
      if (kind === 'page') throw new Error('setProps() is for components; render a page again with other props.')
      const host = wrapper()
      if (!host) throw new Error('render(): the test page was not found')
      const missingProp = Object.keys(next).find((key) => !(key in props))
      if (missingProp) throw new Error(`setProps(): "${missingProp}" wasn't passed to render(), so the component doesn't receive it; pass a starting value in render(…, { props })`)
      host.instance.testProps = { ...host.instance.testProps, ...next }
      await settled()
      failOnErrors()
    },
    // Changes an answer for the requests that follow.
    answer(spec, value) {
      const route = compileRoute(spec)
      const i = routes.findIndex((entry) => entry.route.method === route.method && entry.route.spec === spec)
      if (i >= 0) routes[i] = { route, answer: value }
      else routes.unshift({ route, answer: value })
    },
    async settled() {
      await settled()
      failOnErrors()
    },
    // Waits `ms` of the page's time (timers, `every`, debounces).
    async wait(ms) {
      await new Promise((resolve) => window.setTimeout(resolve, ms))
      await settled()
      failOnErrors()
    },
    unmount() {
      window.close()
    },
  }
  return view
}
