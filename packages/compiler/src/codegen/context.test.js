// Context for a subtree: `provide` and `inject`.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { Lexer } from '../lexer/Lexer.js'
import { Parser } from '../parser/Parser.js'
import { generatePage } from './generatePage.js'
import { reactive, effect, renderingAs, injectOf } from '../runtime/reactive.js'
import { renderPageDocument } from '../renderPageDocument.js'
import { typecheckPage } from '../typecheckPage.js'

const parse = (src) => new Parser(new Lexer(src).tokenize()).parse()

test('parses provide and inject; both stay usable as names elsewhere', () => {
  const page = parse(`state
  inject: 1
provide
  tabs: this
  theme(string): this.mode
inject
  parent
  size(number): 12
action
  go() {
    const provide = 2
    let inject = provide
    inject = 3
    return inject
  }
`)
  assert.deepEqual(page.provide.map((p) => [p.name, p.typeAnnotation]), [['tabs', null], ['theme', 'string']])
  assert.deepEqual(page.inject.map((i) => [i.name, i.typeAnnotation, i.fallback?.value ?? null]), [['parent', null, null], ['size', 'number', 12]])
  assert.deepEqual(page.state.map((s) => s.name), ['inject'])
  assert.equal(page.actions[0].body.length, 4)
})

test('injectOf: the nearest provider, read live, with a default, warned once', () => {
  const state = reactive({ mode: 'light' })
  const root = { __provides: (n) => (n === 'theme' ? () => state.mode : n === 'both' ? () => 'root' : null) }
  const middle = { __provides: (n) => (n === 'both' ? () => 'middle' : null) }
  const leaf = {}
  renderingAs(root, () => renderingAs(middle, () => renderingAs(leaf, () => {})))
  assert.equal(leaf.__parent, middle)
  assert.equal(middle.__parent, root)
  assert.equal(injectOf(leaf, 'theme', undefined, 'Leaf'), 'light')
  assert.equal(injectOf(leaf, 'both', undefined, 'Leaf'), 'middle')
  const seen = []
  effect(() => seen.push(injectOf(leaf, 'theme', undefined, 'Leaf')))
  state.mode = 'dark'
  assert.deepEqual(seen, ['light', 'dark'])

  const warnings = []
  const original = console.warn
  console.warn = (m) => warnings.push(m)
  try {
    assert.equal(injectOf(leaf, 'missing', undefined, 'Leaf'), undefined)
    assert.equal(injectOf({ __parent: leaf }, 'missing', undefined, 'Leaf'), undefined)
    assert.equal(injectOf(leaf, 'size', () => 12, 'Leaf'), 12)
  } finally {
    console.warn = original
  }
  assert.deepEqual(warnings, ['Tylix: Leaf injects "missing", but nothing above it provides it.'])
})

test('the class: inject getters, __provides, and duplicate names are errors', () => {
  const source = generatePage(parse('state\n  active: "a"\nprovide\n  tabs: this\n  current: this.active\ninject\n  size: 12\n'), 'Tabs')
  assert.match(source, /get size\(\) \{\n {4}return injectOf\(this, "size", \(\) => \(12\), "Tabs"\);/)
  assert.match(source, /case "tabs": return \(\) => \(this\);/)
  assert.match(source, /case "current": return \(\) => \(this\.active\);/)
  assert.throws(() => generatePage(parse('state\n  x: 1\ninject\n  x\n'), 'P'), /"x" is declared as both a state field and an injected value/)
  assert.throws(() => generatePage(parse('provide\n  a: 1\n  a: 2\n'), 'P'), /"a" is provided twice/)
})

const Tabs = `
component Tabs

state
  active: "a"

provide
  tabs: this

template
  <div class="tabs"><slot /><p class="shown">{{ active }}</p></div>
`

const Tab = `
component Tab

props
  name: string

inject
  tabs
  size: "m"

template
  <button class="{{ tabs && tabs.active === name ? 'on' : 'off' }} {{ size }}" onclick="{{ tabs.active = name }}">{{ name }}</button>
`

// Provides `size` to what is below it, and shadows nothing else.
const Small = `
component Small

provide
  size: "s"

template
  <section class="small"><slot /></section>
`

const Home = `
page Home

state
  names: ["a", "b"]
  more: false

template
  <main>
    <Tabs>
      {{#each n in names}}<Tab name="{{ n }}" />{{/each}}
      {{#if more}}<Small><Tab name="z" /></Small>{{/if}}
    </Tabs>
    <button id="add" onclick="{{ names.push('c') }}">add</button>
    <button id="more" onclick="{{ more = true }}">more</button>
    <div id="alone"><Tab name="x" /></div>
  </main>
`

function loadDocument(html) {
  return new Promise((resolve) => {
    const dom = new JSDOM(html, { runScripts: 'dangerously', url: 'http://localhost' })
    dom.window.document.addEventListener('DOMContentLoaded', () => setTimeout(() => resolve(dom), 0))
  })
}

test('a page passes components to Tabs: they find it, also when rows and branches come later', async () => {
  const html = await renderPageDocument(Home, { Tabs, Tab, Small }, {
    stylesheets: [], headFile: '/nonexistent', shellFile: '/nonexistent', loadingFile: '/nonexistent',
    extraHead: '<script>window.__warnings = []; const w = console.warn; console.warn = (m) => { window.__warnings.push(String(m)); }</script>',
  })
  const dom = await loadDocument(html)
  const { document } = dom.window
  const buttons = () => [...document.querySelectorAll('.tabs button')].map((b) => `${b.textContent}:${b.className}`)
  assert.deepEqual(buttons(), ['a:on m', 'b:off m'])
  document.querySelectorAll('.tabs button')[1].click()
  assert.deepEqual(buttons(), ['a:off m', 'b:on m'])
  assert.equal(document.querySelector('.shown').textContent, 'b')
  document.querySelector('#add').click()
  document.querySelector('#more').click()
  assert.deepEqual(buttons(), ['a:off m', 'b:on m', 'c:off m', 'z:off s'])
  document.querySelectorAll('.tabs button')[3].click()
  assert.equal(document.querySelector('.shown').textContent, 'z')
  // Outside any Tabs: undefined, with one warning.
  assert.equal(document.querySelector('#alone button').className, 'off m')
  assert.deepEqual([...dom.window.__warnings].filter((w) => w.includes('injects')), ['Tylix: Tab injects "tabs", but nothing above it provides it.'])
})

test('the typechecker sees inject types and provided values', () => {
  const diagnostics = typecheckPage(`page P

state
  n(number): 1

provide
  label(string): this.n

inject
  size(number): 12

template
  <p>{{ size.toUpperCase() }}</p>
`)
  const messages = diagnostics.map((d) => d.message).join('\n')
  assert.match(messages, /'number' is not assignable to type 'string'|Type 'number' is not assignable/)
  assert.match(messages, /toUpperCase/)
})
