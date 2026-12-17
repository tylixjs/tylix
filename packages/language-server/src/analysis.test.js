import { test } from 'node:test'
import assert from 'node:assert/strict'
import { diagnoseTyx } from '@tylix/compiler'
import {
  completions,
  contextAt,
  definition,
  documentSymbols,
  hover,
  offsetAt,
  positionAt,
  wordAt,
} from './analysis.js'

const PAGE = `page Posts

import Card from "./components/Card"

props
  limit?: number

state
  items(string[]): []
  query: ""

computed
  filtered() {
    return this.items.filter(i => i.includes(this.query))
  }

action
  async load(page: number) {
    this.items = []
  }

template
  <div>
    {{#each item in filtered}}
      <Card title="{{ item }}" />
    {{/each}}
    <p>{{ query }}</p>
  </div>
`

const CAPABILITY = `capability Auth

state
  user: null

action
  async logout() {
    this.user = null
  }
`

function docFor(text) {
  const r = diagnoseTyx(text)
  return { text, kind: r.kind, symbols: r.symbols, imports: r.imports }
}

const project = {
  capabilities: new Map([
    ['Auth', { file: '/app/capabilities/Auth.tyx', text: CAPABILITY, symbols: diagnoseTyx(CAPABILITY).symbols }],
  ]),
  resolveImport: (s) => (s === './components/Card' ? '/app/pages/components/Card.tyx' : null),
}

// Position of the first `marker` in text (cursor placed after it).
function after(text, marker, nth = 0) {
  let i = -1
  for (let n = 0; n <= nth; n++) i = text.indexOf(marker, i + 1)
  assert.ok(i > -1, `marker ${marker} not found`)
  return positionAt(text, i + marker.length)
}

const labels = (items) => items.map((i) => i.label)

test('offsetAt / positionAt round-trip', () => {
  const p = { line: 2, character: 3 }
  assert.deepEqual(positionAt(PAGE, offsetAt(PAGE, p)), p)
})

test('wordAt finds the qualifier', () => {
  const text = 'x = this.items + Auth.user'
  assert.deepEqual(wordAt(text, text.indexOf('items') + 2), {
    word: 'items', start: 9, end: 14, qualifier: 'this',
  })
  assert.equal(wordAt(text, text.length).qualifier, 'Auth')
})

test('contextAt knows the section and {{ }}', () => {
  assert.equal(contextAt(PAGE, offsetAt(PAGE, after(PAGE, 'this.items'))).section, 'script')
  const inExpr = contextAt(PAGE, offsetAt(PAGE, after(PAGE, '{{ que')))
  assert.equal(inExpr.section, 'template')
  assert.equal(inExpr.inExpression, true)
  assert.equal(contextAt(PAGE, offsetAt(PAGE, after(PAGE, '<p>'))).inExpression, false)
})

test('completes members after this.', () => {
  const text = PAGE.replace('this.items = []', 'this.')
  const items = completions({ ...docFor(PAGE), text }, after(text, 'this.', 2), project)
  assert.deepEqual(labels(items).sort(), ['filtered', 'items', 'limit', 'load', 'query'])
})

test('completes members, loop variables and capabilities inside {{ }}', () => {
  const doc = docFor(PAGE)
  const got = labels(completions(doc, after(PAGE, '{{ '), project))
  for (const name of ['items', 'query', 'filtered', 'load', 'Auth', 'and', 'is', '$event']) {
    assert.ok(got.includes(name), `missing ${name}`)
  }
  const inLoop = labels(completions(doc, after(PAGE, 'title="{{ '), project))
  assert.ok(inLoop.includes('item'))
})

test('completes capability members after Name.', () => {
  const text = PAGE.replace('{{ query }}', '{{ Auth. }}')
  const got = labels(completions({ ...docFor(PAGE), text }, after(text, 'Auth.'), project))
  assert.deepEqual(got.sort(), ['logout', 'user'])
})

test('completes section keywords at the start of a line', () => {
  const text = PAGE.replace('\nstate\n', '\nst\n')
  const got = labels(completions({ ...docFor(PAGE), text }, after(text, '\nst'), project))
  assert.ok(got.includes('state') && got.includes('onMount') && got.includes('template'))
  assert.ok(!got.includes('init'), 'init is for capabilities')
})

test('completes imported components after <', () => {
  const text = PAGE.replace('<p>{{ query }}</p>', '<')
  const got = labels(completions({ ...docFor(PAGE), text }, after(text, '    <', 1), project))
  assert.deepEqual(got, ['Card'])
})

test('nothing is completed in style', () => {
  const text = `${PAGE}\nstyle\n  p { color: red }\n`
  assert.deepEqual(completions({ ...docFor(text), text }, after(text, 'color'), project), [])
})

