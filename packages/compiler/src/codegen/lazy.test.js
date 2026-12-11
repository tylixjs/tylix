// <Component lazy>: mounted when it comes into view, in a real (jsdom)
// page with a stand-in IntersectionObserver.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { renderPageDocument } from '../renderPageDocument.js'

const Chart = `
component Chart

props
  label: string

state
  clicks: 0

onMount {
  window.__mounted.push(this.label)
}

onDestroy {
  window.__destroyed.push(this.label)
}

template
  <div class="chart"><h3>{{ label }}</h3><button class="hit" onclick="{{ clicks = clicks + 1 }}">{{ clicks }}</button></div>
`

const Page = `page P

state
  n: 1
  show: true

template
  <main>
    <button id="inc" onclick="{{ n = n + 1 }}">+</button>
    <button id="hide" onclick="{{ show = !show }}">hide</button>
    {{#if show}}<section id="s"><Chart lazy label="chart {{ n }}" /></section>{{/if}}
    <footer id="f">end</footer>
  </main>
`

// `observer: false` leaves IntersectionObserver out, as old browsers do.
async function open({ observer = true } = {}) {
  const html = await renderPageDocument(Page, { Chart })
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/',
    beforeParse(w) {
      w.matchMedia = () => ({ matches: false })
      w.__mounted = []
      w.__destroyed = []
      w.__observers = []
      if (observer) {
        w.IntersectionObserver = class {
          constructor(callback, options) {
            this.callback = callback
            this.options = options
            this.targets = new Set()
            w.__observers.push(this)
          }
          observe(t) {
            this.targets.add(t)
          }
          unobserve(t) {
            this.targets.delete(t)
          }
          disconnect() {
            this.targets.clear()
          }
        }
        // Everything watched comes into view.
        w.__see = () => {
          for (const io of w.__observers) io.callback([...io.targets].map((target) => ({ target, isIntersecting: true })))
        }
      }
    },
  })
  await new Promise((resolve) => dom.window.document.addEventListener('DOMContentLoaded', resolve))
  const tick = () => new Promise((r) => setTimeout(r, 0))
  await tick()
  await tick()
  const w = dom.window
  const $ = (s) => w.document.querySelector(s)
  const click = (el) => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true }))
  return { w, $, click, tick }
}

test('a lazy component waits in a placeholder until it is seen', async () => {
  const { w, $, click, tick } = await open()
  assert.equal($('.chart'), null)
  const holder = $('#s span[data-tylix-lazy="Chart"]')
  assert.ok(holder, 'a placeholder holds its place')
  assert.deepEqual(w.__mounted, [])
  assert.equal(w.__observers.length, 1)
  assert.equal(w.__observers[0].options.rootMargin, '200px')
  assert.ok(w.__observers[0].targets.has(holder))

  w.__see()
  await tick()
  assert.equal($('#s span[data-tylix-lazy]'), null, 'the placeholder goes')
  assert.equal($('.chart h3').textContent, 'chart 1')
  assert.deepEqual(w.__mounted, ['chart 1'])
  assert.equal(w.__observers[0].targets.size, 0, 'no longer watched')

  // Props stay live; its own state works; changing a prop doesn't mount it
  // again.
  const h3 = $('.chart h3')
  click($('#inc'))
  await tick()
  assert.equal($('.chart h3'), h3)
  assert.equal(h3.textContent, 'chart 2')
  click($('.hit'))
  await tick()
  assert.equal($('.hit').textContent, '1')
  assert.deepEqual(w.__mounted, ['chart 1'])

  // Removed with the block around it.
  click($('#hide'))
  await tick()
  assert.equal($('.chart'), null)
  assert.deepEqual(w.__destroyed, ['chart 2'])
})

test('a lazy component removed before it was seen never mounts', async () => {
  const { w, $, click, tick } = await open()
  click($('#hide'))
  await tick()
  assert.equal(w.__observers[0].targets.size, 0, 'it is no longer watched')
  w.__see()
  await tick()
  assert.deepEqual(w.__mounted, [])

  // Shown again: a new placeholder, watched again.
  click($('#hide'))
  await tick()
  await tick()
  assert.ok($('#s span[data-tylix-lazy="Chart"]'))
  w.__see()
  await tick()
  assert.deepEqual(w.__mounted, ['chart 1'])
})

test('without IntersectionObserver a lazy component mounts at once', async () => {
  const { w, $ } = await open({ observer: false })
  assert.equal($('.chart h3').textContent, 'chart 1')
  assert.deepEqual(w.__mounted, ['chart 1'])
})

test('lazy takes no value', async () => {
  await assert.rejects(renderPageDocument('page P\n\nstate\n  x: true\n\ntemplate\n  <Chart lazy="{{ x }}" />\n', { Chart }), /lazy takes no value/)
})
