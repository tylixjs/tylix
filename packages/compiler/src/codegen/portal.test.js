// <Portal to="…">: content built where the tag is, placed in another
// element (portalBlock in runtime/reactive.js). Server rendering and
// adoption are in ssr/renderOnServer.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { renderPageDocument } from '../renderPageDocument.js'

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

async function open(html) {
  const warnings = []
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/',
    pretendToBeVisual: true,
    beforeParse(w) {
      w.matchMedia = () => ({ matches: false })
      w.Response = Response
      w.console.warn = (...a) => warnings.push(a.join(' '))
    },
  })
  await new Promise((resolve) => dom.window.addEventListener('load', resolve))
  await tick(20)
  return { w: dom.window, $: (s) => dom.window.document.querySelector(s), $$: (s) => [...dom.window.document.querySelectorAll(s)], warnings }
}

const PAGE = `page Dialogs

state
  open: false
  count: 0
  where: "#a"

template
  <main id="page">
    <button id="toggle" onclick="{{ open = !open }}">toggle</button>
    <button id="move" onclick="{{ where = '#b' }}">move</button>
{{#if open}}
    <Portal to="body">
      <div class="modal"><Counter start="{{ count }}" /><button id="more" onclick="{{ count++ }}">{{ count }}</button></div>
    </Portal>
{{/if}}
    <Portal to="{{ where }}"><b class="tag">{{ count }}</b></Portal>
  </main>
  <section id="a"></section>
  <section id="b"></section>
`
const Counter = `component Counter

props
  start: number

state
  n: 0

template
  <i class="counter">{{ start }}</i>
`

test('the content goes into the target, follows the page and goes with its block', async () => {
  const html = await renderPageDocument(PAGE, { Counter })
  const { $, $$, warnings } = await open(html)
  assert.equal($$('.modal').length, 0)
  assert.equal($('#a .tag').textContent, '0', 'a dynamic target')

  $('#toggle').click()
  await tick()
  const modal = $('.modal')
  assert.ok(modal, 'shown')
  assert.equal(modal.parentNode, $('body'), 'in the target, not in #page')
  assert.equal($('#page .modal'), null)

  // State and components work as where the tag is.
  $('#more').click()
  await tick()
  assert.equal($('#more').textContent, '1')
  assert.equal($('.modal .counter').textContent, '1')
  assert.equal($('#a .tag').textContent, '1')

  // A new target builds it again there.
  $('#move').click()
  await tick()
  assert.equal($('#a .tag'), null)
  assert.equal($('#b .tag').textContent, '1')

  // The {{#if}} removes it from the target.
  $('#toggle').click()
  await tick(10)
  assert.equal($$('.modal').length, 0)
  assert.deepEqual(warnings, [])
})

test('a target that does not exist warns and shows nothing', async () => {
  const html = await renderPageDocument(`page P\n\ntemplate\n  <Portal to="#nowhere"><p id="lost">x</p></Portal><p id="here">here</p>\n`, {})
  const { $, warnings } = await open(html)
  assert.equal($('#lost'), null)
  assert.equal($('#here').textContent, 'here', 'the rest of the page renders')
  assert.deepEqual(warnings, ['Tylix: <Portal> at line 1: no element matches "#nowhere"; its content is not shown.'])
})

test('mistakes are compile errors', async () => {
  await assert.rejects(() => renderPageDocument(`page P\n\ntemplate\n  <Portal><p>x</p></Portal>\n`, {}), /<Portal> needs "to", a selector or an element: <Portal to="body"> \(line 1\)/)
  await assert.rejects(() => renderPageDocument(`page P\n\ntemplate\n  <Portal to="body" class="x"><p>x</p></Portal>\n`, {}), /<Portal> takes only "to"/)
  await assert.rejects(
    () => renderPageDocument(`page P\n\ntemplate\n  <p></p>\n`, { Portal: `component Portal\n\ntemplate\n  <p></p>\n` }),
    /A component is called Portal, which is the built-in <Portal to="...">: rename the component\./,
  )
})

test('a portal in static markup, with scoped styles', async () => {
  const html = await renderPageDocument(`page P\n\ntemplate\n  <div class="wrap"><span>a</span><Portal to="body"><p class="out">x</p></Portal></div>\n\nstyle scoped\n  .out { color: red }\n`, {})
  const { $, warnings } = await open(html)
  assert.equal($('.wrap').outerHTML.replace(/ data-t-\w+=""/g, ''), '<div class="wrap"><span>a</span><!--portal--></div>')
  const out = $('body > p.out')
  assert.ok(out, 'placed in body')
  assert.ok([...out.attributes].some((a) => a.name.startsWith('data-t-')), 'scoped like the rest of the page')
  assert.deepEqual(warnings, [])
})

test('the checker reads the portal target and content, and persist fields as state', async () => {
  const { typecheckPage } = await import('../typecheckPage.js')
  const diagnostics = typecheckPage(`page P

state
  draft(string): "" persist
  where(string): "body" persist session

template
  <Portal to="{{ where }}"><p>{{ draft.toFixed(2) }}</p></Portal>
`)
  const messages = diagnostics.map((d) => d.message)
  assert.equal(messages.length, 1, messages.join('\n'))
  assert.match(messages[0], /Property 'toFixed' does not exist on type 'string'/)
})

test('content leaving with a transition stays in the target until it ends', async () => {
  const html = await renderPageDocument(`page P

state
  open: true

template
  <button id="t" onclick="{{ open = !open }}">t</button>
{{#if open}}
  <Portal to="body"><div class="modal" transition:fade>m</div></Portal>
{{/if}}
`, {})
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/',
    pretendToBeVisual: true,
    beforeParse(w) {
      w.matchMedia = () => ({ matches: false })
      w.Response = Response
      // Web Animations, as far as the runtime uses them.
      const running = new WeakMap()
      w.Element.prototype.animate = function () {
        let done
        const animation = { finished: new Promise((resolve) => (done = resolve)), cancel() {}, playState: 'running' }
        running.set(this, [animation])
        setTimeout(() => {
          running.delete(this)
          done()
        }, 40)
        return animation
      }
      w.Element.prototype.getAnimations = function () {
        return [this, ...this.querySelectorAll('*')].flatMap((el) => running.get(el) ?? [])
      }
    },
  })
  await new Promise((resolve) => dom.window.addEventListener('load', resolve))
  await tick(20)
  const $ = (s) => dom.window.document.querySelector(s)
  assert.ok($('body > .modal'))
  $('#t').click()
  await tick(10)
  assert.ok($('body > .modal'), 'still there while it fades')
  await tick(60)
  assert.equal($('.modal'), null, 'gone once it ended')
})

test('components in a portal inject what is provided around the tag', async () => {
  const html = await renderPageDocument(`page P

state
  where: "#one"

provide
  theme: "dark"

template
  <button id="move" onclick="{{ where = '#two' }}">move</button>
  <div id="one"></div><div id="two"></div>
  <Portal to="{{ where }}"><Themed /></Portal>
`, { Themed: `component Themed\n\ninject\n  theme(string): "none"\n\ntemplate\n  <b class="themed">{{ theme }}</b>\n` })
  const { $, warnings } = await open(html)
  assert.equal($('#one .themed').textContent, 'dark')
  $('#move').click()
  await tick()
  assert.equal($('#two .themed').textContent, 'dark', 'also when built again in a new target')
  assert.deepEqual(warnings, [])
})
