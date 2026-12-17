// Editor features for .tyx files that need nothing but text: where the
// cursor is, what to complete, what to show on hover, where a name is
// defined. Positions here are 0-based { line, character } like LSP.
//
// `doc` is the analysis of the open file (diagnoseTyx output plus its
// text); `project` describes the rest of the app:
//   { capabilities: Map<name, { file, text, symbols }>,
//     resolveImport(specifier) -> absolute .tyx path | null,
//     routes: [{ id, path, file }] (the app's pages, project.js) }

import { createMatcher } from '@tylix/router/match'

export const SECTION_KEYWORDS = {
  page: [
    'title', 'head', 'layout', 'props', 'state', 'load', 'computed', 'watch', 'provide', 'inject', 'form', 'action', 'onMount',
    'onDestroy', 'uses', 'needs', 'prefetch', 'background', 'permissions', 'meta', 'search',
    'template', 'style',
  ],
  component: ['props', 'state', 'load', 'computed', 'watch', 'provide', 'inject', 'form', 'action', 'onMount', 'onDestroy', 'template', 'style'],
  capability: ['state', 'action', 'init'],
}

const STATEMENT_KEYWORDS = [
  'const', 'let', 'if', 'else', 'for', 'in', 'of', 'from', 'to', 'repeat',
  'while', 'do', 'switch', 'case', 'default', 'break', 'continue', 'return',
  'async', 'await', 'try', 'catch', 'finally', 'throw', 'new', 'typeof',
  'instanceof', 'delete', 'void', 'function', 'this', 'true', 'false',
  'null', 'undefined',
]

const WORD_OPERATORS = ['and', 'or', 'not', 'is', 'has', 'exists', 'missing']

const TEMPLATE_GLOBALS = ['$event', 'props']

