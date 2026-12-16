// Virtual lists: {{#each row in rows key row.id virtual 32}}.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { generateTemplate } from './generateTemplate.js'
import { parseTemplate } from '../parser/parseTemplate.js'
import {
  reactive, effect, batch, ifBlock, eachBlock, awaitBlock, lazyBlock, clearRange, __tylixFail, __tylixClone, renderSnippet, tryBlock,
} from '../runtime/reactive.js'
import { typecheckPage } from '../typecheckPage.js'

// requestAnimationFrame, run by hand.
let frames = []
function flushFrames() {
  const run = frames
  frames = []
  for (const fn of run) fn()
}

function render(source, state) {
  const { window } = new JSDOM()
  const { document } = window
  const { code, rootVar } = generateTemplate(parseTemplate(source))
  const instance = reactive(state)
  const fn = new Function(
    'document', 'effect', 'instance', 'components', 'batch', 'ifBlock', 'eachBlock', 'awaitBlock', 'lazyBlock', 'clearRange', '__tylixFail', '__tylixClone', 'renderSnippet', 'tryBlock',
    `${code}\nreturn ${rootVar};`,
  )
  const host = document.createElement('div')
  document.body.appendChild(host)
  host.appendChild(fn(document, effect, instance, {}, batch, ifBlock, eachBlock, awaitBlock, lazyBlock, clearRange, __tylixFail, __tylixClone, renderSnippet, tryBlock))
  return { host, instance, window, document }
}

const rows = (n) => Array.from({ length: n }, (_, i) => ({ id: i, name: `row ${i}` }))
const texts = (el, tag) => Array.from(el.querySelectorAll(tag), (n) => n.textContent)

test('the first build shows the first ~1,000 pixels of rows, with a spacer for the rest', () => {
  const { host } = render('<div>{{#each r in items key r.id virtual 32}}<p>{{ r.name }}</p>{{/each}}</div>', { items: rows(10000) })
  const list = host.firstChild
  const shown = texts(list, 'p')
  assert.equal(shown.length, Math.ceil(1000 / 32) + 5)
  assert.equal(shown[0], 'row 0')
  const spacers = list.querySelectorAll('div[aria-hidden="true"]')
  assert.equal(spacers.length, 2)
  assert.equal(spacers[0].style.height, '0px')
  assert.equal(spacers[1].style.height, `${(10000 - shown.length) * 32}px`)
})

test('scrolling moves the window; indexes stay those of the whole list', () => {
  globalThis.requestAnimationFrame = (fn) => {
    frames.push(fn)
    return frames.length
  }
  globalThis.cancelAnimationFrame = () => {}
  try {
    const { host, window } = render(
      '<div style="overflow-y: auto">{{#each r, i in items key r.id virtual 20}}<p>{{ i }}:{{ r.name }}</p>{{/each}}</div>',
      { items: rows(1000) },
    )
    const scroller = host.firstChild
    const top = scroller.querySelector('div[aria-hidden="true"]')
    let scrolled = 0
    scroller.getBoundingClientRect = () => ({ top: 0, left: 0, width: 300, height: 200 })
    Object.defineProperty(scroller, 'clientHeight', { value: 200 })
    top.getBoundingClientRect = () => ({ top: -scrolled, left: 0, width: 300, height: 0 })
    flushFrames() // attach + measure: rows 0..15 (200 px of 20 px rows, 5 more)
    assert.deepEqual(texts(scroller, 'p').slice(0, 2), ['0:row 0', '1:row 1'])
    assert.equal(texts(scroller, 'p').length, 15)

    scrolled = 4000 // row 200 at the top
    scroller.dispatchEvent(new window.Event('scroll'))
    flushFrames()
    const shown = texts(scroller, 'p')
    assert.equal(shown[0], '195:row 195')
    assert.equal(shown.at(-1), '214:row 214')
    const spacers = scroller.querySelectorAll('div[aria-hidden="true"]')
    assert.equal(spacers[0].style.height, `${195 * 20}px`)
    assert.equal(spacers[1].style.height, `${(1000 - 215) * 20}px`)
  } finally {
    delete globalThis.requestAnimationFrame
    delete globalThis.cancelAnimationFrame
    frames = []
  }
})

test('changes to the list update the window: rows removed, a shorter list, an empty one', () => {
  const { host, instance } = render('<ul>{{#each r in items key r.id virtual 50}}<li>{{ r.name }}</li>{{#else}}<li>none</li>{{/each}}</ul>', {
    items: rows(100),
  })
  const list = host.firstChild
  const first = list.querySelectorAll('li:not([aria-hidden])')[1]
  instance.items.splice(0, 1)
  const shown = texts(list, 'li:not([aria-hidden])')
  assert.equal(shown[0], 'row 1')
  assert.equal(list.querySelectorAll('li:not([aria-hidden])')[0], first, 'kept rows keep their DOM')
  instance.items = rows(3)
  assert.deepEqual(texts(list, 'li:not([aria-hidden])'), ['row 0', 'row 1', 'row 2'])
  instance.items = []
  assert.deepEqual(texts(list, 'li:not([aria-hidden])'), ['none'])
  const spacers = list.querySelectorAll('li[aria-hidden="true"]')
  assert.equal(spacers.length, 2, 'spacers in a list are <li>s')
  assert.equal(spacers[1].style.height, '0px')
})

test('in a table the spacers are rows', () => {
  const { host } = render('<table><tbody>{{#each r in items virtual 30}}<tr><td>{{ r.name }}</td></tr>{{/each}}</tbody></table>', { items: rows(200) })
  const spacers = host.querySelectorAll('tr[aria-hidden="true"]')
  assert.equal(spacers.length, 2)
  assert.equal(spacers[0].firstChild.getAttribute('colspan'), '1000')
})

test('header errors', () => {
  assert.throws(() => parseTemplate('{{#each r in items virtual}}x{{/each}}'), /Invalid \{\{#each\}\} header|needs the height of a row/)
  // `virtual` as a name is still a list.
  const nodes = parseTemplate('{{#each r in virtual}}x{{/each}}')
  assert.equal(nodes[0].virtual, undefined)
  assert.equal(nodes[0].iterable.name, 'virtual')
})

test('typecheck: the row height must be a number', () => {
  const page = (h) => `page P\n\nstate\n  items: [1, 2]\n  h(${h.startsWith('"') ? 'string' : 'number'}): ${h}\n\ntemplate\n  <div>{{#each n in items virtual h}}{{ n }}{{/each}}</div>\n`
  assert.deepEqual(typecheckPage(page('32')).map((d) => d.message), [])
  const bad = typecheckPage(page('"tall"')).map((d) => d.message)
  assert.ok(bad.some((m) => /number/.test(m)), bad.join('\n'))
})
