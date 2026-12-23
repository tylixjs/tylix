import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { diagnoseTyx } from '@tylix/compiler/src/diagnostics/diagnose.js'
import { embeddedLanguageAt, regionsOf, virtualDocument } from './regions.js'
import { namesIn, tagsIn } from './scan.js'
import { closestName, importEdit, lintTyx, stateEdit } from './lint.js'
import { applyEdits, referencesTo, renameEdits, targetAt } from './references.js'
import { callsIn, createProjectGraph, routeForCall, routesIn } from './graph.js'
import { componentRegistry } from './components.js'
import { argumentAt, createTypeService } from './types.js'
import { completions, positionAt } from './analysis.js'
import { resolveImport } from './project.js'

function app(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-ls-app-'))
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), text)
  }
  const graph = createProjectGraph(root, { diagnoseTyx: (t) => diagnoseTyx(t) })
  const registry = () => componentRegistry(root, graph.paths())
  const project = {
    files: graph.files,
    capabilities: () => new Map(graph.files().filter((f) => f.kind === 'capability').map((f) => [f.name, f])),
    componentFile: (doc, tag) => {
      const i = doc.imports.find((x) => x.names.some((n) => n.local === tag))
      return i ? resolveImport(doc.file, i.specifier) : registry().get(tag) ?? null
    },
  }
  return { root, graph, project, registry, doc: (rel) => graph.entry(path.join(root, rel)), close: () => fs.rmSync(root, { recursive: true, force: true }) }
}

const at = (text, needle, plus = 0) => {
  const i = text.indexOf(needle)
  assert.notEqual(i, -1, `"${needle}" is in the text`)
  return positionAt(text, i + plus)
}

const PAGE = `page Index

head
  <meta name="description" content="{{ query }}">
state
  query: ""
  rows: []

action
  run() {
    // this.query in a comment
    const s = "this.query"
    this.query = \`\${this.query}!\`
  }

template
  <a class="{{ query > 1 ? 'x' : 'y' }}" title="b">{{ query }}</a>
  {{#each query in rows key query.id}}<b>{{ query }}</b>{{/each}}
  <i style="{{ { query, a: query } }}">{{ rows.map(query => query.id) }} {{ row.query }}</i>

style scoped
  a { color: red; }
`

test('virtual documents keep every position and hold only their language', () => {
  for (const language of ['html', 'css']) {
    const v = virtualDocument(PAGE, language)
    assert.equal(v.length, PAGE.length)
    assert.deepEqual([...v.matchAll(/\n/g)].map((m) => m.index), [...PAGE.matchAll(/\n/g)].map((m) => m.index))
  }
  assert.equal(virtualDocument(PAGE, 'css').trim(), 'a { color: red; }')
  const html = virtualDocument(PAGE, 'html')
  assert.ok(html.includes('<meta name="description"') && html.includes('title="b"'))
  assert.ok(!html.includes('query') && !html.includes('color') && !html.includes('{{'))
  assert.equal(embeddedLanguageAt(PAGE, PAGE.indexOf('color')), 'css')
  assert.equal(embeddedLanguageAt(PAGE, PAGE.indexOf('title="b"')), 'html')
  assert.equal(embeddedLanguageAt(PAGE, PAGE.indexOf('query > 1')), null)
  assert.equal(embeddedLanguageAt(PAGE, PAGE.indexOf('run()')), null)
  assert.deepEqual(regionsOf(PAGE).map((r) => r.kind), ['script', 'head', 'script', 'template', 'style'])
  assert.deepEqual(regionsOf('import { {{X}} } from "y"'), [])
})

test('names: strings and comments are skipped, loop variables and parameters are local', () => {
  const uses = namesIn(PAGE).filter((n) => n.name === 'query')
  assert.equal(uses.filter((n) => n.region === 'script' && n.path[0] === 'this').length, 2)
  const template = uses.filter((n) => n.region === 'template')
  const free = template.filter((n) => !n.local && n.path.length === 0 && !n.key)
  // head, class, text, the shorthand and the value after `a:`
  assert.equal(free.length, 5)
  assert.equal(free.filter((n) => n.shorthand).length, 1)
  assert.deepEqual(tagsIn(PAGE).filter((t) => !t.closing).map((t) => t.name), ['meta', 'a', 'b', 'i'])
})