export const KEYWORD_DOCS = {
  and: '`a and b` — logical AND (same as `&&`).',
  or: '`a or b` — logical OR (same as `||`).',
  not: '`not x` — logical NOT (same as `!`). With `compiler: { not: "loose" }` the word binds looser than `is` / `has` / `exists`, so `not items has x` means `!(items has x)`.',
  is: '`a is b` — strict equality (`===`). `a is not b` is `!==`.',
  has: '`list has x` — membership: `list.includes(x)` for arrays and strings, `x in obj` for objects.',
  exists: '`x exists` — `x != null` (neither null nor undefined).',
  missing: '`x missing` — `x == null` (null or undefined).',
  repeat: '`repeat n { ... }` — run the block n times.',
  from: '`for i from 1 to 10 { ... }` — counting loop, both ends included.',
  to: '`for i from 1 to 10 { ... }` — counting loop, both ends included.',
  page: '`page Name` — a routed page. Sections: props, state, load, computed, watch, provide, inject, form, action, onMount, onDestroy, uses, needs, template, style…',
  component: '`component Name` — a reusable component. Sections: props, state, load, computed, watch, provide, inject, form, action, onMount, onDestroy, template, style.',
  capability: '`capability Name` — shared app state and actions, used from any page as `Name.member`. Sections: state, action, init.',
  props: 'Inputs passed by the parent: `name: Type` or `name?: Type`. Read them as `this.name`.',
  state: 'Reactive fields: `name: value` or `name(Type): value`. Assigning `this.name = …` re-renders. `draft: "" persist` keeps the value in localStorage across reloads (`persist session`: sessionStorage).',
  computed: 'Derived values, recomputed when the state they read changes: `name() { return … }`.',
  watch: 'Runs code when a value changes (not on the first render): `query(value, old) { … }` or a path, `Auth.user { … }`. Browser only; stops when the component is removed.',
  provide: 'Values for the components below this one (in its template and in what it renders in its slots): `tabs: this`. Read with `inject`; stays reactive.',
  title: 'The document title: `title "Dashboard"`, or with {{ }} parts that follow the page: `title "{{ post.data.title }} · Blog"` (set on the server too, with server rendering).',
  head: 'Tags for the document head, kept up to date: `<meta name="description" content="{{ post.data.excerpt }}">`, `<link rel="canonical" href="…">`, in {{#if}} / {{#each}} too. Only <meta> and <link>. With server rendering they are in the HTML (link previews, search engines).',
  load: 'Data from the API: `posts: GET "/api/posts"`, `post(Post): GET \`/api/posts/${this.id}\``. Gives `data`, `ok`, `status`, `error`, `loading` and `refresh()`. A page waits for it before it renders (on the server too); it loads again when what the URL reads changes. Options after the URL: `required` (on a page, a failed answer is the answer of the page: 404 shows the not-found page, and on the server any 4xx/5xx gives the error page of the app), `stream` (nothing waits for it; with server rendering the page goes out loading and the answer follows), `every 30s` (loads again while the page is up and the tab visible).',
  inject: 'A value provided by a component above this one: `tabs`, or `theme: "light"` with a default. Without a provider it is undefined (or the default).',
  form: '`form signup` — fields with their rules, one per line: `email: required, isEmail`, `age(number) = 18: min(13)`. Bind them (`bind:value="{{ signup.email }}"`), show `signup.errors.email`, check `signup.valid`, send with `signup.submit("/api/signup")` (a 422 puts the server\'s messages on the fields). Rules from @tylix/shared/validation, the same messages as the API. `form signup from POST /api/signup` takes the fields and rules from the route\'s validation (app/types/api.rules.json, written by tylix dev); `signup.submit()` then sends to it.',
  transition: '`transition:fade` (or `fly`, `scale`, `slide`) plays when the {{#if}} branch or {{#each}} row the element is in appears and goes away; `in:` / `out:` for one direction. Options: `transition:fly="{{ { y: 20, duration: 150 } }}"`. Any other name is your own function `(element, options) => keyframes` (hidden to shown); `const [send, receive] = crossfade()` moves an item between two lists by `key`. Not on the first render or with reduced motion.',
  animate: '`animate:flip` on an element of an {{#each}} row moves it smoothly to its new place when the list is reordered.',
  virtual: '`{{#each row in rows key row.id virtual 32}}` renders only the rows in view (each row exactly 32 px tall) inside a scrolling parent, with spacers for the rest. `virtual` alone measures each row as it renders, for rows of different heights.',
  action: 'Methods, callable from the template (`onclick="{{ save() }}"`) and from other actions as `this.save()`.',
  onMount: 'Runs in the browser after the page mounts: `onMount async { … }`. A function it returns runs when the component is removed.',
  onDestroy: 'Runs when the {{#if}} or {{#each}} that rendered this component removes it: stop timers, listeners and subscriptions here.',
  init: 'Runs once when the capability is first used: `init async { … }`.',
  uses: 'Capabilities this page uses.',
  needs: 'Capabilities that must be ready (their `init` finished) before the page renders.',
  bind: '`bind:value="{{ field }}"` keeps an input and a state field in sync (also `bind:checked`, and `bind:group` for radios and checkbox lists). `bind:this="{{ input }}"` puts the element itself (a component: its instance) in `input`, and null once it goes away.',
  use: '`use:tooltip="{{ text }}"` calls the action `tooltip(element, text)` once the element is on the page (browser only). It may return a cleanup, which runs when the element goes away and before it is called again with a new value.',
  key: '`{{#key post.id}}…{{/key}}` builds its content again whenever the expression becomes a different value (fresh state, intros play again). In `{{#each … key row.id}}` it names what identifies a row.',
  slot: '`<slot />` in a component renders the children the parent passed (`<Card>…</Card>`); `<slot name="footer">` takes children marked `slot="footer"`. Content inside `<slot>` is the fallback.',
  Portal: '`<Portal to="body">…</Portal>` puts its content at the end of another element (a selector, or an element: `to="{{ el }}"`), out of `overflow: hidden` and stacking contexts. The content still belongs here: it reads this state, and goes when the block around the tag removes it (after its leave animation). Built in the browser only; the server sends an empty marker.',
  crossfade: '`const [send, receive] = crossfade({ duration })`, then `out:send="{{ { key: t.id } }}"` and `in:receive="{{ { key: t.id } }}"`: an element leaving one list and one arriving in another with the same key move between their places.',
  persist: '`draft: "" persist` keeps a state field in localStorage across reloads; `persist session` uses sessionStorage. Saved as JSON under `tylix:Name.field` whenever it changes.',
  try: '`{{#try}}…{{#catch error, retry}}…{{/try}}` — when the content fails while it is built, later in an effect, or in a component\'s `needs`/`onMount`, it is removed and the catch content shows; `retry()` builds it again. Event handler errors are not caught.',
  snippet: '`{{#snippet row(user)}}…{{/snippet}}` — a piece of template with parameters, rendered with `{{@render row(u)}}` anywhere in the same block, below it or inside itself.',
  render: '`{{@render row(user)}}` — renders a `{{#snippet}}`. When an argument changes, the snippet updates in place.',
  await: '`{{#await promise}}pending{{#then value}}…{{#catch error}}…{{/await}}`, or `{{#await promise then value}}…{{/await}}`.',
  template: 'The markup. `{{ expr }}` inserts a value; `{{#if}}…{{#else}}…{{/if}}` and `{{#each item in items key item.id}}…{{/each}}` control it.',
  style: 'CSS for this file.',
}

