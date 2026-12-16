// Transitions: transition:fade, in:/out:, animate:flip.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { generateTemplate } from './generateTemplate.js'
import { parseTemplate } from '../parser/parseTemplate.js'
import {
  reactive, effect, batch, ifBlock, eachBlock, awaitBlock, lazyBlock, clearRange, __tylixFail, __tylixClone, renderSnippet, tryBlock, __tylixTransition,
} from '../runtime/reactive.js'
import { renderPageDocument } from '../renderPageDocument.js'

// A window whose elements record el.animate() calls; each animation
// finishes when the test calls finish().
function setup({ reducedMotion = false, animate = true } = {}) {
  const { window } = new JSDOM()
  const played = []
  if (animate) {
    window.Element.prototype.animate = function (frames, timing) {
      let finish
      const finished = new Promise((resolve) => (finish = resolve))
      const record = { el: this, frames, timing, finish: () => finish() }
      played.push(record)
      return { finished }
    }
  }
  window.matchMedia = (query) => ({ matches: reducedMotion && query.includes('reduce') })
  return { window, played }
}

function render(source, state, options) {
  const { window, played } = setup(options)
  const { document } = window
  const { code, rootVar } = generateTemplate(parseTemplate(source))
  const instance = reactive(structuredClone(state))
  const fn = new Function(
    'document', 'effect', 'instance', 'components', 'batch', 'ifBlock', 'eachBlock', 'awaitBlock', 'lazyBlock', 'clearRange', '__tylixFail', '__tylixClone', 'renderSnippet', 'tryBlock', '__tylixTransition',
    `${code}\nreturn ${rootVar};`,
  )
  const host = document.createElement('div')
  document.body.appendChild(host)
  host.appendChild(fn(document, effect, instance, {}, batch, ifBlock, eachBlock, awaitBlock, lazyBlock, clearRange, __tylixFail, __tylixClone, renderSnippet, tryBlock, __tylixTransition))
  return { host, instance, played, code }
}

const html = (host) => host.innerHTML.replace(/<!--[^>]*-->/g, '').replace(/ style="overflow: hidden;"/g, '')
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

test('nothing plays on the first build; the enter animation plays when the branch appears', () => {
  const { host, instance, played } = render('{{#if open}}<p transition:fade>Hi</p>{{/if}}', { open: true })
  assert.equal(html(host), '<p>Hi</p>')
  assert.equal(played.length, 0)
  instance.open = false
  instance.open = true
  const enter = played.at(-1)
  assert.equal(enter.el.textContent, 'Hi')
  assert.deepEqual(enter.frames.map((f) => f.opacity), [0, '1'])
  assert.equal(enter.timing.duration, 200)
})

test('the leaving branch stays until its animation ends, next to the new one', async () => {
  const { host, instance, played } = render('{{#if open}}<p transition:fade>Old</p>{{#else}}<b>New</b>{{/if}}', { open: true })
  instance.open = false
  assert.equal(played.length, 1)
  assert.deepEqual(played[0].frames.map((f) => f.opacity), ['1', 0], 'played backwards')
  assert.equal(played[0].timing.fill, 'forwards')
  assert.equal(html(host), '<p>Old</p><b>New</b>')
  played[0].finish()
  await settle()
  assert.equal(html(host), '<b>New</b>')
})

test('in: plays only on the way in, out: only on the way out', async () => {
  const { host, instance, played } = render('{{#if open}}<p in:fly="{{ { y: 20, duration: 90 } }}" out:scale>x</p>{{/if}}', { open: false })
  instance.open = true
  assert.equal(played.length, 1)
  assert.equal(played[0].frames[0].transform, 'translate(0px, 20px)')
  assert.equal(played[0].timing.duration, 90)
  instance.open = false
  assert.equal(played.length, 2)
  assert.equal(played[1].frames.at(-1).transform, 'scale(0.95)', 'scale, backwards')
  played[1].finish()
  await settle()
  assert.equal(html(host), '')
})

test('options are read when the transition plays', () => {
  const { instance, played } = render('{{#if open}}<p transition:fade="{{ { duration: speed } }}">x</p>{{/if}}', { open: false, speed: 100 })
  instance.speed = 300
  instance.open = true
  assert.equal(played[0].timing.duration, 300)
})