test('rename: follows scoping and shorthand, and the result still compiles', () => {
  const a = app({ 'app/pages/Index.tyx': PAGE })
  try {
    const doc = a.doc('app/pages/Index.tyx')
    const edits = renameEdits(doc, at(PAGE, 'query: ""'), 'term', a.project, (t) => diagnoseTyx(t).diagnostics)
    const out = applyEdits(PAGE, edits.get(doc.file))
    assert.match(out, /term: ""/)
    assert.match(out, /this\.term = `\$\{this\.term\}!`/)
    assert.match(out, /\/\/ this\.query in a comment\n {4}const s = "this\.query"/)
    assert.match(out, /\{\{#each query in rows key query\.id\}\}<b>\{\{ query \}\}/)
    assert.match(out, /\{ query: term, a: term \}/)
    assert.match(out, /rows\.map\(query => query\.id\)/)
    assert.deepEqual(diagnoseTyx(out).diagnostics, [])
    assert.throws(() => renameEdits(doc, at(PAGE, 'query: ""'), 'rows', a.project, () => []), /already has "rows"/)
    assert.throws(() => renameEdits(doc, at(PAGE, 'query: ""'), '1x', a.project, () => []), /not a name/)
  } finally {
    a.close()
  }
})

test('references and rename cross files: capability members and component props', () => {
  const card = 'component Card\n\nprops\n  title: string\n\ntemplate\n  <b>{{ title }} {{ props.title }}</b>\n'
  const index = 'page Index\n\nuses\n  Auth\n\naction\n  go() {\n    Auth.user = null\n  }\n\ntemplate\n  <Card title="{{ Auth.user }}" /><p title="x"></p>\n'
  const a = app({
    'app/capabilities/Auth.tyx': 'capability Auth\n\nstate\n  user: null\n\naction\n  out() {\n    this.user = null\n  }\n',
    'app/pages/components/Card.tyx': card,
    'app/pages/Index.tyx': index,
  })
  try {
    const doc = a.doc('app/pages/Index.tyx')
    const user = targetAt(doc, at(index, 'Auth.user', 6), a.project)
    assert.equal(user.symbol.name, 'user')
    const uses = referencesTo(user, a.project)
    assert.equal(uses.length, 4)
    assert.equal(uses.filter((u) => u.declaration).length, 1)

    const edits = renameEdits(doc, at(index, 'title="{{', 1), 'heading', a.project, (t) => diagnoseTyx(t).diagnostics)
    assert.equal(applyEdits(card, edits.get(a.doc('app/pages/components/Card.tyx').file)), card.replaceAll('title', 'heading'))
    assert.match(applyEdits(index, edits.get(doc.file)), /<Card heading="\{\{ Auth\.user \}\}" \/><p title="x">/)

    const tag = targetAt(doc, at(index, 'Card title'), a.project)
    assert.equal(tag.type, 'component')
    assert.equal(referencesTo(tag, a.project).length, 2)
  } finally {
    a.close()
  }
})

test('warnings: unknown names and components, nothing for what the runtime gives', () => {
  const text = `page Show

state
  posts: []

action
  tick() {
    this.timer = 1
  }

template
  <Crad /><Card /><Portal to="body">{{ timer }}</Portal>
  {{#each p, i in posts}}{{ p.title }}{{ i }}{{ pots }}{{/each}}
  {{#snippet row(r)}}{{ r }}{{/snippet}}{{@render row(1)}}
  {{#await load() then v}}{{ v }}{{/await}}
  <b onclick="{{ () => tick($event) }}">{{ id }}{{ can('x') }}{{ t('k') }}{{ Math.max(1, 2) }}{{ { nope: 1 }.nope }}</b>
`
  const doc = { ...diagnoseTyx(text), text, file: '/app/pages/posts/[id].tyx' }
  const found = lintTyx(doc, { capabilities: new Set(), components: new Set(['Card']) })
  assert.deepEqual(found.map((f) => [f.code, f.name]), [['unknown-component', 'Crad'], ['unknown-name', 'pots'], ['unknown-name', 'load']])
  assert.equal(closestName('Crad', ['Card', 'Button']), 'Card')
  assert.equal(closestName('zzz', ['Card']), null)
})

test('quick fix edits: imports and state fields land where they compile', () => {
  const apply = (t, e) => applyEdits(t, [e])
  const bare = 'page A\n\ntemplate\n  <IconX />\n'
  const once = apply(bare, importEdit(bare, 'IconX', 'tylix-icons'))
  const twice = apply(once, importEdit(once, 'IconPlus', 'tylix-icons'))
  assert.match(twice, /import \{ IconX, IconPlus \} from "tylix-icons"/)
  const local = apply(twice, importEdit(twice, 'Card', './Card'))
  assert.match(local, /tylix-icons"\nimport Card from ".\/Card"\n/)
  const withState = apply(local, stateEdit(local, 'n'))
  const again = apply(withState, stateEdit(withState, 'm'))
  const d = diagnoseTyx(again)
  assert.deepEqual(d.diagnostics, [])
  assert.deepEqual(d.symbols.map((s) => s.name), ['m', 'n'])
  assert.equal(d.imports.length, 2)
})

test('graph: routes of a Node, Rust and Go backend and the pages that call them', () => {
  assert.deepEqual(
    routesIn('// router.get("/api/old", x)\nrouter.get(\n  "/api/posts/:id",\n  auth(show))\nmap.get("/x")\n', 'a.ts').map((r) => [r.method, r.path]),
    [['GET', '/api/posts/:id']],
  )
  assert.deepEqual(routesIn('r.post("/api/posts", store).auth();', 'a.rs').map((r) => r.method), ['POST'])
  assert.deepEqual(
    routesIn('tylix.Get(r, "/api/posts/:id", show)\ntylix.PostJSON(r, "/api/posts", store)\n', 'a.go').map((r) => `${r.method} ${r.path}`),
    ['GET /api/posts/:id', 'POST /api/posts'],
  )
  const calls = callsIn('load\n  a: GET `/api/posts/${this.id}?x=${{a: 1}.a}`\nform f from POST /api/signup\nuseApi("/api/posts", { method: "DELETE" })\nf.submit("/api/x")\n')
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ['GET /api/posts/*', 'POST /api/signup', 'DELETE /api/posts', 'POST /api/x'])
  const routes = [{ method: 'GET', path: '/api/posts/:id' }, { method: 'GET', path: '/api/posts/new' }, { method: 'POST', path: '/api/posts/new' }]
  assert.equal(routeForCall({ method: 'GET', path: '/api/posts/new' }, routes), routes[1])
  assert.equal(routeForCall({ method: 'GET', path: '/api/posts/*' }, routes), routes[0])
  assert.equal(routeForCall({ method: 'GET', path: '/api/posts' }, routes), null)
})

test('graph: a feature’s CRUD routes are at its controller, and changes are seen', () => {
  const a = app({
    'app/Features/Post/feature.json': '{"name":"Post","table":"posts","controller":"PostController"}',
    'app/controllers/PostController.ts': 'export class PostController {\n  async index(req, res) {}\n}\n',
    'app/pages/Index.tyx': 'page Index\n\nload\n  posts: GET "/api/posts"\n\ntemplate\n  <p></p>\n',
    'server/routes/tags.go': 'package routes\nfunc Tags(r *tylix.Router) { tylix.Get(r, "/api/tags", list) }\n',
  })
  try {
    const { routes, calls, features } = a.graph.graph()
    assert.equal(features.length, 1)
    assert.equal(routes.length, 6)
    assert.equal(calls[0].route.action, 'PostController.index')
    assert.ok(calls[0].route.file.endsWith('PostController.ts'))
    fs.writeFileSync(path.join(a.root, 'app/pages/Tags.tyx'), 'page Tags\n\nload\n  tags: GET "/api/tags"\n\ntemplate\n  <p></p>\n')
    a.graph.invalidate()
    assert.equal(a.graph.graph().routes.find((r) => r.path === '/api/tags').calls.length, 1)
  } finally {
    a.close()
  }
})

test('components: file names, folder names on a clash', () => {
  const dir = path.join('/x', 'app', 'pages', 'components')
  const r = componentRegistry('/x', ['Card.tyx', 'admin/Card.tyx', 'a/Tab.tyx', 'b-c/Tab.tyx'].map((f) => path.join(dir, f)))
  assert.deepEqual([...r.keys()].sort(), ['ATab', 'AdminCard', 'BCTab', 'Card'])
})

test('types: members of any expression, loop variables, locals, signatures', () => {
  const text = `component Index

type Post = { id: number, title: string }

state
  posts(Post[]): []

action
  save(id: number, note?: string) {
    const first = this.posts[0]
    first.id
    this.save(1, "a, b")
  }

template
  {{#each p in posts key p.id}}<b onclick="{{ save(p.id) }}">{{ p.title }}</b>{{/each}}
`
  const service = createTypeService()
  const doc = { text, kind: 'component', language: {} }
  const labels = (needle, plus, end, options) => {
    const i = text.indexOf(needle) + plus
    return service.completions(doc, i, i + end, options).map((e) => e.name)
  }
  try {
    assert.deepEqual(labels('first.id', 6, 2), ['id', 'title'])
    // Nothing typed after the dot yet, in the middle of a statement.
    assert.deepEqual(labels('p.title', 2, 5), ['id', 'title'])
    const locals = labels('first.id', 0, 5, { locals: true })
    assert.ok(locals.includes('first') && locals.includes('note') && !locals.includes('window') && !locals.some((l) => l.startsWith('__')))
    const p = text.indexOf('p.title') + 2
    assert.match(service.describe(doc, p, p + 5).signature, /title: string/)
    const call = text.indexOf('"a, b"')
    const help = service.signature(doc, call + 2)
    assert.equal(help.activeParameter, 1)
    assert.match(help.signatures[0].label, /save\(id: number, note\?: string\)/)
    assert.equal(argumentAt('if (x', 5), null)
    // A block whose end isn't typed yet, inside an element.
    const typing = text.replace(/ {2}\{\{#each[^\n]*/, '  <ul>\n    {{#if posts}}{{#each p in posts}}\n    {{ p. }}\n  </ul>')
    const dot = typing.indexOf('p. ') + 2
    assert.deepEqual(service.completions({ ...doc, text: typing }, dot, dot).map((e) => e.name), ['id', 'title'])
  } finally {
    service.dispose()
  }
})

test('completion: components by name, their props, API routes for the method', () => {
  const text = 'page A\n\nload\n  a: GET ""\n\naction\n  go() {\n    postApi(`/`)\n  }\n\ntemplate\n  <Card  />\n  <\n'
  const doc = { ...diagnoseTyx(text), text, kind: 'page', file: '/x/app/pages/A.tyx', symbols: [], imports: [] }
  const project = {
    api: [{ method: 'GET', path: '/api/posts', file: 'x' }, { method: 'GET', path: '/api/posts/:id', file: 'x' }, { method: 'POST', path: '/api/posts/:id/like', file: 'x' }],
    components: new Map([['Card', '/x/Card.tyx']]),
    packages: new Map([['IconX', { specifier: 'tylix-icons', file: '/i' }]]),
    componentFile: () => '/x/Card.tyx',
    component: () => ({ symbols: [{ kind: 'prop', name: 'title', detail: 'title: string' }] }),
  }
  const labels = (pos) => completions(doc, pos, project).map((i) => i.label)
  assert.deepEqual(labels(at(text, '""', 1)), ['/api/posts'])
  const post = completions(doc, at(text, '`/`', 2), project)
  assert.deepEqual(post.map((i) => i.label), ['/api/posts/:id/like'])
  assert.equal(post[0].textEdit.newText, '/api/posts/\\${${1:id}\\}/like')
  assert.deepEqual(labels(at(text, '<Card ', 6)), ['title'])
  assert.deepEqual(labels(at(text, '  <\n', 3)), ['Card', 'IconX'])
})