// ---------------------------------------------------------------- text

export function offsetAt(text, { line, character }) {
  let offset = 0
  for (let l = 0; l < line; l++) {
    const next = text.indexOf('\n', offset)
    if (next === -1) return text.length
    offset = next + 1
  }
  return Math.min(text.length, offset + character)
}

export function positionAt(text, offset) {
  let line = 0
  let lineStart = 0
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line++
      lineStart = i + 1
    }
  }
  return { line, character: offset - lineStart }
}

const IDENT_CHAR = /[A-Za-z0-9_$]/

// The word under (or just before) the cursor, with what precedes it:
//   { word, start, end, qualifier }   qualifier: 'this' | 'Auth' | null
export function wordAt(text, offset) {
  let start = offset
  while (start > 0 && IDENT_CHAR.test(text[start - 1])) start--
  let end = offset
  while (end < text.length && IDENT_CHAR.test(text[end])) end++
  let qualifier = null
  if (text[start - 1] === '.') {
    let q = start - 1
    while (q > 0 && IDENT_CHAR.test(text[q - 1])) q--
    qualifier = text.slice(q, start - 1) || null
  }
  return { word: text.slice(start, end), start, end, qualifier }
}

// Where the cursor is:
//   { section: 'header' | 'script' | 'template' | 'style',
//     inExpression,      // inside {{ }} in the template
//     atLineStart,       // only whitespace before it on the line
//     indent,            // that whitespace's length
//     afterTagOpen }     // right after "<" in the template
export function contextAt(text, offset) {
  const before = text.slice(0, offset)
  const lineStart = before.lastIndexOf('\n') + 1
  const linePrefix = before.slice(lineStart)
  const atLineStart = /^[ \t]*[A-Za-z]*$/.test(linePrefix)
  const indent = linePrefix.length - linePrefix.trimStart().length

  const templateAt = lastLineMatch(before, /^template[ \t]*$/gm)
  const styleAt = lastLineMatch(before, /^style[ \t]*$/gm)
  let section = 'script'
  if (styleAt > -1 && styleAt > templateAt) section = 'style'
  else if (templateAt > -1) section = 'template'
  else if (!before.includes('\n')) section = 'header'

  let inExpression = false
  let afterTagOpen = false
  if (section === 'template') {
    const open = before.lastIndexOf('{{')
    inExpression = open > -1 && before.indexOf('}}', open) === -1
    afterTagOpen = !inExpression && /<[A-Za-z0-9-]*$/.test(linePrefix)
  }
  return { section, inExpression, atLineStart, indent, afterTagOpen }
}

function lastLineMatch(text, re) {
  let last = -1
  for (const m of text.matchAll(re)) last = m.index
  return last
}

