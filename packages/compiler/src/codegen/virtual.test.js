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
  // `virtual` alone: rows measured as they render.
  const measured = parseTemplate('{{#each r in items key r.id virtual}}x{{/each}}')[0]
  assert.equal(measured.measured, true)
  assert.equal(measured.virtual, undefined)
  assert.equal(measured.key.type, 'MemberExpression')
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

// A layout for jsdom, which has none: the scroller's children stack from
// its top, each as tall as its data-h (rows) or style.height (spacers).
function fakeLayout(window, scroller, viewHeight) {
  let scrollTop = 0
  Object.defineProperty(scroller, 'scrollTop', { get: () => scrollTop, set: (v) => (scrollTop = Math.max(0, v)), configurable: true })
  Object.defineProperty(scroller, 'clientHeight', { value: viewHeight, configurable: true })
  scroller.getBoundingClientRect = () => ({ top: 0, bottom: viewHeight, left: 0, width: 300, height: viewHeight })
  const heightOf = (el) => (el.dataset.h ? Number(el.dataset.h) : parseFloat(el.style.height) || 0)
  const original = window.Element.prototype.getBoundingClientRect
  window.Element.prototype.getBoundingClientRect = function () {
    if (this.parentNode !== scroller) return original.call(this)
    let y = -scrollTop
    for (const el of scroller.children) {
      if (el === this) break
      y += heightOf(el)
    }
    return { top: y, bottom: y + heightOf(this), left: 0, width: 300, height: heightOf(this) }
  }
  const originalRects = window.Element.prototype.getClientRects
  window.Element.prototype.getClientRects = function () {
    return this.parentNode === scroller ? [this.getBoundingClientRect()] : originalRects.call(this)
  }
  return { get scrollTop() { return scrollTop }, scrollTo(v) { scrollTop = v; scroller.dispatchEvent(new window.Event('scroll')) } }
}

function withFrames(fn) {
  globalThis.requestAnimationFrame = (f) => {
    frames.push(f)
    return frames.length
  }
  globalThis.cancelAnimationFrame = () => {}
  try {
    return fn()
  } finally {
    delete globalThis.requestAnimationFrame
    delete globalThis.cancelAnimationFrame
    frames = []
  }
}

// Rows 20, 60, 20, 60, ... pixels tall: 40 on average.
const mixed = (n) => Array.from({ length: n }, (_, i) => ({ id: i, h: i % 2 ? 60 : 20 }))
const shownIds = (el) => Array.from(el.querySelectorAll('p'), (p) => Number(p.textContent))

test('virtual alone: the first build guesses 40 px a row; the rows are then measured', () => {
  withFrames(() => {
    const { host, window } = render('<div style="overflow-y: auto">{{#each r in items key r.id virtual}}<p data-h="{{ r.h }}">{{ r.id }}</p>{{/each}}</div>', { items: mixed(1000) })
    const scroller = host.firstChild
    const [top, bottom] = scroller.querySelectorAll('div[aria-hidden="true"]')
    // The same rows the server renders: ~1,000 px at 40 px, 5 more.
    assert.equal(shownIds(scroller).length, 30)
    assert.equal(bottom.style.height, `${970 * 40}px`)
    fakeLayout(window, scroller, 200)
    flushFrames() // attach: measure the 30 rows, then the window for 200 px
    flushFrames()
    // 200 px holds rows 0..5 (20+60+20+60+20+60 = 240), 5 more after.
    assert.deepEqual(shownIds(scroller).slice(0, 3), [0, 1, 2])
    assert.ok(shownIds(scroller).length < 30, `shown ${shownIds(scroller).length}`)
    assert.equal(top.style.height, '0px')
    // The rows not shown count as the average of the measured ones (40).
    const shown = shownIds(scroller).length
    const measuredBelow = 30 - shown // measured rows past the window: their own heights
    assert.ok(measuredBelow > 0)
    const known = mixed(30).slice(shown).reduce((sum, r) => sum + r.h, 0)
    assert.equal(bottom.style.height, `${known + (1000 - 30) * 40}px`)
  })
})

