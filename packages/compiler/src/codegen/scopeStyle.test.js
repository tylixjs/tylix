// Scoped styles (`style scoped`): the selector rewriter, the attribute on
// template elements (cloned and built node by node), the section line,
// and a page with a component end to end.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { scopeAttribute, scopeCss, scopeTemplate } from './scopeStyle.js'
import { generateTemplate } from './generateTemplate.js'
import { parseTemplate } from '../parser/parseTemplate.js'
import { parsePageFile } from '../parser/parsePageFile.js'
import { parseComponentFile } from '../parser/parseComponentFile.js'
import { renderPageDocument } from '../renderPageDocument.js'
import { reactive, effect, batch, ifBlock, eachBlock, awaitBlock, lazyBlock, clearRange, __tylixFail, __tylixClone, __tylixMarkup } from '../runtime/reactive.js'

const A = 'data-t-x'

test('scopeCss puts the attribute on the last compound of each selector', () => {
  const cases = [
    ['.card h2 { color: red; }', '.card h2[data-t-x] { color: red; }'],
    ['.a, .b > .c, .d + .e ~ f {}', '.a[data-t-x], .b > .c[data-t-x], .d + .e ~ f[data-t-x] {}'],
    ['a:hover::after, .b:before { content: "x;}{" }', 'a:hover[data-t-x]::after, .b[data-t-x]:before { content: "x;}{" }'],
    ['input[type="text i"] {}', 'input[type="text i"][data-t-x] {}'],
    ['.a:not(.b, .c) .d:is(.e) {}', '.a:not(.b, .c) .d:is(.e)[data-t-x] {}'],
    ['* {}', '*[data-t-x] {}'],
    ['.x\\:y {}', '.x\\:y[data-t-x] {}'],
    ['.a{b:c}\n\n.d\n{e:f}', '.a[data-t-x]{b:c}\n\n.d[data-t-x]\n{e:f}'],
    ['.a { background: url(data:image/png;base64,AA) }', '.a[data-t-x] { background: url(data:image/png;base64,AA) }'],
  ]
  for (const [css, want] of cases) assert.equal(scopeCss(css, A), want, css)
})

test('scopeCss: :global() opts a compound out', () => {
  const cases = [
    [':global(.dark) .card {}', '.dark .card[data-t-x] {}'],
    ['.list :global(li) {}', '.list[data-t-x] li {}'],
    [':global(body) { margin: 0 }', 'body { margin: 0 }'],
    [':global(.a .b), .c {}', '.a .b, .c[data-t-x] {}'],
    ['a:global(.dark) {}', 'a.dark[data-t-x] {}'],
  ]
  for (const [css, want] of cases) assert.equal(scopeCss(css, A), want, css)
})

test('scopeCss walks rule blocks and leaves the other at-rules alone', () => {
  assert.equal(
    scopeCss('@media (min-width: 600px) { .a > .b { x: y } }', A),
    '@media (min-width: 600px) { .a > .b[data-t-x] { x: y } }',
  )
  assert.equal(
    scopeCss('@supports (display: grid) { @container (width > 1px) { .z {} } }', A),
    '@supports (display: grid) { @container (width > 1px) { .z[data-t-x] {} } }',
  )
  const untouched = [
    '@keyframes spin { from { a: b } to { c: d } }',
    '@font-face { font-family: X; src: url("a;b.woff") }',
    '@import url("x.css");',
    '@layer base, theme;',
    '@page { margin: 1cm }',
  ]
  for (const css of untouched) assert.equal(scopeCss(css, A), css)
})

test('scopeCss: nested rules, where & is the parent', () => {
  assert.equal(
    scopeCss('.a { color: red; &:hover { c: d } .b { e: f } & .c {} > .d {} @media (x) { color: blue } }', A),
    '.a[data-t-x] { color: red; &:hover { c: d } .b[data-t-x] { e: f } & .c[data-t-x] {} > .d[data-t-x] {} @media (x) { color: blue } }',
  )
})

test('scopeCss keeps comments between rules and survives a stray }', () => {
  assert.equal(scopeCss('/* head */\n.a {}', A), '/* head */\n.a[data-t-x] {}')
  assert.equal(scopeCss('.a {}\n}\n.b {}', A), '.a[data-t-x] {}\n}\n.b[data-t-x] {}')
  assert.equal(scopeCss('.a { color: red', A), '.a[data-t-x] { color: red')
})

test('scopeAttribute is a data- attribute from the file text', () => {
  assert.match(scopeAttribute('component A'), /^data-t-[0-9a-f]{8}$/)
  assert.equal(scopeAttribute('x'), scopeAttribute('x'))
  assert.notEqual(scopeAttribute('x'), scopeAttribute('y'))
})