// Loop variables of the {{#each}} blocks that are open at `offset`.
function eachVariablesAt(text, offset) {
  const names = []
  const re = /\{\{#each\s+(.+?)\s+(?:in|of)\s/g
  for (const m of text.slice(0, offset).matchAll(re)) {
    for (const n of m[1].match(/[A-Za-z_$][\w$]*/g) ?? []) names.push(n)
  }
  return names
}

// ----------------------------------------------------------- completion

// LSP CompletionItemKind numbers, so this file needs no LSP import.
const KIND = { Method: 2, Function: 3, Field: 5, Variable: 6, Class: 7, Module: 9, Property: 10, Keyword: 14, Snippet: 15, File: 17, Reference: 18 }

function memberItems(symbols) {
  const kindOf = { state: KIND.Field, computed: KIND.Property, action: KIND.Method, prop: KIND.Property, inject: KIND.Property, form: KIND.Variable, load: KIND.Variable }
  return symbols
    .filter((s) => kindOf[s.kind])
    .map((s) => ({
      label: s.name,
      kind: kindOf[s.kind],
      detail: `(${s.kind}) ${s.detail}`,
    }))
}

// signup. -> its fields, then what every form has (formOf in the runtime).
const FORM_MEMBER_DOCS = {
  errors: ['Property', 'Each field\'s message: once the visitor left the field or tried to submit, or from a 422.'],
  valid: ['Property', 'Every field passes its rules now.'],
  values: ['Property', 'The fields\' values, as a plain object.'],
  dirty: ['Property', 'A field differs from its starting value.'],
  touched: ['Property', 'Fields the visitor has left.'],
  submitting: ['Property', 'A submit is waiting for the server.'],
  submitted: ['Property', 'Submit was tried (every message shows).'],
  error: ['Property', 'A failure that isn\'t about one field.'],
  submit: ['Method', 'submit(url, options?) — checks the fields, then sends them with useApi (POST unless options.method). A form from a route: submit() or submit({ params: { id } }) sends to the route.'],
  reset: ['Method', 'Back to the starting values, without messages.'],
  validate: ['Method', 'Shows every message; true when all fields pass.'],
  setErrors: ['Method', 'setErrors({ field: message }) — your own messages on fields.'],
}
// posts. -> what every load entry has (loadOf in the runtime).
const LOAD_MEMBER_DOCS = {
  data: ['Property', 'The answer\'s JSON (on a failure, what the server sent, often null).'],
  ok: ['Property', 'The answer was a 2xx.'],
  status: ['Property', 'The HTTP status (0 when the server could not be reached, or nothing was loaded).'],
  error: ['Property', 'The failure\'s message, or null.'],
  loading: ['Property', 'A load is under way; data keeps the last answer meanwhile.'],
  refresh: ['Method', 'refresh() — loads the URL again; resolves when the answer is in.'],
}
function loadItems() {
  return Object.entries(LOAD_MEMBER_DOCS).map(([label, [kind, documentation]]) => ({ label, kind: KIND[kind], detail: `(load) ${label}`, documentation }))
}

function formItems(form) {
  return [
    ...(form.fields ?? []).map((f) => ({ label: f.name, kind: KIND.Field, detail: `(field) ${f.name}: ${f.type}` })),
    ...Object.entries(FORM_MEMBER_DOCS).map(([label, [kind, documentation]]) => ({ label, kind: KIND[kind], detail: `(form) ${label}`, documentation })),
  ]
}

function capabilityItems(project) {
  return [...(project?.capabilities?.keys() ?? [])].map((name) => ({
    label: name,
    kind: KIND.Module,
    detail: `capability ${name}`,
  }))
}

const BLOCK_SNIPPETS = [
  { label: '{{#if}}', insertText: '{{#if ${1:condition}}}\n\t$0\n{{/if}}', detail: 'if block' },
  { label: '{{#if}} … {{#else}}', insertText: '{{#if ${1:condition}}}\n\t$2\n{{#else}}\n\t$0\n{{/if}}', detail: 'if / else block' },
  { label: '{{#each}}', insertText: '{{#each ${1:item} in ${2:items}}}\n\t$0\n{{/each}}', detail: 'each block' },
  { label: '{{#await}}', insertText: '{{#await ${1:promise}}}\n\t${2:Loading…}\n{{#then ${3:value}}}\n\t$0\n{{#catch ${4:error}}}\n\t{{ ${4:error}.message }}\n{{/await}}', detail: 'await block' },
  { label: '{{@html}}', insertText: '{{@html ${1:content}}}', detail: 'trusted HTML' },
  { label: '{{#try}}', insertText: '{{#try}}\n\t$0\n{{#catch ${1:error}, ${2:retry}}}\n\t<p>{{ ${1:error}.message }}</p>\n{{/try}}', detail: 'error boundary' },
  { label: '{{#key}}', insertText: '{{#key ${1:value}}}\n\t$0\n{{/key}}', detail: 'rebuild the content when the value changes' },
  { label: '{{#snippet}}', insertText: '{{#snippet ${1:name}(${2:item})}}\n\t$0\n{{/snippet}}', detail: 'snippet: a piece of template to render' },
  { label: '{{@render}}', insertText: '{{@render ${1:name}(${2})}}', detail: 'render a snippet' },
]

// --------------------------------------------------------- route IDs
//
// A string that names a page: the first argument of href(), navigateTo()
// or router.navigate(), or a `to:` value. Returns { value, start, end }
// (offsets of the text between the quotes) when the cursor is inside one.
const ROUTE_STRING = /(?:\b(?:href|navigateTo|navigate)\s*\(\s*|\bto\s*:\s*)(["'`])([^"'`\n]*)$/
export function routeStringAt(text, offset) {
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1
  const m = ROUTE_STRING.exec(text.slice(lineStart, offset))
  if (!m) return null
  const start = offset - m[2].length
  let end = offset
  while (end < text.length && text[end] !== m[1] && text[end] !== '\n') end++
  return { value: text.slice(start, end), start, end }
}

function routeFor(value, routes) {
  if (value.startsWith('/')) {
    const pathname = value.split(/[?#]/)[0]
    return routes.find((r) => r.path === pathname) ?? createMatcher(routes.map((r) => ({ ...r, id: undefined }))).match(pathname)?.route ?? null
  }
  return routes.find((r) => r.id === value) ?? null
}

function routeItems(literal, text, routes) {
  const range = { start: positionAt(text, literal.start), end: positionAt(text, literal.end) }
  const byPath = literal.value.startsWith('/')
  return routes.map((r) => {
    const label = byPath ? r.path : r.id
    return {
      label,
      kind: KIND.Reference,
      detail: byPath ? r.id : r.path,
      documentation: r.relative ?? r.file,
      filterText: label,
      textEdit: { range, newText: label },
    }
  })
}

export function completions(doc, position, project, { trigger } = {}) {
  const text = doc.text
  const offset = offsetAt(text, position)
  const ctx = contextAt(text, offset)
  const { qualifier } = wordAt(text, offset)
  const symbols = doc.symbols ?? []

  if (ctx.section === 'style' || ctx.section === 'header') return []

  // href("posts.|"), navigateTo('/po|'): the app's route IDs or paths.
  const literal = routeStringAt(text, offset)
  if (literal) return routeItems(literal, text, project?.routes ?? [])
  // A quote opens a string: only a route string completes there.
  if (trigger === '"' || trigger === "'" || trigger === '`') return []

  // Something.member
  if (qualifier) {
    if (qualifier === 'this') return memberItems(symbols)
    const form = symbols.find((s) => s.kind === 'form' && s.name === qualifier)
    if (form) return formItems(form)
    if (symbols.some((s) => s.kind === 'load' && s.name === qualifier)) return loadItems()
    const cap = project?.capabilities?.get(qualifier)
    if (cap) return memberItems(cap.symbols)
    return []
  }

  if (ctx.section === 'template') {
    if (ctx.inExpression) {
      return [
        ...memberItems(symbols),
        ...eachVariablesAt(text, offset).map((n) => ({ label: n, kind: KIND.Variable, detail: '(each) loop variable' })),
        ...capabilityItems(project),
        ...TEMPLATE_GLOBALS.map((n) => ({ label: n, kind: KIND.Variable })),
        ...WORD_OPERATORS.map((n) => ({ label: n, kind: KIND.Keyword, documentation: KEYWORD_DOCS[n] })),
      ]
    }
    if (ctx.afterTagOpen) {
      return (doc.imports ?? []).flatMap((imp) =>
        imp.names.map((n) => ({
          label: n.local,
          kind: KIND.Class,
          detail: `component from "${imp.specifier}"`,
        })),
      )
    }
    return BLOCK_SNIPPETS.map((s) => ({ ...s, kind: KIND.Snippet, insertTextFormat: 2 }))
  }

  // script
  const items = []
  if (ctx.atLineStart && ctx.indent === 0) {
    for (const k of SECTION_KEYWORDS[doc.kind] ?? []) {
      items.push({ label: k, kind: KIND.Keyword, detail: 'section', documentation: KEYWORD_DOCS[k] })
    }
    return items
  }
  items.push(
    ...STATEMENT_KEYWORDS.map((k) => ({ label: k, kind: KIND.Keyword })),
    ...WORD_OPERATORS.map((k) => ({ label: k, kind: KIND.Keyword, documentation: KEYWORD_DOCS[k] })),
    ...capabilityItems(project),
  )
  return items
}

// --------------------------------------------------------------- hover

function symbolHover(sym, where) {
  return {
    contents: {
      kind: 'markdown',
      value: `\`\`\`tylix\n(${sym.kind}) ${sym.detail}\n\`\`\`${where ? `\n${where}` : ''}`,
    },
  }
}

export function hover(doc, position, project) {
  const text = doc.text
  const offset = offsetAt(text, position)

  const literal = routeStringAt(text, offset)
  if (literal && literal.value) {
    const route = routeFor(literal.value, project?.routes ?? [])
    const range = { start: positionAt(text, literal.start), end: positionAt(text, literal.end) }
    const value = route
      ? `**${route.id}** \`${route.path}\`\n\n${route.relative ?? route.file}`
      : `No page ${literal.value.startsWith('/') ? 'has the path' : 'has the route ID'} \`${literal.value}\`.`
    return { contents: { kind: 'markdown', value }, range }
  }

  const { word, start, end, qualifier } = wordAt(text, offset)
  if (!word) return null
  const range = { start: positionAt(text, start), end: positionAt(text, end) }

  if (qualifier && qualifier !== 'this') {
    const cap = project?.capabilities?.get(qualifier)
    const sym = cap?.symbols.find((s) => s.name === word)
    return sym ? { ...symbolHover(sym, `Defined in capability **${qualifier}**`), range } : null
  }

  const sym = (doc.symbols ?? []).find((s) => s.name === word && s.kind !== 'lifecycle' && s.kind !== 'watch' && s.kind !== 'provide')
  if (sym) return { ...symbolHover(sym, `Line ${sym.line}`), range }

  const cap = project?.capabilities?.get(word)
  if (cap && !qualifier) {
    const members = cap.symbols
      .filter((s) => s.kind === 'state' || s.kind === 'action')
      .map((s) => `- ${s.detail}`)
      .join('\n')
    return {
      contents: { kind: 'markdown', value: `**capability ${word}**\n\n${members}` },
      range,
    }
  }

  if (!qualifier && KEYWORD_DOCS[word]) {
    return { contents: { kind: 'markdown', value: KEYWORD_DOCS[word] }, range }
  }
  return null
}

// ----------------------------------------------------------- definition

// The 0-based range of `name` on 1-based `line` of `text`.
function nameRange(text, line, name) {
  const lines = text.split('\n')
  const lineText = lines[line - 1] ?? ''
  const re = new RegExp(`(^|[^\\w$])(${name.replace(/[$]/g, '\\$')})(?![\\w$])`)
  const m = re.exec(lineText)
  const character = m ? m.index + m[1].length : 0
  return {
    start: { line: line - 1, character },
    end: { line: line - 1, character: character + (m ? name.length : 0) },
  }
}

// Returns { uri: 'self' | absolute path, range } or null.
export function definition(doc, position, project) {
  const text = doc.text
  const offset = offsetAt(text, position)

  // href("posts.$id") -> app/pages/posts/[id].tyx
  const literal = routeStringAt(text, offset)
  if (literal && literal.value) {
    const route = routeFor(literal.value, project?.routes ?? [])
    return route ? { uri: route.file, range: zeroRange() } : null
  }

  const { word, start, qualifier } = wordAt(text, offset)
  if (!word) return null

  // import ... from "./X"  -> the file
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1
  const lineEnd = text.indexOf('\n', offset)
  const lineText = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd)
  const imp = /^\s*import\b.*?from\s*["']([^"']+)["']/.exec(lineText)
  if (imp) {
    const file = project?.resolveImport?.(imp[1])
    return file ? { uri: file, range: zeroRange() } : null
  }

  // <Card ...> -> the imported component file
  if (/<\/?$/.test(text.slice(Math.max(0, start - 2), start))) {
    for (const i of doc.imports ?? []) {
      if (i.names.some((n) => n.local === word) && i.kind === 'local') {
        const file = project?.resolveImport?.(i.specifier)
        if (file) return { uri: file, range: zeroRange() }
      }
    }
  }

  if (qualifier && qualifier !== 'this') {
    const cap = project?.capabilities?.get(qualifier)
    const sym = cap?.symbols.find((s) => s.name === word)
    return sym ? { uri: cap.file, range: nameRange(cap.text, sym.line, word) } : null
  }

  const sym = (doc.symbols ?? []).find((s) => s.name === word && s.kind !== 'lifecycle' && s.kind !== 'watch' && s.kind !== 'provide')
  if (sym) return { uri: 'self', range: nameRange(text, sym.line, word) }

  const cap = project?.capabilities?.get(word)
  if (cap) {
    return { uri: cap.file, range: nameRange(cap.text, 1, word) }
  }
  return null
}

function zeroRange() {
  return { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }
}

// -------------------------------------------------------------- symbols

// LSP SymbolKind numbers.
const SYMBOL_KIND = { prop: 7, state: 8, computed: 7, watch: 24, provide: 7, inject: 7, load: 13, form: 19, action: 6, uses: 2, lifecycle: 12 }

export function documentSymbols(doc) {
  return (doc.symbols ?? []).map((s) => {
    const range = nameRange(doc.text, s.line, s.name)
    return {
      name: s.name,
      detail: s.kind,
      kind: SYMBOL_KIND[s.kind] ?? 13,
      range,
      selectionRange: range,
    }
  })
}
