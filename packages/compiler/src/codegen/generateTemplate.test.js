import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { generateTemplate } from './generateTemplate.js'
import { parseTemplate } from '../parser/parseTemplate.js'
import { compileComponent } from '../compileComponent.js'
import { reactive, effect, batch, ifBlock, eachBlock, __tylixFail, __tylixClone } from '../runtime/reactive.js'

function renderToDom(templateSource, instance) {
  const nodes = parseTemplate(templateSource)
  const { code, rootVar } = generateTemplate(nodes)

  const dom = new JSDOM()
  const { document } = dom.window

  const fn = new Function(
    'document',
    'effect',
    'instance',
    'batch',
    'ifBlock',
    'eachBlock',
    '__tylixFail',
    '__tylixClone',
    `${code}\nreturn ${rootVar};`,
  )

  const rootNode = fn(document, effect, instance, batch, ifBlock, eachBlock, __tylixFail, __tylixClone)
  return { rootNode, document }
}

test('compiles static text into a real text node', () => {
  const { rootNode } = renderToDom(`<p>Hello Tylix</p>`, {})
  assert.equal(rootNode.tagName, 'P')
  assert.equal(rootNode.textContent, 'Hello Tylix')
})

test('compiles an interpolation into a live-updating text node', () => {
  const instance = reactive({ count: 0 })
  const { rootNode } = renderToDom(`<span>{{ count }}</span>`, instance)

  assert.equal(rootNode.textContent, '0')
  instance.count = 5
  assert.equal(rootNode.textContent, '5')
})

test('compiles nested elements with mixed text and interpolation', () => {
  const instance = reactive({ name: 'Ada' })
  const { rootNode } = renderToDom(
    `<div><h1>Hello {{ name }}</h1></div>`,
    instance,
  )

  const h1 = rootNode.querySelector('h1')
  assert.equal(h1.textContent, 'Hello Ada')
  instance.name = 'Grace'
  assert.equal(h1.textContent, 'Hello Grace')
})

test('compiles a static attribute', () => {
  const { rootNode } = renderToDom(`<div class="box"></div>`, {})
  assert.equal(rootNode.getAttribute('class'), 'box')
})

test('compiles a dynamic attribute that updates reactively', () => {
  const instance = reactive({ theme: 'dark' })
  const { rootNode } = renderToDom(`<div class="{{ theme }}"></div>`, instance)

  assert.equal(rootNode.getAttribute('class'), 'dark')
  instance.theme = 'light'
  assert.equal(rootNode.getAttribute('class'), 'light')
})

test('compiles an event binding that calls the bound instance method', () => {
  let clicked = false
  const instance = {
    handleClick: () => {
      clicked = true
    },
  }
  const { rootNode, document } = renderToDom(
    `<button onclick="{{ handleClick }}">Go</button>`,
    instance,
  )

  document.body.appendChild(rootNode)
  rootNode.dispatchEvent(new document.defaultView.Event('click'))

  assert.equal(clicked, true)
})

test('compiles the full realistic counter template with a live click handler', () => {
  const instance = reactive({ count: 0 })
  instance.increment = function () {
    this.count = this.count + 1
  }

  const { rootNode, document } = renderToDom(
    `<div><span>{{ count }}</span><button onclick="{{ increment }}">+1</button></div>`,
    instance,
  )

  test("parses a bare boolean attribute with no '=' as AttributeNode(name, true, false)", () => {
    const nodes = parseTemplate(`<input disabled />`)
    const attr = nodes[0].attributes.find((a) => a.name === 'disabled')
    assert.equal(attr.value, true)
    assert.equal(attr.dynamic, false)
  })

  document.body.appendChild(rootNode)
  const span = rootNode.querySelector('span')
  const button = rootNode.querySelector('button')

  assert.equal(span.textContent, '0')
  button.dispatchEvent(new document.defaultView.Event('click'))
  assert.equal(span.textContent, '1')
  button.dispatchEvent(new document.defaultView.Event('click'))
  assert.equal(span.textContent, '2')
})