test('virtual alone: scrolling finds rows by their measured offsets', () => {
  withFrames(() => {
    const { host, window } = render('<div style="overflow-y: auto">{{#each r in items key r.id virtual}}<p data-h="{{ r.h }}">{{ r.id }}</p>{{/each}}</div>', { items: mixed(1000) })
    const scroller = host.firstChild
    const layout = fakeLayout(window, scroller, 200)
    flushFrames()
    flushFrames()
    // Row 100 starts at 50 * 80 = 4,000 px once rows are 20/60 measured;
    // until then the rows past the first 30 are guessed at 40: the same.
    layout.scrollTo(4000)
    flushFrames()
    flushFrames()
    const ids = shownIds(scroller)
    assert.ok(ids.includes(100), `rows ${ids[0]}..${ids.at(-1)}`)
    assert.ok(ids[0] >= 90 && ids[0] <= 100, `first ${ids[0]}`)
    // The rows in view are those the scroll position reaches.
    const inView = Array.from(scroller.querySelectorAll('p')).filter((p) => {
      const box = p.getBoundingClientRect()
      return box.bottom > 0 && box.top < 200
    })
    assert.ok(inView.length >= 4, `in view ${inView.length}`)
    const top = scroller.querySelector('div[aria-hidden="true"]')
    // The spacer above holds the rows above the window, near 40 px each.
    assert.ok(Math.abs(parseFloat(top.style.height) - ids[0] * 40) < ids[0] * 2, top.style.height)
  })
})

test('virtual alone: when rows above the view turn out taller, the view stays on what it showed', () => {
  withFrames(() => {
    // Every row is 100 px: the guess (40) is far off.
    const items = Array.from({ length: 500 }, (_, i) => ({ id: i, h: 100 }))
    const { host, window } = render('<div style="overflow-y: auto">{{#each r in items key r.id virtual}}<p data-h="{{ r.h }}">{{ r.id }}</p>{{/each}}</div>', { items })
    const scroller = host.firstChild
    const layout = fakeLayout(window, scroller, 300)
    flushFrames()
    flushFrames()
    // Jump far down: the rows there are rendered, measured at 100 px,
    // and what the visitor looks at keeps its place on screen.
    layout.scrollTo(8000)
    for (let i = 0; i < 6; i++) flushFrames()
    const visible = Array.from(scroller.querySelectorAll('p')).filter((p) => {
      const box = p.getBoundingClientRect()
      return box.bottom > 0 && box.top < 300
    })
    assert.ok(visible.length >= 3, `visible ${visible.length}`)
    const first = Number(visible[0].textContent)
    const box = visible[0].getBoundingClientRect()
    // The spacer above holds the rows above the window at their sizes,
    // so the rows in view sit where their offsets say.
    const [top] = scroller.querySelectorAll('div[aria-hidden="true"]')
    const firstShown = shownIds(scroller)[0]
    assert.equal(Math.round(parseFloat(top.style.height) + (first - firstShown) * 100 - layout.scrollTop), Math.round(box.top))
  })
})

test('virtual alone: a list that isn\'t laid out (display: none) keeps its first rows', () => {
  withFrames(() => {
    const { host } = render('<div style="overflow-y: auto">{{#each r in items key r.id virtual}}<p>{{ r.id }}</p>{{/each}}</div>', { items: mixed(500) })
    flushFrames()
    flushFrames()
    assert.deepEqual(shownIds(host.firstChild).slice(0, 2), [0, 1])
    assert.equal(shownIds(host.firstChild).length, 30)
  })
})

test('virtual alone in a component page: the server and the browser show the same first rows', () => {
  const { host } = render('<ul>{{#each r in items virtual}}<li>{{ r.id }}</li>{{/each}}</ul>', { items: mixed(100) })
  assert.equal(host.querySelectorAll('li:not([aria-hidden])').length, 30)
  assert.equal(host.querySelectorAll('li[aria-hidden="true"]').length, 2)
})