function render(source, state, clone) {
  const nodes = scopeTemplate(parseTemplate(source), A)
  const { code, rootVar } = generateTemplate(nodes, { clone })
  const { document } = new JSDOM().window
  const instance = reactive(structuredClone(state))
  const fn = new Function(
    'document', 'effect', 'instance', 'components', 'batch', 'ifBlock', 'eachBlock', 'awaitBlock', 'lazyBlock', 'clearRange', '__tylixFail', '__tylixClone', '__tylixMarkup',
    `${code}\nreturn ${rootVar};`,
  )
  const components = {
    Box: {
      mount(doc, props) {
        const el = doc.createElement('aside')
        el.appendChild(props.__slots.default(doc))
        return { node: el }
      },
    },
  }
  const host = document.createElement('div')
  host.appendChild(fn(document, effect, instance, components, batch, ifBlock, eachBlock, awaitBlock, lazyBlock, clearRange, __tylixFail, __tylixClone, __tylixMarkup))
  return { host, instance }
}

test('scopeTemplate tags every element, in blocks and slot content, cloned or not', () => {
  const source = `<div class="a"><p>{{ n }}</p>{{#if on}}<b>yes</b>{{#else}}<i>no</i>{{/if}}<ul>{{#each x in xs}}<li>{{ x }}</li>{{/each}}</ul><table><tr><td>c</td></tr></table><svg><path d="M0 0"></path></svg><Box><em>slot</em></Box>{{@html "<u>raw</u>"}}</div>`
  for (const clone of [true, false]) {
    const { host, instance } = render(source, { n: 1, on: true, xs: [1, 2] }, clone)
    const tagged = [...host.querySelectorAll(`[${A}]`)].map((el) => el.localName)
    assert.deepEqual(tagged.sort(), ['b', 'div', 'em', 'li', 'li', 'p', 'path', 'svg', 'table', 'td', 'tr', 'ul'].sort(), `clone: ${clone}`)
    // The component's own element and {{@html}} markup are not the file's.
    assert.equal(host.querySelector('aside').hasAttribute(A), false)
    assert.equal(host.querySelector('u').hasAttribute(A), false)
    instance.on = false
    instance.xs.push(3)
    assert.equal(host.querySelector('i').hasAttribute(A), true)
    assert.equal(host.querySelectorAll(`li[${A}]`).length, 3)
  }
})

test('style scoped / style global on the section line', () => {
  const page = (styleLine) => `page P\n\ntemplate\n  <p>x</p>\n\n${styleLine}\n  p { color: red }\n`
  assert.equal(parsePageFile(page('style')).styleMode, 'global')
  assert.equal(parsePageFile(page('style global')).styleMode, 'global')
  const scoped = parsePageFile(page('style scoped'))
  assert.equal(scoped.styleMode, 'scoped')
  assert.equal(scoped.style, 'p { color: red }')
  assert.equal(parsePageFile(page('style scoped  \r')).styleMode, 'scoped')
  assert.throws(() => parsePageFile(page('style scope')), /Unknown style option "scope"/)

  const comp = parseComponentFile(`component C\n\ntemplate\n  <p>x</p>\n\nstyle scoped\n  p { color: red }\n`)
  assert.equal(comp.styleMode, 'scoped')
  assert.equal(comp.style, 'p { color: red }')
  assert.equal(comp.template, '<p>x</p>')
})

const Card = `
component Card

template
  <div class="card"><h2>card</h2><slot /></div>

style scoped
  .card { border: 1px solid }
  h2 { color: blue }
`

const Plain = `
component Plain

template
  <div class="plain"><h2>plain</h2></div>

style
  .plain h2 { color: green }
`

const Home = `
page Home

template
  <main><h2>page</h2><Card><h2 class="passed">passed in</h2></Card><Plain /></main>

style scoped
  h2 { color: red }
`

function loadDocument(html) {
  return new Promise((resolve) => {
    const dom = new JSDOM(html, { runScripts: 'dangerously', url: 'http://localhost' })
    dom.window.document.addEventListener('DOMContentLoaded', () => setTimeout(() => resolve(dom), 0))
  })
}

test('a page and a component each style only their own elements', async () => {
  const html = await renderPageDocument(Home, { Card, Plain }, {
    stylesheets: [],
    headFile: '/nonexistent',
    shellFile: '/nonexistent',
    loadingFile: '/nonexistent',
  })
  const page = scopeAttribute(Home)
  const card = scopeAttribute(Card)
  const css = /<style data-tylix-style>([\s\S]*?)<\/style>/.exec(html)[1]
  assert.match(css, new RegExp(`h2\\[${page}\\] \\{ color: red \\}`))
  assert.match(css, new RegExp(`\\.card\\[${card}\\] \\{ border: 1px solid \\}`))
  assert.match(css, new RegExp(`h2\\[${card}\\] \\{ color: blue \\}`))
  assert.match(css, /\n {2}\.plain h2 \{ color: green \}|\.plain h2 \{ color: green \}/)

  const { document } = (await loadDocument(html)).window
  const color = (el) => document.defaultView.getComputedStyle(el).color
  const [pageH2, cardH2, passedH2, plainH2] = ['main > h2', '.card > h2', 'h2.passed', '.plain h2'].map((s) => document.querySelector(s))
  assert.equal(color(pageH2), 'rgb(255, 0, 0)')
  assert.equal(color(cardH2), 'rgb(0, 0, 255)')
  // Slot content is the page's: the page's style applies, the card's not.
  assert.equal(color(passedH2), 'rgb(255, 0, 0)')
  assert.equal(color(plainH2), 'rgb(0, 128, 0)')
  assert.equal(document.querySelector('.plain').attributes.length, 1)
})
