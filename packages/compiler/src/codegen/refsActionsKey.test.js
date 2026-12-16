// Element refs (bind:this), actions (use:) and {{#key}}.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { generateTemplate } from './generateTemplate.js'
import { parseTemplate } from '../parser/parseTemplate.js'
import {
  reactive, effect, batch, ifBlock, eachBlock, awaitBlock, lazyBlock, clearRange, __tylixFail, __tylixClone, renderSnippet, tryBlock, __tylixTransition, __tylixRef, __tylixUse,
} from '../runtime/reactive.js'
import { compileComponent } from '../compileComponent.js'
import { typecheckPage } from '../typecheckPage.js'

const NAMES = ['document', 'effect', 'instance', 'components', 'batch', 'ifBlock', 'eachBlock', 'awaitBlock', 'lazyBlock', 'clearRange', '__tylixFail', '__tylixClone', 'renderSnippet', 'tryBlock', '__tylixTransition', '__tylixRef', '__tylixUse']

function render(source, state = {}, components = {}) {
  const { window } = new JSDOM()
  const { document } = window
  const { code, rootVar } = generateTemplate(parseTemplate(source))
  const instance = reactive(state)
  const fn = new Function(...NAMES, `${code}\nreturn ${rootVar};`)
  const host = document.createElement('div')
  document.body.appendChild(host)
  host.appendChild(fn(document, effect, instance, components, batch, ifBlock, eachBlock, awaitBlock, lazyBlock, clearRange, __tylixFail, __tylixClone, renderSnippet, tryBlock, __tylixTransition, __tylixRef, __tylixUse))
  return { host, instance, code }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
const html = (host) => host.innerHTML.replace(/<!--[^>]*-->/g, '')

test('bind:this holds the element, and null again once it goes away', () => {
  const { host, instance } = render('{{#if open}}<input bind:this="{{ field }}">{{/if}}', { open: true, field: null })
  assert.equal(instance.field, host.querySelector('input'))
  instance.open = false
  assert.equal(instance.field, null)
  instance.open = true
  assert.equal(instance.field, host.querySelector('input'))
})

test('bind:this on a cloned element and on a property path', () => {
  const { host, instance } = render('<div><p class="a">x</p><span bind:this="{{ refs.label }}">y</span></div>', { refs: { label: null } })
  assert.equal(instance.refs.label, host.querySelector('span'))
})

test('bind:this is not reactive by accident: the element is stored as is', () => {
  const { host, instance } = render('<canvas bind:this="{{ canvas }}"></canvas>', { canvas: null })
  assert.ok(instance.canvas instanceof host.ownerDocument.defaultView.HTMLCanvasElement)
})

test('bind:this on a component gives its instance', async () => {
  const Counter = compileComponent(`<script>
state {
  count: 3
}
action {
  bump() {
    this.count = this.count + 1;
  }
}
</script>
<template><b>{{ count }}</b></template>`)
  const components = { Counter: { mount: (document, props) => Counter.mount(document, props) } }
  const { host, instance } = render('{{#if open}}<Counter bind:this="{{ counter }}" />{{/if}}', { open: true, counter: null }, components)
  assert.equal(instance.counter.count, 3)
  instance.counter.bump()
  assert.equal(html(host), '<b>4</b>')
  instance.open = false
  assert.equal(instance.counter, null)
})

test('bind:this rejects what cannot be written', () => {
  assert.throws(() => generateTemplate(parseTemplate('<input bind:this="field">')), /needs a \{\{ \}\} value/)
  assert.throws(() => generateTemplate(parseTemplate('<input bind:this="{{ make() }}">')), /must name a state field/)
  assert.throws(() => generateTemplate(parseTemplate('{{#each r in rows}}<p bind:this="{{ r }}"></p>{{/each}}')), /must name a state field/)
})

test('an action runs once the element is on the page, with its value; its cleanup runs when it goes', async () => {
  const calls = []
  const state = {
    open: true,
    text: 'Save',
    tooltip(el, value) {
      calls.push(['run', el.isConnected, el.tagName, value, this === state || this.text === 'Save' || this.text === 'Store'])
      return () => calls.push(['cleanup', value])
    },
  }
  const { instance } = render('{{#if open}}<button use:tooltip="{{ text }}">x</button>{{/if}}', state)
  assert.deepEqual(calls, [], 'not called while the element is being built')
  await tick()
  assert.deepEqual(calls, [['run', true, 'BUTTON', 'Save', true]])
  instance.text = 'Store'
  assert.deepEqual(calls.slice(1), [['cleanup', 'Save'], ['run', true, 'BUTTON', 'Store', true]])
  instance.open = false
  assert.deepEqual(calls.at(-1), ['cleanup', 'Store'])
})

test('an action without a value, and one that returns { update, destroy }', async () => {
  const log = []
  const state = {
    focus: (el, v) => log.push(['focus', v]),
    resize: (el, v) => {
      log.push(['start', v])
      return { update: (n) => log.push(['update', n]), destroy: () => log.push(['destroy']) }
    },
    size: 1,
    open: true,
  }
  const { instance } = render('{{#if open}}<input use:focus><div use:resize="{{ size }}"></div>{{/if}}', state)
  await tick()
  assert.deepEqual(log, [['focus', undefined], ['start', 1]])
  instance.size = 2
  assert.deepEqual(log.at(-1), ['update', 2])
  instance.open = false
  assert.deepEqual(log.at(-1), ['destroy'])
})

test('an element removed before its action ran never calls it', async () => {
  let called = 0
  const { instance } = render('{{#if open}}<p use:mark></p>{{/if}}', { open: true, mark: () => called++ })
  instance.open = false
  await tick()
  assert.equal(called, 0)
})

test('a failing action goes to the {{#try}} around it', async () => {
  const errors = console.error
  console.error = () => {}
  try {
    const { host } = render('{{#try}}<p use:boom>ok</p>{{#catch e}}<em>{{ e.message }}</em>{{/try}}', { boom: () => { throw new Error('no canvas') } })
    await tick()
    assert.equal(html(host), '<em>no canvas</em>')
  } finally {
    console.error = errors
  }
})

test('a missing action is reported, not thrown at the page', async () => {
  const seen = []
  const errors = console.error
  console.error = (...args) => seen.push(args.map(String).join(' '))
  try {
    render('<p use:nothing>ok</p>', {})
    await tick()
  } finally {
    console.error = errors
  }
  assert.match(seen.join('\n'), /use:nothing \(line 1\).*not a function|the action is undefined/)
})

test('use: on a component, a dotted name, a bad name', () => {
  assert.throws(() => generateTemplate(parseTemplate('<Card use:tip></Card>')), /use:.*only work on HTML elements/)
  assert.throws(() => generateTemplate(parseTemplate('<p use:tip="hello"></p>')), /takes its value as \{\{ \}\}/)
  const { code } = generateTemplate(parseTemplate('<p use:Charts.draw="{{ data }}"></p>'))
  assert.match(code, /instance\.Charts\.draw\(__el, __v\)/)
})

test('{{#key}} builds its content again when the key changes, and only then', async () => {
  const runs = []
  const state = { id: 1, label: 'a', seen: (el) => runs.push(el) }
  const { host, instance } = render('{{#key id}}<p use:seen>{{ label }}</p>{{/key}}', state)
  const first = host.querySelector('p')
  instance.label = 'b'
  assert.equal(host.querySelector('p'), first, 'other changes update in place')
  assert.equal(html(host), '<p>b</p>')
  instance.id = 2
  const second = host.querySelector('p')
  assert.notEqual(second, first)
  assert.equal(html(host), '<p>b</p>')
  await tick()
  assert.deepEqual(runs, [second])
})

test('{{#key}} needs an expression and its closing tag', () => {
  assert.throws(() => parseTemplate('{{#key}}x{{/key}}'), /needs an expression/)
  assert.throws(() => parseTemplate('{{#key id}}x'), /Unclosed block.*\{\{\/key\}\}/)
})

test('typecheck: the ref gets the element type, an action is checked as a call, the key is checked', () => {
  const page = (state, actions, tpl) => `page T\n\nstate\n${state}\n\naction\n${actions}\n\ntemplate\n${tpl}\n`
  const messages = (src) => typecheckPage(src).map((d) => d.message)
  assert.deepEqual(messages(page('  box(HTMLInputElement | null): null\n  id(number): 1', '  focus(el: HTMLInputElement, n: number) {\n    el.focus()\n  }', '  <input bind:this="{{ box }}" use:focus="{{ id }}" />\n  {{#key id}}<p>{{ id }}</p>{{/key}}')), [])
  assert.match(messages(page('  box(HTMLInputElement | null): null', '  noop() {\n  }', '  <div bind:this="{{ box }}"></div>')).join('\n'), /HTMLDivElement/)
  assert.match(messages(page('  id(number): 1', '  focus(el: HTMLElement, s: string) {\n  }', '  <p use:focus="{{ id }}"></p>')).join('\n'), /'number' is not assignable to parameter of type 'string'/)
  assert.match(messages(page('  id(number): 1', '  focus(el: HTMLInputElement) {\n  }', '  <p use:focus></p>')).join('\n'), /HTMLParagraphElement/)
  assert.match(messages(page('  id(number): 1', '  noop() {\n  }', '  {{#key id.foo()}}<p></p>{{/key}}')).join('\n'), /'foo' does not exist/)
})