test('hover shows the symbol and keyword docs', () => {
  const doc = docFor(PAGE)
  const h = hover(doc, after(PAGE, 'this.ite'), project)
  assert.match(h.contents.value, /\(state\) items: string\[\]/)
  const k = hover({ ...doc, text: PAGE.replace('{{ query }}', '{{ items has 1 }}') }, after(PAGE.replace('{{ query }}', '{{ items has 1 }}'), 'items ha'), project)
  assert.match(k.contents.value, /membership/)
})

test('hover on a capability member', () => {
  const text = PAGE.replace('{{ query }}', '{{ Auth.logout() }}')
  const h = hover({ ...docFor(PAGE), text }, after(text, 'Auth.log'), project)
  assert.match(h.contents.value, /async logout\(\)/)
})

test('definition: own members, capabilities, imports and component tags', () => {
  const doc = docFor(PAGE)
  assert.deepEqual(definition(doc, after(PAGE, 'this.que'), project), {
    uri: 'self',
    range: { start: { line: 9, character: 2 }, end: { line: 9, character: 7 } },
  })
  assert.equal(definition(doc, after(PAGE, 'import Ca'), project).uri, '/app/pages/components/Card.tyx')
  assert.equal(definition(doc, after(PAGE, '<Ca'), project).uri, '/app/pages/components/Card.tyx')

  const text = PAGE.replace('{{ query }}', '{{ Auth.user }}')
  const d = definition({ ...doc, text }, after(text, 'Auth.us'), project)
  assert.equal(d.uri, '/app/capabilities/Auth.tyx')
  assert.equal(d.range.start.line, 3)
})

test('document symbols carry ranges on the name', () => {
  const symbols = documentSymbols(docFor(PAGE))
  const items = symbols.find((s) => s.name === 'items')
  assert.deepEqual(items.range.start, { line: 8, character: 2 })
  assert.equal(symbols.find((s) => s.name === 'load').detail, 'action')
})

test('watch: a section keyword, an outline entry, and not a definition', () => {
  const text = `page W

state
  query: ""

watch
  query(value) {
    this.query = value
  }

template
  <p>{{ query }}</p>
`
  const doc = docFor(text)
  const labels = completions(doc, { line: 9, character: 0 }).map((c) => c.label)
  assert.ok(labels.includes('watch'))
  const watch = documentSymbols(doc).find((s) => s.detail === 'watch')
  assert.equal(watch.name, 'query')
  assert.deepEqual(watch.range.start, { line: 6, character: 2 })
  // `query` still goes to the state field.
  assert.equal(definition(doc, { line: 11, character: 8 }).range.start.line, 3)
})

test('inject: completes as a member and in the outline; provide is listed too', () => {
  const text = `component Tab

provide
  current: this

inject
  tabs

action
  go() {
    this.
  }

template
  <p>x</p>
`
  const doc = docFor(text.replace('    this.\n', '    return 1\n'))
  const items = completions({ ...doc, text }, after(text, 'this.'), {})
  assert.ok(labels(items).includes('tabs'))
  assert.ok(!labels(items).includes('current'), 'provided names are not members')
  const symbols = documentSymbols(doc)
  assert.deepEqual(symbols.filter((s) => s.detail === 'inject' || s.detail === 'provide').map((s) => `${s.detail} ${s.name}`), ['provide current', 'inject tabs'])
})

test('head and title: a section, and hover explains both', () => {
  const text = `page Post

title "{{ post.title }} · Blog"

head
  <meta name="description" content="x">

template
  <p>x</p>
`
  const doc = docFor(text)
  const sections = completions(doc, { line: 7, character: 0 }, {})
  assert.ok(labels(sections).includes('head'))
  assert.match(hover(doc, after(text, '\nhea'), {}).contents.value, /meta/)
  assert.match(hover(doc, after(text, '\ntitl'), {}).contents.value, /\{\{ \}\}/)
  assert.deepEqual(diagnoseTyx(text).diagnostics, [])
})

test('load: a section, an outline entry, and members complete after its name', () => {
  const text = `page Posts

load
  posts(Post[]): GET "/api/posts"

template
  <p>{{ posts. }}</p>
`
  const doc = docFor(text.replace('{{ posts. }}', '{{ posts.data }}'))
  const items = completions({ ...doc, text }, after(text, 'posts.'), {})
  for (const label of ['data', 'ok', 'status', 'error', 'loading', 'refresh']) assert.ok(labels(items).includes(label), label)
  const symbols = documentSymbols(doc)
  assert.ok(symbols.some((s) => s.detail === 'load' && s.name === 'posts'), JSON.stringify(symbols))
  const sections = completions(doc, { line: 4, character: 0 }, {})
  assert.ok(labels(sections).includes('load'))
  const tip = hover(doc, after(text, '\nloa'), {})
  assert.match(tip.contents.value, /refresh\(\)/)
})

