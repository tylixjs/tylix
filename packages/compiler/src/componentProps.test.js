// What a component gets as props from the page around it: actions given by
// name, and props whose name starts with "on".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import jsdom from 'jsdom'
import { compileComponent } from './compileComponent.js'

globalThis.document = new jsdom.JSDOM('<body></body>').window.document

const SCRIPT = `state
  title: "page title"
  on: true
  nothing: null
  rows: [{ id: 1, create: "own" }]

action
  create(text) {
    return \`\${this.title}/\${text}\`
  }

  other() {
    return "other"
  }`

// Mounts a parent with <Child ATTRIBUTES />; gives the props the child got.
function propsOf(attributes, around = (child) => child) {
  let props
  const Child = {
    mount(doc, given) {
      props = given
      return { node: doc.createElement('i') }
    },
  }
  const parent = compileComponent(`<script>\n${SCRIPT}\n</script>\n<template><div>${around(`<Child ${attributes} />`)}</div></template>`)
  const { instance } = parent.mount(document, { Child })
  return { props, instance }
}

for (const name of ['save', 'onSave']) {
  test(`${name}="{{ action }}": the action keeps its own page`, () => {
    const { props, instance } = propsOf(`${name}="{{ create }}"`)
    assert.equal(props[name]('x'), 'page title/x')
    instance.title = 'renamed'
    assert.equal(props[name]('x'), 'renamed/x')
    assert.equal(props[name], props[name], 'the same function each time')
  })

  test(`${name}: an action chosen in the template keeps its page and follows the state`, () => {
    const { props, instance } = propsOf(`${name}="{{ on ? create : other }}"`)
    assert.equal(props[name]('x'), 'page title/x')
    instance.on = false
    assert.equal(props[name]('x'), 'other')
    assert.equal(propsOf(`${name}="{{ nothing ?? create }}"`).props[name]('x'), 'page title/x')
    assert.equal(propsOf(`${name}="{{ on and create }}"`).props[name]('x'), 'page title/x')
  })
}

test('a loop variable with the name of an action is the loop variable', () => {
  const { props } = propsOf('save="{{ create }}"', (child) => `{{#each create in rows}}${child}{{/each}}`)
  assert.equal(props.save.create, 'own')
})

test('onX props take any value: nothing, a boolean, an expression', () => {
  assert.equal(propsOf('onSave="{{ nothing }}"').props.onSave, null)
  const { props, instance } = propsOf('onSale="{{ on }}" onTop="{{ not on }}"')
  assert.deepEqual([props.onSale, props.onTop], [true, false])
  instance.on = false
  assert.deepEqual([props.onSale, props.onTop], [false, true])
})

test('a handler written in place is one function', () => {
  const { props } = propsOf('onSave="{{ (text) => create(text) }}"')
  assert.equal(props.onSave('x'), 'page title/x')
  assert.equal(props.onSave, props.onSave)
})
