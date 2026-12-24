import { withSourceMarkers, lineOfOffset } from './codegen/sourceMarkers.js'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parsePageFile } from './parser/parsePageFile.js'
import { parseComponent } from './parser/parseComponent.js'
import { parseComponentFile } from './parser/parseComponentFile.js'
import { parseTemplate } from './parser/parseTemplate.js'
import { Lexer } from './lexer/Lexer.js'
import { Parser } from './parser/Parser.js'
import { normalizeLanguageOptions } from './parser/languageOptions.js'
import { generatePage } from './codegen/generatePage.js'
import { generateTemplate } from './codegen/generateTemplate.js'
import { HEAD_START, HEAD_END, HOLD_HEAD, checkHeadNodes, headFunction, isDynamicTitle, staticHeadHtml, titleFallback, titleFunction } from './codegen/generateHead.js'
import { scopeAttribute, scopeCss, scopeTemplate } from './codegen/scopeStyle.js'
import { generateCapability } from './codegen/generateCapability.js'
import {
  generateStatement,
  declaredNames,
} from './codegen/generateStatement.js'
import { substituteCapabilityRefs } from './ast/substituteCapabilityRefs.js'
import { loadingScreenHtml } from './loadingScreen.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const RUNTIME_SOURCE = fs
  .readFileSync(path.join(__dirname, 'runtime', 'reactive.js'), 'utf-8')
  .replace(/export\s+/g, '')

const CAPABILITY_SOURCE = fs
  .readFileSync(path.join(__dirname, 'runtime', 'capability.js'), 'utf-8')
  .replace(/export\s+/g, '')

const LOADING_INDICATOR_SOURCE = fs
  .readFileSync(path.join(__dirname, 'runtime', 'loadingIndicator.js'), 'utf-8')
  .replace(/export\s+/g, '')

const USE_API_SOURCE = fs
  .readFileSync(path.join(__dirname, 'runtime', 'useApi.js'), 'utf-8')
  .replace(/export\s+/g, '')

const USE_CHANNEL_SOURCE = fs
  .readFileSync(path.join(__dirname, 'runtime', 'useChannel.js'), 'utf-8')
  .replace(/export\s+/g, '')

const PERMISSIONS_SOURCE = fs
  .readFileSync(path.join(__dirname, 'runtime', 'permissions.js'), 'utf-8')
  .replace(/export\s+/g, '')

const NOT_FOUND_SOURCE = fs
  .readFileSync(path.join(__dirname, 'runtime', 'notFound.js'), 'utf-8')
  .replace(/export\s+/g, '')

const I18N_SOURCE = fs
  .readFileSync(path.join(__dirname, 'runtime', 'i18n.js'), 'utf-8')
  .replace(/export\s+/g, '')

const HYDRATE_SOURCE = fs
  .readFileSync(path.join(__dirname, 'runtime', 'hydrate.js'), 'utf-8')
  .replace(/export\s+/g, '')

// @tylix/router's keepTyped(), for pages the server rendered: what was typed
// before the page's script ran stays.
const TYPED_SOURCE = (() => {
  const source = fs.readFileSync(fileURLToPath(import.meta.resolve('@tylix/router/typed')), 'utf-8')
  const body = source.replace(/^\s*\/\/.*\n/gm, '').replace(/^export\s+/gm, '')
  return `var __tylixTyped = (function () {\n${body}\nreturn { keepTyped: keepTyped };\n})();`
})()

// @tylix/shared/validation's rules, for `form` sections (formOf in
// runtime/reactive.js): the same rules and messages as the API's, in a
// scope of their own so their names don't become page globals.
const VALIDATION_SOURCE = (() => {
  const dir = path.dirname(fileURLToPath(import.meta.resolve('@tylix/shared/validation')))
  const sources = ['rules.js', 'validate.js'].map((file) => fs.readFileSync(path.join(dir, file), 'utf-8'))
  const names = sources.flatMap((source) => [...source.matchAll(/^export\s+(?:async\s+)?(?:function|const)\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]))
  const bodies = sources.map((source) => source.replace(/^\s*\/\/.*\n/gm, '').replace(/^export\s+/gm, ''))
  return `var __tylixRules = (function () {\n${bodies.join('\n')}\nreturn { ${names.join(', ')} };\n})();`
})()

const posixPath = (p) => String(p).split('\\').join('/')

// href() and route IDs in navigation (runtime/routes.js), without its
// comment lines: every page loads it (the router's size budget).
const ROUTES_SOURCE = fs
  .readFileSync(path.join(__dirname, 'runtime', 'routes.js'), 'utf-8')
  .replace(/^\s*\/\/.*\n/gm, '')
  .replace(/export\s+/g, '')

// @tylix/router's search rules, for pages with a `search` section: in the
// page's own script (only pages that use it pay for it), once per window.
const SEARCH_SOURCE = (() => {
  const source = fs.readFileSync(fileURLToPath(import.meta.resolve('@tylix/router/search')), 'utf-8')
  const body = source.replace(/^\s*\/\/.*\n/gm, '').replace(/^export\s+/gm, '')
  return `var __tylixSearch = typeof __tylixSearch !== "undefined" ? __tylixSearch : (function () {\n${body}\nreturn { normalizeSearchRules: normalizeSearchRules, parseSearch: parseSearch, serializeSearch: serializeSearch };\n})();`
})()

