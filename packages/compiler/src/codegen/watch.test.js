// The `watch` section: parsing, the runtime (watchOf), the generated
// class, and pages and components in jsdom.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { Lexer } from '../lexer/Lexer.js'
import { Parser } from '../parser/Parser.js'
import { generatePage } from './generatePage.js'
import { substituteCapabilityRefs } from '../ast/substituteCapabilityRefs.js'
import { reactive, batch, computedOf, watchOf, destroyInstance } from '../runtime/reactive.js'
import { renderPageDocument } from '../renderPageDocument.js'
import { typecheckPage } from '../typecheckPage.js'

const parse = (src) => new Parser(new Lexer(src).tokenize()).parse()

test('parses watch entries: names, paths, parameters, keyword names', () => {
  const page = parse(`state
  query: ""
  watch: 1
watch
  query(value, old) {
    this.n = value
  }
  filters.status {
    this.n = 0
  }
  async Auth.user(user) {
    this.n = 1
  }
  title(value) {
    this.n = 2
  }
action
  watch(x) {
    return x
  }
`)
  assert.deepEqual(page.watch.map((w) => [w.path.join('.'), w.params.map((p) => p.name ?? p)]), [
    ['query', ['value', 'old']],
    ['filters.status', []],
    ['Auth.user', ['user']],
    ['title', ['value']],
  ])
  assert.equal(page.watch[0].line, 5)
  // `watch` is still a usable state field and action name.
  assert.deepEqual(page.state.map((s) => s.name), ['query', 'watch'])
  assert.deepEqual(page.actions.map((a) => a.name), ['watch'])
})

test('a watch entry without a body is an error naming it', () => {
  assert.throws(() => parse('watch\n  query(value)\n'), /watch query: expected '\{'/)
})

test('watchOf: not at the start, then once per update with (value, old)', () => {
  const state = reactive({ n: 0 })
  const instance = {}
  const calls = []
  watchOf(instance, () => state.n, (value, old) => calls.push([value, old]), 'n')
  assert.deepEqual(calls, [])
  state.n = 1
  assert.deepEqual(calls, [[1, 0]])
  batch(() => {
    state.n = 2
    state.n = 3
  })
  assert.deepEqual(calls, [[1, 0], [3, 1]])
  // A write of the same value, or one that ends where it started, is no change.
  state.n = 3
  batch(() => {
    state.n = 4
    state.n = 3
  })
  assert.deepEqual(calls, [[1, 0], [3, 1]])
})

test('watchOf: the handler tracks nothing and its writes are one update', () => {
  const state = reactive({ n: 0, other: 0, a: 0, b: 0 })
  const instance = {}
  let calls = 0
  watchOf(instance, () => state.n, () => {
    calls++
    void state.other
    state.a = 1
    state.b = 1
  }, 'n')
  let renders = 0
  watchOf({}, () => state.a + state.b, () => renders++, 'a+b')
  state.n = 1
  assert.equal(calls, 1)
  assert.equal(renders, 1, 'a and b changed in one update')
  state.other = 5
  assert.equal(calls, 1, 'what the handler read is not watched')
})

test('watchOf: a computed, a path through null, and errors are logged', async () => {
  const state = reactive({ items: [1, 2], user: null })
  const instance = {}
  const total = () => computedOf(instance, 'total', () => state.items.reduce((a, b) => a + b, 0))
  const seen = []
  watchOf(instance, total, (v) => seen.push(`total ${v}`), 'total')
  watchOf(instance, () => state.user?.name, (v) => seen.push(`name ${v}`), 'user.name')
  const errors = []
  const original = console.error
  console.error = (...args) => errors.push(args.join(' '))
  try {
    watchOf(instance, () => state.items.length, () => {
      throw new Error('boom')
    }, 'items.length')
    watchOf(instance, () => state.items.length, async () => {
      throw new Error('later')
    }, 'async')
    state.items.push(3)
    state.user = { name: 'Ann' }
    await new Promise((r) => setTimeout(r, 0))
  } finally {
    console.error = original
  }
  assert.deepEqual(seen, ['total 6', 'name Ann'])
  assert.ok(errors.some((e) => e.includes('watch items.length failed') && e.includes('boom')))
  assert.ok(errors.some((e) => e.includes('watch async failed') && e.includes('later')))
})

test('destroyInstance stops its watches; a destroyed instance starts none', async () => {
  const state = reactive({ n: 0 })
  const instance = {}
  let calls = 0
  watchOf(instance, () => state.n, () => calls++, 'n')
  destroyInstance(instance)
  state.n = 1
  assert.equal(calls, 0)
  watchOf(instance, () => state.n, () => calls++, 'n')
  state.n = 2
  assert.equal(calls, 0)
})

