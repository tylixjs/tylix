// `persist` state: kept in localStorage / sessionStorage across reloads
// (persistOf in runtime/reactive.js). Adoption of a server render is in
// ssr/renderOnServer.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { Lexer } from '../lexer/Lexer.js'
import { Parser } from '../parser/Parser.js'
import { renderPageDocument } from '../renderPageDocument.js'

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

async function open(html, before = () => {}) {
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/',
    pretendToBeVisual: true,
    beforeParse(w) {
      w.matchMedia = () => ({ matches: false })
      w.Response = Response
      before(w)
    },
  })
  await new Promise((resolve) => dom.window.addEventListener('load', resolve))
  await tick(20)
  return { w: dom.window, $: (s) => dom.window.document.querySelector(s) }
}

const PAGE = `page Notes

state
  draft: "" persist
  tags: [] persist session
  count: 0

action
  add() {
    this.tags.push("x")
    this.count++
  }

template
  <input bind:value="{{ draft }}"><p>{{ draft }}|{{ tags.join(",") }}|{{ count }}</p>
  <button onclick="{{ add() }}">add</button>
  <Side />
`
const Side = `component Side

state
  open: true persist

template
  <aside>{{ open ? "open" : "shut" }}</aside>
  <button id="toggle" onclick="{{ open = !open }}">toggle</button>
`

test('saved values are read back when the page is made, and saved again as they change', async () => {
  const html = await renderPageDocument(PAGE, { Side })
  const { w, $ } = await open(html, (w) => {
    w.localStorage.setItem('tylix:Notes.draft', '"kept"')
    w.localStorage.setItem('tylix:Side.open', 'false')
  })
  assert.equal($('p').textContent, 'kept||0')
  assert.equal($('input').value, 'kept')
  assert.equal($('aside').textContent, 'shut', 'components persist too')
  assert.equal(w.sessionStorage.getItem('tylix:Notes.tags'), null, 'reading back writes nothing')

  // A change inside an array is saved too.
  $('button').click()
  await tick()
  assert.equal($('p').textContent, 'kept|x|1')
  assert.equal(w.sessionStorage.getItem('tylix:Notes.tags'), '["x"]')
  assert.equal(w.localStorage.getItem('tylix:Notes.count'), null, 'only persist fields are saved')

  $('input').value = 'typed'
  $('input').dispatchEvent(new w.Event('input'))
  await tick()
  assert.equal(w.localStorage.getItem('tylix:Notes.draft'), '"typed"')
  $('#toggle').click()
  await tick()
  assert.equal(w.localStorage.getItem('tylix:Side.open'), 'true')
})

test('a value that is not JSON, or storage that throws, leaves the initial value', async () => {
  const html = await renderPageDocument(PAGE, { Side })
  const broken = await open(html, (w) => w.localStorage.setItem('tylix:Notes.draft', 'not json'))
  assert.equal(broken.$('p').textContent, '||0')

  const blocked = await open(html, (w) => {
    Object.defineProperty(w, 'localStorage', {
      get() {
        throw new Error('blocked')
      },
    })
  })
  assert.equal(blocked.$('p').textContent, '||0')
  blocked.$('button').click()
  await tick()
  assert.equal(blocked.$('p').textContent, '|x|1', 'the page works without storage')
})

test('only a page or component state can persist', () => {
  const parse = (source) => new Parser(new Lexer(source).tokenize()).parse()
  assert.equal(parse('state\n  a: 1 persist\n  b: 2 persist session\n  c: 3\n').state.map((s) => s.persist ?? null).join(), 'local,session,')
  assert.throws(() => parse('provide\n  theme: "dark" persist\n'), /theme \(line 2\): only a page's or component's own state can persist\./)
  assert.throws(
    () => new Parser(new Lexer('capability Cart\n\nstate\n  items: [] persist\n').tokenize()).parseCapability(),
    /items \(line 4\): only a page's or component's own state can persist; a capability keeps its state itself/,
  )
})
