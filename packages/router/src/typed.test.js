import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement as h, StrictMode, useState } from 'react'
import { renderToString } from 'react-dom/server'
import { browser } from './dom.test.mjs'
import { keepTyped } from './typed.js'

const wait = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

// Every input, change and click event in the page, as "id type".
function eventsOf(win) {
  const seen = []
  for (const type of ['input', 'change', 'click']) win.document.addEventListener(type, (event) => seen.push(`${event.target.id} ${type}`))
  return seen
}

test('puts back what was changed, with the events typing fires, and nothing else', () => {
  const env = browser('http://localhost/', {}, {
    body: `
      <input id="text" value="from the server"><input id="same" value="kept"><input id="hidden" type="hidden" value="x">
      <textarea id="area">old</textarea>
      <input id="box" type="checkbox"><input id="ticked" type="checkbox" checked>
      <input id="a" type="radio" name="r" checked><input id="b" type="radio" name="r">
      <select id="one"><option>1</option><option>2</option></select>
      <select id="untouched"><option>1</option><option>2</option></select>
      <select id="many" multiple><option selected>1</option><option>2</option><option>3</option></select>`,
  })
  try {
    const $ = (id) => env.window.document.getElementById(id)
    $('text').value = 'typed'
    $('area').value = ''
    $('box').checked = true
    $('ticked').checked = false
    $('b').checked = true
    $('one').value = '2'
    $('many').options[2].selected = true
    $('hidden').value = 'y'

    const restore = keepTyped()
    // A framework starting from its own state.
    $('text').value = ''
    $('area').value = 'old'
    $('box').checked = false
    $('a').checked = true
    $('one').value = '1'
    $('many').options[2].selected = false
    const events = eventsOf(env.window)
    restore()

    assert.equal($('text').value, 'typed')
    assert.equal($('area').value, '')
    assert.deepEqual([$('box').checked, $('ticked').checked, $('a').checked, $('b').checked], [true, false, false, true])
    assert.equal($('one').value, '2')
    assert.deepEqual([...$('many').selectedOptions].map((o) => o.value), ['1', '3'])
    assert.deepEqual(events, [
      'text input', 'text change', 'area input', 'area change',
      'box click', 'box input', 'box change', 'ticked click', 'ticked input', 'ticked change', 'b click', 'b input', 'b change',
      'one input', 'one change', 'many input', 'many change',
    ])
    restore()
    assert.equal(events.length, 17, 'once')
  } finally {
    env.close()
  }
})

test('the caret stays, and a field rendered again is found by its id or name', () => {
  const env = browser('http://localhost/', {}, { body: '<form><input id="text"><input name="only"><input name="two"><input name="two"></form>' })
  try {
    const doc = env.window.document
    const [text, only, two] = doc.querySelectorAll('input')
    text.value = 'typed'
    only.value = 'by name'
    two.value = 'which one?'
    text.focus()
    text.setSelectionRange(2, 3)
    const restore = keepTyped()
    const form = doc.querySelector('form')
    const again = form.cloneNode(true)
    for (const field of again.querySelectorAll('input')) field.value = ''
    form.replaceWith(again)
    doc.getElementById('text').focus()
    restore()
    assert.deepEqual([...again.querySelectorAll('input')].map((f) => f.value), ['typed', 'by name', '', ''])
    assert.deepEqual([doc.activeElement.selectionStart, doc.activeElement.selectionEnd], [2, 3])
  } finally {
    env.close()
  }
})

// The form every starter has, on the server and then in the browser.
const FILLED = (doc) => {
  doc.getElementById('email').value = 'ada@example.com'
  doc.getElementById('terms').checked = true
}

test('React: hydration keeps what was typed, in the fields and in the state', async () => {
  const { createRouter, pages, RouterProvider } = await import('./react.js')
  let state
  function Form() {
    const [email, setEmail] = useState('')
    const [terms, setTerms] = useState(false)
    state = { email, terms }
    return h('form', null, [
      h('input', { key: 1, id: 'email', value: email, onChange: (e) => setEmail(e.target.value) }),
      h('input', { key: 2, id: 'terms', type: 'checkbox', checked: terms, onChange: (e) => setTerms(e.target.checked) }),
    ])
  }
  const table = () => pages({ './pages/Index.jsx': { default: Form } })
  const app = (router) => h(StrictMode, null, h(RouterProvider, { router }))
  const server = createRouter({ pages: table(), url: '/' })
  await server.ready()
  const env = browser('http://localhost/', { __TYLIX_SSR__: true, HTMLIFrameElement: class {} }, { body: `<main id="root">${renderToString(app(server))}</main>` })
  const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = false
  let root
  try {
    const { hydrateRoot } = await import('react-dom/client')
    FILLED(env.window.document)
    const router = createRouter({ pages: table() })
    await router.ready()
    root = hydrateRoot(env.window.document.getElementById('root'), app(router))
    // React hydrates when it gets to it: up to half a second on a busy machine.
    for (const start = Date.now(); !(state.email && state.terms) && Date.now() - start < 5000; ) await wait(10)
    assert.deepEqual(state, { email: 'ada@example.com', terms: true })
    assert.equal(env.window.document.getElementById('email').value, 'ada@example.com')
    assert.equal(env.window.document.getElementById('terms').checked, true)
  } finally {
    root?.unmount()
    await wait()
    globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment
    env.close()
  }
})

test('Vue: hydration keeps what was typed, in the fields and in the state', async () => {
  const { createSSRApp, h: v, ref, vModelText, vModelCheckbox, withDirectives } = await import('vue')
  const { renderToString: renderVue } = await import('vue/server-renderer')
  const { createRouter, pages, RouterView } = await import('./vue.js')
  let state
  const Form = {
    setup() {
      const email = ref('')
      const terms = ref(false)
      state = { email, terms }
      return () =>
        v('form', [
          withDirectives(v('input', { id: 'email', 'onUpdate:modelValue': (value) => (email.value = value) }), [[vModelText, email.value]]),
          withDirectives(v('input', { id: 'terms', type: 'checkbox', 'onUpdate:modelValue': (value) => (terms.value = value) }), [[vModelCheckbox, terms.value]]),
        ])
    },
  }
  const table = () => pages({ './pages/Index.vue': { default: Form } })
  const server = createRouter({ pages: table(), url: '/' })
  await server.ready()
  const html = await renderVue(createSSRApp(RouterView).use(server))
  const env = browser('http://localhost/', { __TYLIX_SSR__: true }, { body: `<main id="root">${html}</main>` })
  try {
    FILLED(env.window.document)
    const router = createRouter({ pages: table() })
    await router.ready()
    const app = createSSRApp(RouterView).use(router)
    app.mount(env.window.document.getElementById('root'))
    await wait()
    assert.deepEqual([state.email.value, state.terms.value], ['ada@example.com', true])
    assert.equal(env.window.document.getElementById('email').value, 'ada@example.com')
    app.unmount()
  } finally {
    env.close()
  }
})