// sanitizeHtml() and trusted(), for pages that call them (in the page's own
// script too) and shared components that do (in the app file). An app/useApi
// helper of the same name is the one that counts.
const HTML_SOURCE = (() => {
  const source = fs.readFileSync(fileURLToPath(import.meta.resolve('@tylix/shared/html')), 'utf-8')
  const body = source.replace(/^\s*\/\/.*\n/gm, '').replace(/^export\s+/gm, '')
  return `var __tylixHtml = typeof __tylixHtml !== "undefined" ? __tylixHtml : (function () {\n${body}\nreturn { sanitizeHtml: sanitizeHtml, trusted: trusted };\n})();
if (typeof sanitizeHtml === "undefined") window.sanitizeHtml = __tylixHtml.sanitizeHtml;
if (typeof trusted === "undefined") window.trusted = __tylixHtml.trusted;`
})()
const USES_HTML = /\b(?:sanitizeHtml|trusted)\s*\(/
const htmlSource = (...code) => (code.some((c) => USES_HTML.test(c)) ? `\n${HTML_SOURCE}` : '')

// Mounting and swapping pages (runtime/page.js), without its comment
// lines, as routes.js: every page loads it (the router's size budget).
const PAGE_SOURCE = fs
  .readFileSync(path.join(__dirname, 'runtime', 'page.js'), 'utf-8')
  .replace(/^\s*\/\/.*\n/gm, '')
  .replace(/export\s+/g, '')

// Client navigation: one engine per runtime file (navigation.engine). The
// classic one is T2's; the router one is @tylix/router/native, in a scope
// of its own, plus the file that renders .tyx pages for it.
const NAVIGATION_SOURCES = {
  classic: fs.readFileSync(path.join(__dirname, 'runtime', 'navigationClassic.js'), 'utf-8').replace(/export\s+/g, ''),
  router: `var __tylixRouterNative = (function () {
${fs.readFileSync(fileURLToPath(import.meta.resolve('@tylix/router/native')), 'utf-8').replace(/^export\s+/gm, '')}
return { createNavigator: createNavigator, NAVIGATION_STATUSES: NAVIGATION_STATUSES };
})();

${fs.readFileSync(path.join(__dirname, 'runtime', 'navigationRouter.js'), 'utf-8').replace(/export\s+/g, '')}`,
}
export const NAVIGATION_ENGINES = Object.keys(NAVIGATION_SOURCES)

// Attaches a class's module-level helpers (see withHelpers) to a fresh
// instance, so templates can call them: a bare `formatPrice(x)` in a
// template compiles to `instance.formatPrice(x)`.
//
// It also reports the instance to the devtools hook when one is
// installed (see runtime/devtoolsHook.js); __tylixAttach tells it which
// DOM node the instance rendered.
const EXPOSE_HELPERS_SOURCE = `
var __tylixRuntime = { effect: effect, untracked: untracked, toRaw: toRaw };
function __tylixHook() {
  return typeof window !== "undefined" ? window.__TYLIX_DEVTOOLS_HOOK__ : undefined;
}
function __tylixExpose(instance, cls, meta) {
  var helpers = cls && cls.__helpers;
  if (helpers) {
    for (var key of Object.keys(helpers)) instance[key] = helpers[key];
  }
  // can(), cannot(), canAny(), hasRole() for templates (runtime/permissions.js),
  // unless the class defines a member with that name itself.
  if (typeof __tylixPermissionHelpers !== "undefined") {
    for (var name of Object.keys(__tylixPermissionHelpers)) {
      if (!(name in instance)) instance[name] = __tylixPermissionHelpers[name];
    }
  }
  // t(), setLocale(), getLocale() for templates (runtime/i18n.js), the same way.
  if (typeof __tylixI18nHelpers !== "undefined") {
    for (var helper of Object.keys(__tylixI18nHelpers)) {
      if (!(helper in instance)) instance[helper] = __tylixI18nHelpers[helper];
    }
  }
  // router, with the router navigation engine (runtime/navigationRouter.js).
  if (typeof __tylixRouterHelpers !== "undefined" && !("router" in instance)) {
    instance.router = __tylixRouterHelpers.router;
  }
  // href() (runtime/routes.js), unless the class has its own href.
  if (typeof __tylixHref !== "undefined" && !("href" in instance)) {
    instance.href = __tylixHref;
  }
  // sanitizeHtml() and trusted(), in the script of a page or the app file
  // of a component that calls them.
  if (typeof __tylixHtml !== "undefined") {
    if (!("sanitizeHtml" in instance)) instance.sanitizeHtml = sanitizeHtml;
    if (!("trusted" in instance)) instance.trusted = trusted;
  }
  var hook = __tylixHook();
  if (hook && hook.register) {
    try { hook.register(instance, meta || { kind: "component", name: cls && cls.name }, __tylixRuntime); } catch (e) {}
  }
  return instance;
}
function __tylixAttach(instance, node) {
  var hook = __tylixHook();
  if (hook && hook.attach) {
    try { hook.attach(instance, node); } catch (e) {}
  }
}`

// Everything every page runs before its own code, in order, for each
// navigation engine.
const runtimeCode = (engine) => [
  RUNTIME_SOURCE,
  I18N_SOURCE,
  VALIDATION_SOURCE,
  EXPOSE_HELPERS_SOURCE,
  CAPABILITY_SOURCE,
  TYPED_SOURCE,
  HYDRATE_SOURCE,
  LOADING_INDICATOR_SOURCE,
  USE_API_SOURCE,
  NOT_FOUND_SOURCE,
  PERMISSIONS_SOURCE,
  USE_CHANNEL_SOURCE,
  ROUTES_SOURCE,
  PAGE_SOURCE,
  NAVIGATION_SOURCES[engine],
].join('\n\n')
const RUNTIMES = Object.fromEntries(
  NAVIGATION_ENGINES.map((engine) => {
    const code = runtimeCode(engine)
    return [engine, { code, hash: crypto.createHash('sha256').update(code).digest('hex').slice(0, 12) }]
  }),
)
// The inline runtime (a page without shared assets never navigates).
const RUNTIME_CODE = RUNTIMES.classic.code

function runtimeFor(engine) {
  const runtime = RUNTIMES[engine ?? 'router']
  if (!runtime) throw new Error(`navigation.engine must be ${NAVIGATION_ENGINES.map((e) => `"${e}"`).join(' or ')}, got ${JSON.stringify(engine)}`)
  return runtime
}

// The app's translations, set up before any page code runs.
function i18nSetup(i18n) {
  if (!i18n || !Array.isArray(i18n.locales) || i18n.locales.length === 0) return ''
  const config = { default: i18n.default ?? i18n.locales[0], locales: i18n.locales, messages: i18n.messages ?? {}, warn: i18n.warn === true }
  if (i18n.prefix === 'all' || i18n.prefix === 'except-default') config.prefix = i18n.prefix
  return `__tylixI18nSetup(${JSON.stringify(config).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')});`
}

// The app's pages, set up before any page code runs (runtime/routes.js).
// Only what href() needs: the route ID, the path and the search rules.
function routesSetup(routes) {
  if (!Array.isArray(routes) || routes.length === 0) return ''
  const seen = new Set()
  const list = []
  for (const r of routes) {
    if (!r || typeof r.id !== 'string' || typeof r.path !== 'string' || r.alias || seen.has(r.id)) continue
    seen.add(r.id)
    list.push(r.search ? { id: r.id, path: r.path, search: r.search } : { id: r.id, path: r.path })
  }
  return `__tylixRoutesSetup(${JSON.stringify(list).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')});`
}

// An app with translations: <html> lists its locales, default first, for
// the server render to pick the visitor's before the head goes out
// (ssr/renderOnServer.js), and has the default as its lang unless the
// shell (app/index.html) sets one. The browser sets lang itself.
function withLocales(shell, i18n) {
  if (!i18n || !Array.isArray(i18n.locales) || i18n.locales.length === 0) return shell
  const fallback = i18n.default ?? i18n.locales[0]
  const locales = [fallback, ...i18n.locales.filter((l) => l !== fallback)].filter((l) => /^[A-Za-z0-9-]{1,35}$/.test(l))
  return shell.replace(/<html(?=[\s>])[^>]*>/i, (tag) => {
    if (/\sdata-tylix-locales\s*=/i.test(tag)) return tag
    const lang = /\slang\s*=/i.test(tag) ? '' : ` lang="${fallback}"`
    // i18n.prefix: the locale comes from the URL (/fr/about).
    const prefix = i18n.prefix === 'all' || i18n.prefix === 'except-default' ? ` data-tylix-locale-prefix="${i18n.prefix}"` : ''
    return tag.replace(/^<html/i, `<html${lang} data-tylix-locales="${locales.join(' ')}"${prefix}`)
  })
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

const capabilityCache = new Map() // `${dir}|not=${mode}` -> { signature, code }

async function loadCapabilityDefinitions(capabilitiesDir, language) {
  const exists = await fs.promises
    .access(capabilitiesDir)
    .then(() => true)
    .catch(() => false)
  if (!exists) return ''

  const files = (await fs.promises.readdir(capabilitiesDir)).filter((f) =>
    f.endsWith('.tyx'),
  )
  if (files.length === 0) return ''

  const stats = await Promise.all(
    files.map((f) => fs.promises.stat(path.join(capabilitiesDir, f))),
  )
  const signature = files
    .map((f, i) => `${f}:${stats[i].mtimeMs}`)
    .sort()
    .join('|')

  // The same directory compiles differently under different language
  // options, so the options are part of the cache key.
  const cacheKey = `${capabilitiesDir}|not=${language.not}`
  const cached = capabilityCache.get(cacheKey)
  if (cached && cached.signature === signature) {
    return cached.code
  }

  const definitions = (
    await Promise.all(
      files.map(async (file) => {
        const source = await fs.promises.readFile(
          path.join(capabilitiesDir, file),
          'utf-8',
        )
        try {
          const capabilityNode = new Parser(
            new Lexer(source).tokenize(),
            language,
          ).parseCapability()
          return generateCapability(capabilityNode)
        } catch (err) {
          err.message = `In app/capabilities/${file}: ${err.message}`
          throw err
        }
      }),
    )
  ).join('\n\n')

  capabilityCache.set(cacheKey, { signature, code: definitions })
  return definitions
}

const headCache = new Map() // headFile -> { mtimeMs, html }

// Optional project file (app/head.html) whose contents are dropped into
// <head> on every page: extra <script>, <meta> or <link> tags. A missing
// file means no extra tags. Cached by modified time so production does not
// re-read it on every request, while dev edits show up on the next reload.
async function loadHeadTags(headFile) {
  let stat
  try {
    stat = await fs.promises.stat(headFile)
  } catch {
    return ''
  }
  if (!stat.isFile()) return ''

  const cached = headCache.get(headFile)
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.html

  const html = await fs.promises.readFile(headFile, 'utf-8')
  headCache.set(headFile, { mtimeMs: stat.mtimeMs, html })
  return html
}

// The HTML document around every page. This is what renders when the
// project has no app/index.html. A project file replaces it entirely and
// uses the same three placeholders.
const DEFAULT_SHELL = `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>%tylix.title%</title>
  <link rel="icon" type="image/png" href="/favicon.png">
  %tylix.head%
</head>
<body>
  %tylix.body%
</body>
</html>`

const REQUIRED_PLACEHOLDERS = ['%tylix.head%', '%tylix.body%']

const shellCache = new Map() // shellFile -> { mtimeMs, html }

// Optional project file (app/index.html): the full HTML document, with
// its own DOCTYPE, <head> and <body>. It must contain %tylix.head% and
// %tylix.body%; %tylix.title% is optional. Cached by modified time like
// head.html. A missing file means the built-in shell above.
async function loadShell(shellFile) {
  let stat
  try {
    stat = await fs.promises.stat(shellFile)
  } catch {
    return DEFAULT_SHELL
  }
  if (!stat.isFile()) return DEFAULT_SHELL

  const cached = shellCache.get(shellFile)
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.html

  const html = await fs.promises.readFile(shellFile, 'utf-8')
  const missing = REQUIRED_PLACEHOLDERS.filter((p) => !html.includes(p))
  if (missing.length > 0) {
    throw new Error(
      `app/index.html is missing ${missing.join(' and ')}. ` +
        'Put %tylix.head% inside <head> and %tylix.body% inside <body>.',
    )
  }

  shellCache.set(shellFile, { mtimeMs: stat.mtimeMs, html })
  return html
}

const loadingCache = new Map() // loadingFile -> { mtimeMs, source }

// Optional project file (app/loading.tyx): the loading indicator, written
// like a layout (<script> and <template>). A missing file returns null and
// the built-in top bar is used instead. Cached by modified time like
// head.html and index.html.
// app/loading.tyx, or a page folder's _loading.tyx, for messages.
function loadingLabel(loadingFile) {
  const parts = loadingFile.split(/[\\/]+/)
  const at = parts.lastIndexOf('app')
  return at === -1 ? parts[parts.length - 1] : parts.slice(at).join('/')
}

async function loadLoadingPage(loadingFile) {
  let stat
  try {
    stat = await fs.promises.stat(loadingFile)
  } catch {
    return null
  }
  if (!stat.isFile()) return null

  const cached = loadingCache.get(loadingFile)
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.source

  const source = await fs.promises.readFile(loadingFile, 'utf-8')
  loadingCache.set(loadingFile, { mtimeMs: stat.mtimeMs, source })
  return source
}

const EMPTY_PAGE = {
  props: [],
  state: [],
  computed: [],
  actions: [],
  uses: [],
  helpers: [],
}

// Turns a registry key (a tag name such as "AdminCard" or "my-card")
// into a class name that is always a valid, unique identifier. The
// index guarantees uniqueness even if two sanitized names coincide,
// and the prefix keeps a component called Map or Error from shadowing
// the global of the same name inside the shared inline script.
function childClassName(name, index) {
  return `__C${index}_${String(name).replace(/[^A-Za-z0-9_$]/g, '_')}`
}

// Module-level declarations of a page or component (`function`,
// `const`, `let`, `class`, `enum`; `type`/`interface` are erased) are
// emitted in a function scope of their own around that class, so two
// components can both define a helper with the same name. The names are
// stored on the class (`__helpers`) and attached to every instance by
// __tylixExpose, which is how templates reach them. With no runtime
// helpers the class source is returned untouched.
function withHelpers(classSource, className, helpers) {
  const source = (helpers ?? [])
    .map((h) => generateStatement(h, false))
    .filter((s) => s.trim().length > 0)
    .join('\n')
  if (source.length === 0) return classSource

  const exposed = helpers
    .flatMap(declaredNames)
    .map((n) => `${JSON.stringify(n)}: ${n}`)
    .join(', ')
  return `const ${className} = (() => {
${source}
const __Class = ${classSource};
__Class.__helpers = { ${exposed} };
return __Class;
})();`
}

// `fallbackClassName` ALWAYS decides the class name -- for native
// `component Card` files too -- so two files that both declare Card
// can live in one page.
// Every page compiles every component in the app (and the layout), and the
// result only depends on these three inputs, so it is kept. A 120-page app
// recompiled ~60 components per request before. Errors are not cached.
const compiledComponents = new Map()
const MAX_COMPILED = 2000

// `unit` (dev only): the name source markers give it (codegen/sourceMarkers.js).
// The route rules (`form … from`) can be large: the key names them by an id.
const ruleIds = new WeakMap()
let nextRuleId = 1
function languageKey(language) {
  const rules = language.routeRules
  if (!rules || typeof rules !== 'object') return JSON.stringify(language)
  if (!ruleIds.has(rules)) ruleIds.set(rules, nextRuleId++)
  return JSON.stringify({ ...language, routeRules: `#${ruleIds.get(rules)}` })
}

function compileComponentSource(source, fallbackClassName, language, unit = null) {
  const key = `${fallbackClassName}\0${languageKey(language)}\0${unit ?? ''}\0${source}`
  const hit = compiledComponents.get(key)
  if (hit) return hit
  const compiled = compileComponentSourceUncached(source, fallbackClassName, language, unit)
  if (compiledComponents.size >= MAX_COMPILED) {
    compiledComponents.delete(compiledComponents.keys().next().value)
  }
  compiledComponents.set(key, Object.freeze(compiled))
  return compiled
}

function compileComponentSourceUncached(source, fallbackClassName, language, unit) {
  const isNativeComponent = /^\s*component\s+\w+/.test(source)

  if (isNativeComponent) {
    const parsed = parseComponentFile(source)
    const lines = unit ? { script: lineOfOffset(source, parsed.scriptOffset), template: lineOfOffset(source, parsed.templateOffset) } : {}
    return withSourceMarkers(unit, lines, () => compileNativeComponent(source, parsed, fallbackClassName, language))
  }
  return compileLegacyComponent(source, fallbackClassName, language)
}

function compileNativeComponent(source, { script, template, style, styleMode }, fallbackClassName, language) {
  {
    const pageNode = substituteCapabilityRefs(
      script.trim().length > 0
        ? new Parser(new Lexer(script).tokenize(), language).parse()
        : EMPTY_PAGE,
    )
    const required = (pageNode.load ?? []).find((l) => l.required)
    if (required) {
      throw new Error(
        `load ${required.name} (line ${required.line}): "required" is for a page's own loads, which decide the page's answer. In a component, check ${required.name}.error or ${required.name}.status.`,
      )
    }

    if ((pageNode.search ?? []).length) {
      const first = pageNode.search[0]
      throw new Error(
        `search ${first.name} (line ${first.line}): a component has no search section. Read the page's search values in the page and pass them as props.`,
      )
    }

    const declared = /^\s*component\s+(\w+)/.exec(source)
    const classSource = withHelpers(
      generatePage(pageNode, fallbackClassName, 'client', declared ? declared[1] : fallbackClassName),
      fallbackClassName,
      pageNode.helpers,
    )
    const scoped = applyStyleMode(parseTemplate(template, language), style ?? '', styleMode, source)
    const { code, rootVar } = generateTemplate(scoped.nodes, { actions: actionNamesOf(pageNode) })

    return { classSource, code, rootVar, className: fallbackClassName, style: scoped.style }
  }
}

// An action given to a component by name keeps its `this` (generateTemplate).
const actionNamesOf = (pageNode) => (pageNode.actions ?? []).map((a) => a.name)

function compileLegacyComponent(source, fallbackClassName, language) {
  const { script, template } = parseComponent(source)

  const pageNode = substituteCapabilityRefs(
    script.trim().length > 0
      ? new Parser(new Lexer(script).tokenize(), language).parse()
      : EMPTY_PAGE,
  )

  const classSource = withHelpers(
    generatePage(pageNode, fallbackClassName),
    fallbackClassName,
    pageNode.helpers,
  )
  const templateNodes = parseTemplate(template, language)
  const { code, rootVar } = generateTemplate(templateNodes, { actions: actionNamesOf(pageNode) })

  return { classSource, code, rootVar, className: fallbackClassName }
}

// Generated script segments known to parse (see the check at the end of
// renderPageDocument).
const parsedSegments = new Set()
const MAX_PARSED_SEGMENTS = 500

function applyLineOffset(err, offset) {
  const match = /at line (\d+)/.exec(err.message)
  if (match) {
    const originalLine = Number(match[1])
    const correctedLine = originalLine + offset - 1
    err.message = err.message.replace(
      `at line ${originalLine}`,
      `at line ${correctedLine}`,
    )
    err.line = correctedLine
  }
  return err
}

function parseScriptWithLineOffset(script, offset, language) {
  try {
    return new Parser(new Lexer(script).tokenize(), language).parse()
  } catch (err) {
    throw applyLineOffset(err, offset)
  }
}

// `style scoped`: the template's elements carry the file's attribute and
// the CSS only matches them (codegen/scopeStyle.js). A style that is
// empty scopes nothing, so the markup stays as it was.
function applyStyleMode(nodes, style, styleMode, source) {
  if (styleMode !== 'scoped' || style.trim().length === 0) return { nodes, style }
  const attribute = scopeAttribute(source)
  return { nodes: scopeTemplate(nodes, attribute), style: scopeCss(style, attribute) }
}

function parseTemplateWithLineOffset(template, offset, language) {
  try {
    return parseTemplate(template, language)
  } catch (err) {
    throw applyLineOffset(err, offset)
  }
}

// Where a precompiled page's props go. `tylix build` renders each page
// with this in place of the props and records where it is (see
// renderPageBundleEntry); a server then puts serializeProps(props) there.
// It is a valid JavaScript expression on its own, so the file is also a
// working page with no props.
export const PROPS_SLOT = '/*__TYLIX_PROPS__*/{}'

// "</script" anywhere in an inline script (a <pre> sample, a route prop, a
// string) would end the script element early, and "<!--" can start an
// HTML comment inside it. Both replacements mean the same thing to the JS
// engine.
function escapeInlineScript(code) {
  return code.replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--')
}

// A page's props as the document embeds them: JSON in
// <script type="application/json" id="tylix-props">, with every "<" as
// \u003c so no value can end the element ("</script") or open a comment
// ("<!--"). Filling a bundle entry's slot with this gives exactly the
// document renderPageDocument() makes for the same props. The Rust and Go
// servers write the same bytes (contract/http).
export function serializeProps(props = {}) {
  if (props === null || typeof props !== 'object' || Array.isArray(props)) {
    throw new TypeError('Page props must be a plain object')
  }
  return JSON.stringify(props).replace(/</g, '\\u003c')
}

// The SHA-256 of each inline script the browser runs in `html` (not
// <script src> and not JSON blocks), as CSP sources: 'sha256-...'. A
// strict Content-Security-Policy lists them instead of 'unsafe-inline'.
const INLINE_SCRIPT = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
export function inlineScriptHashes(html) {
  const hashes = new Set()
  // A script inside an HTML comment is hashed too: harmless, and a
  // comment can't be told apart from a script's own "<!--" text here.
  for (const m of String(html).matchAll(INLINE_SCRIPT)) {
    const attrs = m[1]
    if (/\ssrc\s*=/i.test(attrs)) continue
    const type = /\stype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1]?.toLowerCase()
    if (type && type !== 'text/javascript' && type !== 'module' && type !== 'application/javascript') continue
    hashes.add(`'sha256-${crypto.createHash('sha256').update(m[2], 'utf8').digest('base64')}'`)
  }
  return [...hashes].sort()
}

// The whole page as HTML, with `props` embedded.
export async function renderPageDocument(source, childComponents = {}, options = {}) {
  const props = options.props ?? {}
  const { html } = await renderDocument(source, childComponents, options, serializeProps(props))
  return html
}

// renderPageDocument with the parts a server needs besides the HTML:
// `page`, the page's own script file when `assets` is set (serve it under
// assetsPath, like the shared files), and `scripts`, the CSP hashes of the
// inline scripts left in the document (inlineScriptHashes).
export async function renderPageDocumentParts(source, childComponents = {}, options = {}) {
  const props = options.props ?? {}
  const { html, page, scripts } = await renderDocument(source, childComponents, options, serializeProps(props))
  return { html, page, scripts }
}

// The page for a precompiled bundle: `html` contains PROPS_SLOT once, at
// the UTF-16 index `slot`, where the props go (inside the props JSON
// block). With `assets`, `page` is the page's own script file
// ({ file, hash, code }, served under assetsPath like the shared ones),
// else null (the script is inline). `scripts` are the CSP hashes of the
// inline scripts left (inlineScriptHashes). Only that occurrence is the
// slot: a page that shows the text itself (a code sample, say) keeps its
// own copy. Takes the same options as renderPageDocument except `props`.
export async function renderPageBundleEntry(source, childComponents = {}, options = {}) {
  return renderDocument(source, childComponents, options, PROPS_SLOT)
}

async function renderDocument(
  source,
  childComponents = {},
  {
    layout = null,
    apiHelpers = '',
    channelsPort = null,
    // Stylesheets to link in <head>, in order. createApp passes the ones
    // that actually exist in public/. The default keeps older callers
    // working exactly as before.
    stylesheets = ['/tailwind.css'],
    capabilitiesDir = path.join(process.cwd(), 'app', 'capabilities'),
    // Optional file of extra <head> tags (scripts, meta, links).
    headFile = path.join(process.cwd(), 'app', 'head.html'),
    // Optional full HTML document that wraps every page.
    shellFile = path.join(process.cwd(), 'app', 'index.html'),
    // Optional loading indicator page, mounted before the page renders.
    loadingFile = path.join(process.cwd(), 'app', 'loading.tyx'),
    // Compiler language switches, e.g. { not: 'loose' }. Omitted means
    // legacy behaviour, so existing callers compile unchanged.
    language: languageOption = {},
    // false turns off the built-in top loading bar. A project loading page
    // (app/loading.tyx) also replaces it.
    loadingBar = true,
    // true when the app has roles and permissions (app/permissions), so a
    // page's `permissions` block is enforced. Otherwise it is a no-op.
    permissionsEnforced = false,
    // Extra tags for <head> from the server (the PWA manifest and worker
    // registration), before the project's own head.html.
    extraHead = '',
    // The full-page loading screen shown until the page first renders
    // (see loadingScreen.js). false turns it off.
    loadingScreen = true,
    // The shared runtime and app files from renderSharedAssets(). Without
    // them the page is one inline script with everything in it.
    assets = null,
    assetsPath = ASSETS_PATH,
    // true: links to other pages of the app swap the page without a reload
    // (runtime/page.js). Needs `assets`; ignored without them.
    navigation = false,
    // true: that swap runs in a View Transition (where the browser has
    // them, and not with reduced motion).
    viewTransitions = false,
    // Client navigation fetches pages before the click: 'viewport' (links
    // in view, and on hover) or 'hover'.
    prefetch = 'viewport',
    // Dev only: `/*@Unit:line*/` comments in the generated code, so the
    // dev server can turn a browser stack frame into a .tyx line
    // (codegen/sourceMarkers.js).
    sourceMarkers = false,
    // Translations (runtime/i18n.js): { default, locales, messages:
    // { en: { "posts.title": "Posts", ... } }, warn }. With `assets` the
    // messages are in the app file instead (renderSharedAssets' `i18n`);
    // either way <html> gets the locales (withLocales).
    i18n = null,
    // The app's pages for href() and route IDs in navigation
    // (runtime/routes.js): [{ id, path, search }]. With `assets` they are
    // in the app file instead (renderSharedAssets' `routes`).
    routes = null,
    // Permissions the page needs besides its own `permissions` block: the
    // route table's (router.routes, a group's or the route's own).
    permissions: extraPermissions = [],
    // The page's route for the devtools: { id, path, layouts } (the CLI's
    // route table, contract/router/manifest.md).
    route = null,
  } = {},
  // The page's props as their JSON block text: serializeProps(), or
  // PROPS_SLOT.
  propsCode = '{}',
) {
  // createApp already has a variable called `language` that holds
  // 'typescript' | 'javascript'. Passing that here would silently fall
  // back to the defaults, so refuse it loudly instead.
  if (languageOption !== null && typeof languageOption !== 'object') {
    throw new Error(
      `renderPageDocument: the "language" option must be an object like { not: 'loose' }, got ${typeof languageOption} "${languageOption}". ` +
        'The project language ("typescript"/"javascript") is a different setting.',
    )
  }
  const language = normalizeLanguageOptions(languageOption ?? {})

  const {
    pageName,
    script,
    template,
    style: rawStyle,
    styleMode,
    scriptStartLine,
    templateStartLine,
    head: headSection,
  } = parsePageFile(source)

  const pageNode = substituteCapabilityRefs(
    script.trim().length > 0
      ? parseScriptWithLineOffset(script, scriptStartLine, language)
      : EMPTY_PAGE,
  )
  // Search rule problems name the file's line (codegen/searchRules.js).
  for (const entry of pageNode.search ?? []) entry.line += scriptStartLine - 1

  const markerLines = { script: scriptStartLine, template: templateStartLine }
  const classSource = withSourceMarkers(sourceMarkers ? pageName : null, markerLines, () =>
    withHelpers(generatePage(pageNode, pageName), pageName, pageNode.helpers),
  )

  const { nodes: templateNodes, style } = applyStyleMode(
    parseTemplateWithLineOffset(template, templateStartLine, language),
    rawStyle,
    styleMode,
    source,
  )
  const { code, rootVar } = withSourceMarkers(sourceMarkers ? pageName : null, markerLines, () => generateTemplate(templateNodes, { actions: actionNamesOf(pageNode) }))

  // A title with {{ }} parts and the `head` section (codegen/generateHead.js).
  const dynamicTitle = isDynamicTitle(pageNode.title)
  const titleDef = dynamicTitle ? titleFunction(pageNode.title, scriptStartLine + pageNode.titleLine - 1) : 'null'
  let headNodes = null
  if (headSection && headSection.source) {
    headNodes = parseTemplateWithLineOffset(headSection.source, headSection.startLine, language)
    checkHeadNodes(headNodes)
  }
  const headDef = headNodes
    ? withSourceMarkers(sourceMarkers ? pageName : null, { script: scriptStartLine, template: headSection.startLine }, () => headFunction(headNodes))
    : 'null'
  const headRegion = dynamicTitle || headNodes ? `${HEAD_START}${headNodes ? staticHeadHtml(headNodes) : ''}${HEAD_END}` : ''

  const headTags = await loadHeadTags(headFile)
  const shell = withLocales(await loadShell(shellFile), i18n)

  // The loading page is compiled like a layout and mounted before the
  // page's own data requests start, so the very first request shows it.
  // It receives the shared loading state (see runtime/loadingIndicator.js)
  // as its "loading" prop. A failure while mounting it is logged and never
  // blocks the page.
  const loadingSource = await loadLoadingPage(loadingFile)
  let loadingClassSource = ''
  let loadingDef = 'null'
  let loadingCompiledStyle = ''
  if (loadingSource !== null) {
    let loadingCompiled
    try {
      loadingCompiled = compileComponentSource(
        loadingSource,
        '__Loading',
        language,
        sourceMarkers ? 'loading' : null,
      )
    } catch (err) {
      err.message = `In ${loadingLabel(loadingFile)}: ${err.message}`
      throw err
    }
    loadingClassSource = loadingCompiled.classSource
    loadingCompiledStyle = loadingCompiled.style ?? ''
    // The key tells pages with the same loading page apart from those with
    // another (runtime/page.js, __tylixShowLoading).
    const loadingKey = crypto.createHash('sha256').update(loadingSource).digest('hex').slice(0, 12)
    loadingDef = `{ key: "${loadingKey}", mount: function (document) {
    try {
      const loadingInstance = __tylixExpose(new ${loadingCompiled.className}({ loading: __tylixLoading }), ${loadingCompiled.className}, { kind: "loading", name: "Loading" });
      const node = (function (document, instance) {
${loadingCompiled.code}
        document.body.appendChild(${loadingCompiled.rootVar});
        return ${loadingCompiled.rootVar};
      })(document, loadingInstance);
      if (typeof loadingInstance.__onMount === "function") {
        Promise.resolve(loadingInstance.__onMount()).catch((err) => {
          console.error("loading page onMount failed:", err);
        });
      }
      return { instance: loadingInstance, node };
    } catch (err) {
      console.error("loading page failed:", err);
      return null;
    }
  } }`
  }

  // Each child is compiled exactly once, under a unique class name
  // derived from its registry key (the tag name the page uses), not
  // from whatever `component X` line the file declares.
  const childNames = Object.keys(childComponents)
  const compiledChildren = compileChildren(childComponents, childClassName, language, sourceMarkers)

  // With shared assets, a component whose source is the one in the app
  // file is already defined there; only the page's own (an explicit
  // import that differs) are emitted with the page.
  const ownChildren = childNames
    .map((name, i) => ({ name, compiled: compiledChildren[i] }))
    .filter(({ name }) => !assets || assets.components[name] !== childComponents[name])
  const childClassSources = ownChildren.map((c) => c.compiled.classSource).join('\n\n')
  const childRegistrations = registrationCode(ownChildren)

  // The layout, or nested layouts outermost first (contract/router/
  // README.md, "Layouts"): each a source, or { source, file } (file
  // relative to app/pages, for messages). One layout compiles as it always
  // did; nested ones become { key, layers } (runtime/page.js).
  let layoutClassSource = ''
  let layoutCompiledStyle = ''
  let layoutDef = 'null'
  const layoutList = (Array.isArray(layout) ? layout : layout === null || layout === undefined ? [] : [layout]).map((l) =>
    typeof l === 'string' ? { source: l, file: null } : { source: l.source, file: l.file ?? null },
  )
  if (layoutList.length) {
    const classSources = []
    const styles = []
    const defs = layoutList.map((entry, i) => {
      const inner = layoutList.length - 1 - i
      const className = layoutList.length === 1 ? '__Layout' : `__Layout${i}`
      // Source markers: "layout" is the nearest _layout.tyx, "layout.1"
      // the one it renders in, and so on (cli/src/server/devLocate.js).
      const unit = sourceMarkers ? (inner === 0 ? 'layout' : `layout.${inner}`) : null
      let compiled
      try {
        compiled = compileComponentSource(entry.source, className, language, unit)
      } catch (err) {
        err.message = `In ${entry.file ? posixPath(entry.file) : '_layout.tyx'}: ${err.message}`
        throw err
      }
      classSources.push(compiled.classSource)
      styles.push(compiled.style ?? '')
      // Two pages with the same layout source keep it mounted between them
      // when navigating.
      return `{
    key: ${JSON.stringify(shortHash(entry.source))},
    create() {
      return __tylixExpose(new ${compiled.className}(), ${compiled.className}, { kind: "layout", name: "Layout" });
    },
    render(document, instance, components) {
      return renderingAs(instance, () => {
${compiled.code}
      __tylixAttach(instance, ${compiled.rootVar});
      return ${compiled.rootVar};
      });
    },
  }`
    })
    layoutClassSource = classSources.join('\n\n')
    layoutCompiledStyle = styles.filter(Boolean).join('\n')
    layoutDef =
      defs.length === 1
        ? defs[0]
        : `{ key: ${JSON.stringify(shortHash(layoutList.map((l) => shortHash(l.source)).join(' ')))}, layers: [${defs.join(', ')}] }`
  }

  // Read by useChannel (runtime/useChannel.js): a tag, not an inline
  // script, so a strict CSP needs nothing for it.
  const channelsPortScript =
    channelsPort !== null
      ? `<meta name="tylix-channels-port" content="${escapeHtml(String(channelsPort))}">`
      : ''

  // The page's `permissions` block, checked once the page's needs are
  // ready and before anything renders.
  const requiredPermissions = [...new Set([...(pageNode.permissions ?? []).map((p) => p.name), ...(extraPermissions ?? [])])]

  // The page itself: its classes, then a description of it for
  // __tylixPage (runtime/page.js), which mounts it. Wrapped in a function
  // so a page script run during client navigation declares nothing global.
  const requiredLoads = (pageNode.load ?? []).some((l) => l.required)
  const pageBefore = `${requiredLoads ? HOLD_HEAD : ''}
${loadingClassSource || !loadingBar ? 'window.__TYLIX_CUSTOM_LOADING__ = true;' : ''}
${(pageNode.search ?? []).length ? SEARCH_SOURCE : ''}${htmlSource(code, classSource, childClassSources, layoutClassSource, loadingClassSource, childRegistrations, layoutDef, loadingDef)}
(function () {
${classSource}

${childClassSources}

${layoutClassSource}

${loadingClassSource}

__tylixPage({
  name: ${JSON.stringify(pageName)},
  route: ${route ? JSON.stringify({ id: route.id, path: route.path, layouts: route.layouts ?? [] }) : 'null'},
  navigation: ${assets !== null && navigation === true},
  viewTransitions: ${viewTransitions === true},${prefetch === 'hover' ? "\n  prefetch: 'hover'," : ''}
  permissions: ${JSON.stringify(requiredPermissions)},
  enforced: ${permissionsEnforced === true},
  layout: ${layoutDef},
  loading: ${loadingDef},
  title: ${titleDef},
  head: ${headDef},${requiredLoads ? '\n  required: true,' : ''}
  components(components) {
${childRegistrations}
  },
  render(document, instance, components) {
    return renderingAs(instance, () => {
${code}
    __tylixAttach(instance, ${rootVar});
    return ${rootVar};
    });
  },
  create() {
    return __tylixExpose(new ${pageName}(this.props || {}), ${pageName}, { kind: "page", name: ${JSON.stringify(pageName)} });
  },
});
})();
`

  // Inline: one script with everything. With assets, the runtime and the
  // app file are <script src> tags and only the page is inline.
  let capabilityDefinitions = ''
  let scriptBefore = pageBefore
  if (!assets) {
    capabilityDefinitions = await loadCapabilityDefinitions(capabilitiesDir, language)
    scriptBefore = `${requiredLoads ? HOLD_HEAD : ''}
${RUNTIME_CODE}

${i18nSetup(i18n)}

${routesSetup(routes)}

${capabilityDefinitions}

${apiHelpers}
${pageBefore}`
  }

  // The page's own style section, then each native component's (layout,
  // loading page and children), once each.
  const componentStyles = [layoutCompiledStyle, loadingCompiledStyle, ...compiledChildren.map((c) => c.style)]
    .filter((css) => css && css.trim().length > 0)
  const allStyles = [style, ...new Set(componentStyles)].filter((css) => css && css.trim().length > 0).join('\n\n')
  const styleTag = allStyles.length > 0 ? `<style data-tylix-style>\n${allStyles}\n</style>` : ''

  const styleLinks = stylesheets
    .map((href) => `<link rel="stylesheet" href="${href}">`)
    .join('\n  ')

  checkSegments([
    ...(assets ? [] : [
      { name: 'runtime', code: RUNTIME_CODE },
      { name: 'capability definitions', code: capabilityDefinitions },
      { name: 'app/useApi helpers', code: apiHelpers },
    ]),
    { name: 'page class', code: classSource },
    { name: 'child components', code: childClassSources },
    { name: 'layout', code: layoutClassSource },
    { name: 'loading page', code: loadingClassSource },
  ])

  // The page script no longer holds the props (they are in their own JSON
  // block), so it is the same for every request: a file of its own with
  // assets, or one inline script a CSP hash allows.
  const inlineScript = scriptBefore

  try {
    new Function(inlineScript)
  } catch (err) {
    const genErr = new Error(
      `Generated JavaScript failed to parse: ${err.message}`,
    )
    genErr.source = inlineScript
    throw genErr
  }

  // With assets the page script is a file (no escaping needed); inline it
  // is escaped AFTER the validation above, which must see the source.
  const pageFile = assets ? { file: `page.${shortHash(inlineScript)}.js`, hash: shortHash(inlineScript), code: inlineScript } : null
  // data-tylix-hold-head: the page holds its head back until its required
  // loads answer, so a server render knows before it reads the file.
  const pageTag = pageFile
    ? `<script src="${escapeHtml(assetsPath + pageFile.file)}" data-tylix-page${inlineScript.startsWith(HOLD_HEAD) ? ' data-tylix-hold-head' : ''}></script>`
    : `<script data-tylix-page>${escapeInlineScript(inlineScript)}</script>`

  const themeScript = `<script>
    (function () {
      var stored = localStorage.getItem("theme");
      var prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
      if (stored === "dark" || (!stored && prefersDark)) {
        document.documentElement.classList.add("dark");
      }
    })();
  </script>`

  const values = {
    title: escapeHtml(dynamicTitle ? titleFallback(pageNode.title, pageName) : pageNode.title ?? pageName),
    head: [headRegion, channelsPortScript, themeScript, styleLinks, extraHead, headTags, styleTag]
      .filter((part) => part && part.length > 0)
      .join('\n  '),
  }
  const assetTags = assets
    ? `<script src="${escapeHtml(assetsPath + assets.runtime.file)}" data-tylix-asset="runtime"></script>\n  ` +
      `<script src="${escapeHtml(assetsPath + assets.app.file)}" data-tylix-asset="app"></script>\n  `
    : ''
  // The props first (the page script reads them as it starts), then the
  // page. `slot` below is where the props text starts.
  const bodyBefore = `${loadingScreen ? loadingScreenHtml({ root: '#app' }) + '\n  ' : ''}<div id="app"></div>\n  ${assetTags}<script type="application/json" id="tylix-props">`
  values.body = `${bodyBefore}${propsCode}</script>\n  ${pageTag}`

  // One pass with a function replacer, so a "$&" or a placeholder-looking
  // string inside the generated script is never treated as a pattern or
  // substituted a second time.
  // HTML comments are left alone, so a note like "scripts go before
  // %tylix.head%" in app/index.html doesn't get a second copy of the head.
  //
  // `slot` is where the props start in the finished document.
  let html = ''
  let slot = -1
  let last = 0
  for (const match of shell.matchAll(/<!--[\s\S]*?-->|%tylix\.(title|head|body)%/g)) {
    html += shell.slice(last, match.index)
    const key = match[1]
    if (key === 'body') {
      if (slot !== -1) {
        throw new Error('app/index.html contains %tylix.body% more than once; a page can only be mounted once.')
      }
      slot = html.length + bodyBefore.length
    }
    html += key ? values[key] : match[0]
    last = match.index + match[0].length
  }
  html += shell.slice(last)
  return { html, slot, page: pageFile, scripts: inlineScriptHashes(html) }
}

function compileChildren(childComponents, className, language, markers = false) {
  if (Object.hasOwn(childComponents, 'Portal')) {
    throw new Error('A component is called Portal, which is the built-in <Portal to="...">: rename the component.')
  }
  return Object.keys(childComponents).map((name, i) => {
    try {
      return compileComponentSource(childComponents[name], className(name, i), language, markers ? name : null)
    } catch (err) {
      err.message = `In component <${name}>: ${err.message}`
      throw err
    }
  })
}

// `components[name] = { mount }` for each compiled component, run against
// the page's registry (`components` in scope).
function registrationCode(children) {
  return children
    .map(({ name, compiled }) => {
      const label = JSON.stringify(name)
      const { code: childCode, rootVar: childRootVar, className } = compiled
      return `  components[${label}] = {
    mount(document, props = {}) {
      const instance = __tylixExpose(new ${className}(props), ${className}, { kind: "component", name: ${label} });
      // Whatever rendered this component (an {{#if}} branch, an {{#each}}
      // row, the page) destroys it when it removes it: onDestroy, the
      // cleanup onMount returned, its computed values.
      onCleanup(() => destroyInstance(instance));
      // Components it mounts get it as their parent (provide / inject).
      const node = renderingAs(instance, () => (function (document, instance) {
${childCode}
        return ${childRootVar};
      })(document, instance));
      __tylixAttach(instance, node);
      // needs/prefetch first, then onMount, same order as pages.
      // Runs a microtask later, after the caller has attached the node,
      // and not at all if the component was removed before that.
      // A failure there goes to the {{#try}} block it is in, if any.
      const boundary = boundaryHere();
      Promise.resolve()
        .then(() => (!instance.__destroyed && typeof instance.__ready === "function" ? instance.__ready() : null))
        .catch((err) => failTo(boundary, err, "component ready failed (" + ${label} + "):"))
        .then(() => (!instance.__destroyed && !__tylixServer && typeof instance.__onMount === "function" ? instance.__onMount() : null))
        .then((cleanup) => keepMountCleanup(instance, cleanup))
        .catch((err) => failTo(boundary, err, "component onMount failed (" + ${label} + "):"));
      return { node, instance };
    },
  };`
    })
    .join('\n\n')
}

// Checks that each generated piece parses, naming the piece that doesn't.
function checkSegments(segments) {
  for (const segment of segments) {
    if (!segment.code || segment.code.trim().length === 0) continue
    // The runtime sources and most components are the same on every page;
    // parsing them once is enough.
    if (parsedSegments.has(segment.code)) continue
    try {
      new Function(segment.code)
      if (parsedSegments.size >= MAX_PARSED_SEGMENTS) parsedSegments.clear()
      parsedSegments.add(segment.code)
    } catch (err) {
      const genErr = new Error(
        `Generated JavaScript failed to parse in "${segment.name}": ${err.message}`,
      )
      genErr.source = segment.code
      throw genErr
    }
  }
}

function shortHash(text) {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 12)
}