test('the generated class starts its watches in __onMount, before the onMount body', () => {
  const page = substituteCapabilityRefs(parse(`uses Auth
state
  q: ""
  log: []
watch
  q(value, old) {
    this.log.push(old + ">" + value)
  }
onMount {
  this.log.push("mounted")
}
`))
  const source = generatePage(page, 'P')
  assert.match(source, /__onMount\(\) \{\n {4}watchOf\(this, \(\) => this\.q, async \(value, old\) => \{/)
  const P = new Function('reactive', 'computedOf', 'watchOf', 'resolveCapability', `return ${source}`)(reactive, computedOf, watchOf, () => null)
  const p = new P()
  p.q = 'a'
  p.__onMount()
  assert.deepEqual([...p.log], ['mounted'])
  p.q = 'b'
  assert.deepEqual([...p.log], ['mounted', 'a>b'])
})

test('a watch on something that is not a prop, state, computed or capability is a compile error', () => {
  const compile = (src) => generatePage(substituteCapabilityRefs(parse(src)), 'P')
  assert.throws(() => compile('watch\n  nope {\n    x = 1\n  }\n'), /watch nope \(line 2\): "nope" is not a prop, state field, computed, injected value or capability/)
  assert.throws(() => compile('action\n  go() {\n    return 1\n  }\nwatch\n  go {\n    x = 1\n  }\n'), /"go" is an action/)
  // Props, computed values and capabilities are fine.
  compile('props\n  id: string\ncomputed\n  big() {\n    return 1\n  }\nuses Auth\nwatch\n  id {\n  }\n  big {\n  }\n  Auth.user {\n  }\n')
})

test('the typechecker sees the watch body and its path', () => {
  const result = typecheckPage(`page P

state
  query(string): ""

watch
  query.lenght(value: string) {
    const n: number = value
  }

template
  <p>{{ query }}</p>
`)
  const messages = result.map((d) => `${d.line}: ${d.message}`).join('\n')
  assert.match(messages, /7: .*'lenght'/)
  assert.match(messages, /8: .*not assignable to type 'number'/)
})

function loadDocument(html) {
  return new Promise((resolve) => {
    const dom = new JSDOM(html, { runScripts: 'dangerously', url: 'http://localhost' })
    dom.window.document.addEventListener('DOMContentLoaded', () => setTimeout(() => resolve(dom), 0))
  })
}
const tick = () => new Promise((r) => setTimeout(r, 0))

const Counter = `
component Counter

props
  start: number

state
  n: 0

watch
  start(value) {
    this.n = value * 10
    window.__log.push("counter " + value)
  }

template
  <b class="n">{{ n }}</b>
`

const Home = `
page Home

state
  query: ""
  show: true
  start: 1
  hits: 0

computed
  upper() {
    return this.query.toUpperCase()
  }

action
  typeTwice() {
    this.query = this.query + "a"
    this.query = this.query + "b"
  }

watch
  upper(value, old) {
    this.hits = this.hits + 1
    window.__log.push(old + ">" + value + " " + document.querySelector("#q").textContent)
  }

template
  <main>
    <p id="q">{{ query }}</p>
    <p id="hits">{{ hits }}</p>
    <button id="type" onclick="{{ typeTwice }}">type</button>
    <button id="toggle" onclick="{{ show = !show }}">toggle</button>
    <button id="start" onclick="{{ start = start + 1 }}">start</button>
    {{#if show}}<Counter start="{{ start }}" />{{/if}}
  </main>
`

test('pages and components: once per event, after the page updated; stops when removed', async () => {
  const html = await renderPageDocument(Home, { Counter }, {
    stylesheets: [], headFile: '/nonexistent', shellFile: '/nonexistent', loadingFile: '/nonexistent',
    extraHead: '<script>window.__log = []</script>',
  })
  const dom = await loadDocument(html)
  const { document } = dom.window
  await tick()
  const log = { get all() { return [...dom.window.__log] }, slice: (n) => [...dom.window.__log].slice(n) }
  assert.deepEqual(log.all, [], 'nothing on the first render')
  document.querySelector('#type').click()
  assert.deepEqual(log.all, ['>AB ab'])
  assert.equal(document.querySelector('#hits').textContent, '1')
  document.querySelector('#start').click()
  assert.deepEqual(log.slice(1), ['counter 2'])
  assert.equal(document.querySelector('.n').textContent, '20')
  document.querySelector('#toggle').click()
  document.querySelector('#start').click()
  assert.deepEqual(log.slice(1), ['counter 2'], 'the removed counter watches nothing')
})