test('form: a section, its fields and members complete after the form name, hover explains transitions', () => {
  const text = `page Signup

form signup
  email: required, isEmail
  age(number): min(13)

template
  <p>{{ signup. }}</p>
  <p transition:fade>x</p>
`
  const doc = docFor(text.replace('{{ signup. }}', '{{ signup.valid }}'))
  const items = completions({ ...doc, text }, after(text, 'signup.'), {})
  for (const label of ['email', 'age', 'errors', 'valid', 'submit', 'reset']) assert.ok(labels(items).includes(label), label)
  const symbols = documentSymbols(doc)
  assert.ok(symbols.some((s) => s.detail === 'form' && s.name === 'signup'))
  const sections = completions(doc, { line: 6, character: 0 }, {})
  assert.ok(labels(sections).includes('form'))
  const tip = hover(doc, after(text, '<p transi'), {})
  assert.match(tip.contents.value, /fade/)
})

// Route IDs: completion, hover and go-to-route in href(), navigateTo(),
// router.navigate() and `to:` strings.
const ROUTES = [
  { id: 'home', path: '/home', file: '/app/pages/Home.tyx', relative: 'app/pages/Home.tyx' },
  { id: 'posts.index', path: '/posts', file: '/app/pages/posts/Index.tyx', relative: 'app/pages/posts/Index.tyx' },
  { id: 'posts.show', path: '/posts/:id', file: '/app/pages/posts/[id].tyx', relative: 'app/pages/posts/[id].tyx' },
]

const ROUTE_PAGE = `page Nav

actions
  open(id: number) {
    navigateTo("posts.show", { id })
  }
  back() {
    router.navigate({ to: '/posts/7' })
  }

template
  <a href="{{ href('posts.') }}">Posts</a>
`

test('route strings: completion offers route IDs (or paths after "/"), hover and definition find the page', () => {
  const doc = docFor(ROUTE_PAGE)
  const withRoutes = { ...project, routes: ROUTES }

  const items = completions(doc, after(ROUTE_PAGE, "href('posts."), withRoutes)
  assert.deepEqual(labels(items), ['home', 'posts.index', 'posts.show'])
  // The edit replaces what is typed between the quotes.
  assert.deepEqual(items[2].textEdit.range.start, after(ROUTE_PAGE, "href('"))
  assert.equal(items[2].detail, '/posts/:id')

  const paths = completions(doc, after(ROUTE_PAGE, "to: '/"), withRoutes)
  assert.deepEqual(labels(paths), ['/home', '/posts', '/posts/:id'])

  // A quote outside a route string completes nothing.
  assert.deepEqual(completions(doc, after(ROUTE_PAGE, 'href="'), withRoutes, { trigger: '"' }), [])

  const def = definition(doc, after(ROUTE_PAGE, 'navigateTo("posts.sh'), withRoutes)
  assert.equal(def.uri, '/app/pages/posts/[id].tyx')
  // A path finds the page that matches it.
  assert.equal(definition(doc, after(ROUTE_PAGE, "to: '/posts/"), withRoutes).uri, '/app/pages/posts/[id].tyx')

  const h = hover(doc, after(ROUTE_PAGE, 'navigateTo("posts'), withRoutes)
  assert.match(h.contents.value, /\*\*posts\.show\*\* `\/posts\/:id`/)
  assert.match(hover(doc, after(ROUTE_PAGE, "href('posts"), withRoutes).contents.value, /No page has the route ID `posts.`/)
})

test('readRouteIndex: app/types/router.d.ts first (meta ids, tables), the folders without it', async () => {
  const { default: fs } = await import('node:fs/promises')
  const { default: os } = await import('node:os')
  const { default: path } = await import('node:path')
  const { readRouteIndex } = await import('./project.js')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-ls-routes-'))
  try {
    for (const f of ['Home.tyx', 'posts/Index.tyx', 'posts/[id].tyx', '_layout.tyx', '_marketing/Pricing.tyx', 'components/Card.tyx']) {
      await fs.mkdir(path.dirname(path.join(root, 'app/pages', f)), { recursive: true })
      await fs.writeFile(path.join(root, 'app/pages', f), 'page X\n')
    }
    const folders = readRouteIndex(root)
    assert.deepEqual(folders.map((r) => [r.id, r.path]), [['home', '/home'], ['pricing', '/pricing'], ['posts.index', '/posts'], ['posts.$id', '/posts/:id']])
    assert.equal(folders.find((r) => r.id === 'posts.$id').file, path.join(root, 'app/pages/posts/[id].tyx'))

    await fs.mkdir(path.join(root, 'app/types'), { recursive: true })
    await fs.writeFile(
      path.join(root, 'app/types/router.d.ts'),
      '// Generated\ninterface TylixPages {\n  /** app/pages/posts/[id].tyx */\n  "posts.show": { path: "/posts/:id"; params: { id: string }; search: {} }\n  /** app/pages/Home.tyx */\n  home: { path: "/home"; params: {}; search: {} }\n}\n',
    )
    assert.deepEqual(readRouteIndex(root), [
      { id: 'posts.show', path: '/posts/:id', file: path.join(root, 'app/pages/posts/[id].tyx') },
      { id: 'home', path: '/home', file: path.join(root, 'app/pages/Home.tyx') },
    ])
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