test('transitions are local: a nested block\'s elements play only when that block changes', () => {
  const { instance, played } = render('{{#if outer}}<div>{{#if inner}}<p transition:fade>x</p>{{/if}}</div>{{/if}}', { outer: false, inner: true })
  instance.outer = true
  assert.equal(played.length, 0, 'the outer block appearing does not play the inner one')
  instance.inner = false
  instance.inner = true
  assert.equal(played.length, 2)
})

test('rows: new rows play their enter animation, removed rows leave after theirs', async () => {
  const { host, instance, played } = render('<ul>{{#each t in items key t.id}}<li transition:slide>{{ t.name }}</li>{{/each}}</ul>', {
    items: [{ id: 1, name: 'a' }, { id: 2, name: 'b' }],
  })
  assert.equal(played.length, 0)
  instance.items.push({ id: 3, name: 'c' })
  assert.equal(played.length, 1)
  assert.equal(played[0].el.textContent, 'c')
  assert.equal(played[0].frames[0].height, '0px')
  instance.items.splice(0, 1)
  assert.equal(played.length, 2)
  assert.equal(html(host), '<ul><li>a</li><li>b</li><li>c</li></ul>', 'still there while it leaves')
  played[1].finish()
  await settle()
  assert.equal(html(host), '<ul><li>b</li><li>c</li></ul>')
})

test('rows leave one by one when the list is emptied or replaced', async () => {
  const { host, instance, played } = render('<ul>{{#each t in items}}<li out:fade>{{ t }}</li>{{/each}}</ul>', { items: ['a', 'b'] })
  instance.items = []
  assert.equal(played.length, 2)
  assert.equal(html(host), '<ul><li>a</li><li>b</li></ul>')
  played.forEach((p) => p.finish())
  await settle()
  assert.equal(html(host), '<ul></ul>')
})

test('animate:flip plays the move of rows that changed place', () => {
  const { instance, played, host } = render('<ul>{{#each t in items key t}}<li animate:flip>{{ t }}</li>{{/each}}</ul>', { items: ['a', 'b', 'c'] })
  // jsdom has no layout: give each <li> a top from its place in the list.
  const proto = host.ownerDocument.defaultView.Element.prototype
  proto.getBoundingClientRect = function () {
    const index = Array.from(this.parentNode?.children ?? []).indexOf(this)
    return { top: index * 20, left: 0, width: 100, height: 20 }
  }
  instance.items = ['c', 'a', 'b']
  const moves = played.map((p) => [p.el.textContent, p.frames[0].transform])
  assert.deepEqual(moves.sort(), [['a', 'translate(0px, -20px)'], ['b', 'translate(0px, -20px)'], ['c', 'translate(0px, 40px)']])
})

test('nothing plays with prefers-reduced-motion or without el.animate', () => {
  const reduced = render('{{#if open}}<p transition:fade>x</p>{{/if}}', { open: false }, { reducedMotion: true })
  reduced.instance.open = true
  reduced.instance.open = false
  assert.equal(reduced.played.length, 0)
  assert.equal(html(reduced.host), '')
  const none = render('{{#if open}}<p transition:fade>x</p>{{/if}}', { open: false }, { animate: false })
  none.instance.open = true
  none.instance.open = false
  assert.equal(html(none.host), '')
})

test('errors: unknown names, components, animate:flip outside a row, options without {{ }}', () => {
  assert.throws(() => generateTemplate(parseTemplate('<p transition:spin>x</p>')), /unknown transition "spin"; use fade, fly, scale, slide/)
  assert.throws(() => generateTemplate(parseTemplate('<Card transition:fade />')), /only work on HTML elements, not components/)
  assert.throws(() => generateTemplate(parseTemplate('{{#each t in items}}{{#if t}}<p animate:flip>x</p>{{/if}}{{/each}}')), /animate:flip moves the rows of an \{\{#each\}\}/)
  assert.throws(() => generateTemplate(parseTemplate('<p animate:spin>x</p>')), /the only animation is animate:flip/)
  assert.throws(() => generateTemplate(parseTemplate('<p transition:fade="fast">x</p>')), /takes its options as \{\{ \}\}/)
})

test('a page with transitions compiles with the runtime', async () => {
  const html = await renderPageDocument('page T\n\nstate\n  open: true\n\ntemplate\n  {{#if open}}<p transition:fade>hi</p>{{/if}}\n', {})
  assert.match(html, /__tylixTransition\(/)
})