test('throws a clear error for a non-{{}} event attribute', () => {
  assert.throws(
    () =>
      generateTemplate(parseTemplate(`<button onclick="doStuff">Go</button>`)),
    /must use \{\{ \}\} binding/,
  )
})

test('compiles a capitalized tag as a component reference, not an HTML element', () => {
  const badgeSource = `
<template>
<span class="badge">Verified</span>
</template>
`
  const Badge = compileComponent(badgeSource, 'Badge')

  const nodes = parseTemplate(`<div><Badge /></div>`)
  const { code, rootVar } = generateTemplate(nodes)

  const dom = new JSDOM()
  const { document } = dom.window

  const fn = new Function(
    'document',
    'effect',
    'instance',
    'components',
    'batch',
    'ifBlock',
    'eachBlock',
    '__tylixFail',
    '__tylixClone',
    `${code}\nreturn ${rootVar};`,
  )

  const rootNode = fn(document, () => {}, {}, { Badge }, batch, ifBlock, eachBlock, __tylixFail, __tylixClone)
  const badgeSpan = rootNode.querySelector('span.badge')
  assert.equal(badgeSpan.textContent, 'Verified')
})

test('constant expressions are set once, without an effect', () => {
  const source = `<p title="{{ 'a' + 1 }}" hidden="{{ false }}" class="{{ 'x' }}" class:y="{{ true }}" class:z="{{ false }}" data-none="{{ null }}">{{ 48 }} {{ -1 }}{{ undefined }}</p>`
  const { code } = generateTemplate(parseTemplate(source))
  assert.doesNotMatch(code, /effect\(/)
  assert.doesNotMatch(code, /__tylixFail/)

  const { rootNode } = renderToDom(source, {})
  assert.equal(rootNode.getAttribute('title'), 'a1')
  assert.equal(rootNode.hasAttribute('hidden'), false)
  assert.equal(rootNode.getAttribute('class'), 'x y')
  assert.equal(rootNode.hasAttribute('data-none'), false)
  assert.equal(rootNode.textContent, '48 -1')
})

test('a constant class="" keeps the classes a live class: directive adds', () => {
  const instance = reactive({ on: true })
  const { rootNode } = renderToDom(`<p class="{{ 'base' }}" class:on="{{ on }}"></p>`, instance)
  assert.equal(rootNode.className, 'base on')
  instance.on = false
  assert.equal(rootNode.className, 'base')
  instance.on = true
  assert.equal(rootNode.className, 'base on')
})

test('expressions that read state, locals or globals are not folded', () => {
  for (const expr of ['count', 'count + 1', 'Math.PI', 'Date.now()', '`${count}`', '[count]']) {
    const { code } = generateTemplate(parseTemplate(`<p>{{ ${expr} }}</p>`))
    assert.match(code, /effect\(/, expr)
  }
})

test('a constant prop is passed as a value, not a getter', () => {
  const { code } = generateTemplate(parseTemplate(`<Child size="{{ 24 }}" tags="{{ ['a', 'b'] }}" />`))
  assert.match(code, /"size": 24/)
  assert.match(code, /"tags": \["a", "b"\]/)
  assert.doesNotMatch(code, /get "size"|get "tags"/)
})

test('a template expression that throws is logged with its line and shows nothing', () => {
  const errors = []
  const original = console.error
  console.error = (...args) => errors.push(args)
  try {
    const instance = reactive({ post: null })
    const { rootNode } = renderToDom(`<p>{{ post.title }}</p>`, instance)
    assert.equal(rootNode.textContent, '')
    assert.equal(errors.length, 1)
    assert.equal(errors[0][0], 'Tylix: error in {{ }} interpolation at line 1:')
    assert.ok(errors[0][1] instanceof TypeError)
    instance.post = { title: 'Hi' }
    assert.equal(rootNode.textContent, 'Hi')
  } finally {
    console.error = original
  }
})