// Shared component classes are named __S<index>_<name>; a page's own
// components __C<index>_<name>, so the two never collide.
function sharedClassName(name, index) {
  return `__S${index}_${String(name).replace(/[^A-Za-z0-9_$]/g, '_')}`
}

// The URL path the asset files are served under.
export const ASSETS_PATH = '/_tylix/assets/'

// The two files every page of an app loads, so a browser downloads them
// once and caches them for good (their names carry a hash of their
// contents):
//   runtime  the reactive runtime and the page runtime. It only changes
//            with the compiler.
//   app      the capabilities, the app/useApi helpers and every shared
//            component (`components`: usually app/pages/components and
//            what they import).
// Pass the result as renderPageDocument's `assets` option. A page whose
// own components differ from these gets its versions in its page script.
export async function renderSharedAssets({
  components = {},
  apiHelpers = '',
  // Translations, as renderPageDocument's `i18n`.
  i18n = null,
  // The app's pages, as renderPageDocument's `routes`.
  routes = null,
  capabilitiesDir = path.join(process.cwd(), 'app', 'capabilities'),
  language: languageOption = {},
  // Dev only: source markers, so the dev server can place browser errors.
  sourceMarkers = false,
  // navigation.engine: which client navigation the runtime file carries,
  // 'router' (@tylix/router/native, the default since 3.0) or 'classic'.
  navigationEngine = 'router',
} = {}) {
  const runtime = runtimeFor(navigationEngine)
  const language = normalizeLanguageOptions(languageOption ?? {})
  const capabilityDefinitions = await loadCapabilityDefinitions(capabilitiesDir, language)
  const names = Object.keys(components)
  const compiled = compileChildren(components, sharedClassName, language, sourceMarkers)
  const registrations = registrationCode(names.map((name, i) => ({ name, compiled: compiled[i] })))
  checkSegments([
    { name: 'runtime', code: runtime.code },
    { name: 'capability definitions', code: capabilityDefinitions },
    { name: 'app/useApi helpers', code: apiHelpers },
    ...compiled.map((c, i) => ({ name: `component <${names[i]}>`, code: c.classSource })),
  ])
  const appCode = `${i18nSetup(i18n)}

${routesSetup(routes)}

${capabilityDefinitions}

${apiHelpers}
${htmlSource(capabilityDefinitions, ...compiled.map((c) => c.classSource), registrations)}
${compiled.map((c) => c.classSource).join('\n\n')}

function __tylixSharedComponents(components) {
${registrations}
}
`
  try {
    new Function(appCode)
  } catch (err) {
    const genErr = new Error(`Generated JavaScript failed to parse in "app": ${err.message}`)
    genErr.source = appCode
    throw genErr
  }
  const appHash = shortHash(appCode)
  return {
    runtime: { file: `runtime.${runtime.hash}.js`, hash: runtime.hash, code: runtime.code },
    app: { file: `app.${appHash}.js`, hash: appHash, code: appCode },
    components: { ...components },
  }
}
