import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { renderPageDocument } from './renderPageDocument.js'

const missing = '/nonexistent'
const options = { stylesheets: [], capabilitiesDir: missing, headFile: missing, shellFile: missing, loadingFile: missing, loadingBar: false, loadingScreen: false }

function loadDocument(html) {
  return new Promise((resolve) => {
    const dom = new JSDOM(html, { runScripts: 'dangerously', url: 'http://localhost' })
    dom.window.document.addEventListener('DOMContentLoaded', () => {
      setTimeout(() => resolve(dom), 0)
    })
  })
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const click = (dom, selector) => dom.window.document.querySelector(selector).dispatchEvent(new dom.window.Event('click'))

const Child = `
component Child

props
  name: string

onMount {
  window.__log.push("mount " + this.name)
  return () => window.__log.push("mount cleanup " + this.name)
}

onDestroy {
  window.__log.push("destroy " + this.name)
}

template
  <li class="child">{{ name }}</li>
`

test('a component removed by {{#if}} runs its onMount cleanup and onDestroy', async () => {
  const page = `
page P

state
  show: true

template
  <div>
    <button id="toggle" onclick="{{ show = not show }}">toggle</button>
    <ul>{{#if show}}<Child name="a" />{{/if}}</ul>
  </div>
`
  const dom = await loadDocument((await renderPageDocument(page, { Child }, options)).replace('<head>', '<head><script>window.__log = []</script>'))
  await settle()
  assert.deepEqual([...dom.window.__log], ['mount a'])
  click(dom, '#toggle')
  assert.deepEqual([...dom.window.__log], ['mount a', 'mount cleanup a', 'destroy a'])
  assert.equal(dom.window.document.querySelector('.child'), null)
})

test('removing one {{#each}} row destroys only its component', async () => {
  const page = `
page P

state
  names: ["a", "b", "c"]

action
  dropB() {
    this.names.splice(1, 1)
  }

template
  <div>
    <button id="drop" onclick="{{ dropB() }}">drop</button>
    <ul>{{#each name in names}}<Child name="{{ name }}" />{{/each}}</ul>
  </div>
`
  const dom = await loadDocument((await renderPageDocument(page, { Child }, options)).replace('<head>', '<head><script>window.__log = []</script>'))
  await settle()
  dom.window.__log.length = 0
  const kept = dom.window.document.querySelectorAll('.child')[2]
  click(dom, '#drop')
  assert.deepEqual([...dom.window.__log], ['mount cleanup b', 'destroy b'])
  const now = [...dom.window.document.querySelectorAll('.child')]
  assert.deepEqual(now.map((li) => li.textContent), ['a', 'c'])
  assert.equal(now[1], kept)
})

test('a component prop inside a keyed row follows the replaced item', async () => {
  const page = `
page P

state
  posts: [{ id: 1, title: "old" }]

action
  reload() {
    this.posts = [{ id: 1, title: "new" }, { id: 2, title: "two" }]
  }

template
  <div>
    <button id="reload" onclick="{{ reload() }}">reload</button>
    <ul>{{#each post in posts key post.id}}<Child name="{{ post.title }}" />{{/each}}</ul>
  </div>
`
  const dom = await loadDocument((await renderPageDocument(page, { Child }, options)).replace('<head>', '<head><script>window.__log = []</script>'))
  await settle()
  const first = dom.window.document.querySelector('.child')
  click(dom, '#reload')
  await settle()
  const now = [...dom.window.document.querySelectorAll('.child')]
  assert.deepEqual(now.map((li) => li.textContent), ['new', 'two'])
  assert.equal(now[0], first, 'same row, same component')
  assert.deepEqual([...dom.window.__log], ['mount old', 'mount two'])
})

test('computed values are cached and nextTick() waits for the DOM inside a handler', async () => {
  const page = `
page P

state
  items: [1, 2, 3]
  shown: ""

computed
  total() {
    window.__runs = (window.__runs ?? 0) + 1
    return this.items.reduce((a, b) => a + b, 0)
  }

action
  async add() {
    this.items.push(4)
    await nextTick()
    this.shown = document.getElementById("total").textContent
  }

template
  <div>
    <button id="add" onclick="{{ add() }}">add</button>
    <span id="total">{{ total }}</span>
    <span id="again">{{ total * 2 }}</span>
    <span id="shown">{{ shown }}</span>
  </div>
`
  const dom = await loadDocument(await renderPageDocument(page, {}, options))
  const doc = dom.window.document
  assert.equal(doc.getElementById('total').textContent, '6')
  assert.equal(doc.getElementById('again').textContent, '12')
  assert.equal(dom.window.__runs, 1, 'two reads, one computation')
  click(dom, '#add')
  await settle()
  assert.equal(doc.getElementById('total').textContent, '10')
  assert.equal(dom.window.__runs, 2)
  assert.equal(doc.getElementById('shown').textContent, '10', 'the action saw the updated DOM')
})

test('a prop or method named onDestroy is still a name, not the section', async () => {
  const { Parser } = await import('./parser/Parser.js')
  const { Lexer } = await import('./lexer/Lexer.js')
  const page = new Parser(new Lexer('props\n  onDestroy: () => void\n\naction\n  onDestroy() {\n    return 1\n  }\n').tokenize()).parse()
  assert.equal(page.props[0].name, 'onDestroy')
  assert.equal(page.onDestroy, null)
})
