// Typed forms: `form signup` sections.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { compileComponent as compileSfc } from '../compileComponent.js'
import { typecheckPage } from '../typecheckPage.js'
import { renderPageDocument } from '../renderPageDocument.js'

// "component X / sections / template / markup" as compileComponent's
// <script>/<template> file.
function compileComponent(source, name) {
  const [head, markup] = source.split('\ntemplate\n')
  const script = head.replace(/^component \w+\n/, '')
  return compileSfc(`<script>\n${script}\n</script>\n<template>\n${markup}\n</template>`, name)
}

const SIGNUP = `component Signup

form signup
  name: required("Tell us your name."), maxLength(20)
  email: required, isEmail
  age(number): isInteger, min(13), max(120)
  role: oneOf(["admin", "member"])
  password: required, minLength(8), confirmed
  password_confirmation: required

template
  <form onsubmit.prevent="{{ signup.submit('/api/signup') }}">
    <input id="name" bind:value="{{ signup.name }}" />
    <p id="name-error">{{ signup.errors.name }}</p>
    <input id="email" bind:value="{{ signup.email }}" />
    <p id="email-error">{{ signup.errors.email }}</p>
    <button disabled="{{ !signup.valid }}">Sign up</button>
  </form>
`

function mount(source = SIGNUP) {
  const { window } = new JSDOM()
  const { document } = window
  const compiled = compileComponent(source, 'Signup')
  const { node, instance } = compiled.mount(document)
  document.body.appendChild(node)
  return { window, document, instance, form: instance.signup }
}

// fetch, answering with `reply` and recording what was sent.
function fakeFetch(reply) {
  const sent = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    sent.push({ url, method: init.method, body: init.body && JSON.parse(init.body) })
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } })
  }
  return { sent, restore: () => (globalThis.fetch = original) }
}

test('a list field starts as an empty list, however its type is written', () => {
  for (const type of ['string[]', 'Array<string>', 'array', 'array<string>']) {
    const { form } = mount(`component Signup

form signup
  tags(${type}): isArray

template
  <p>{{ signup.tags.length }}</p>
`)
    assert.deepEqual(form.tags, [], type)
  }
})

test('fields start empty (or by type), and are bound to their inputs', () => {
  const { document, form, window } = mount()
  assert.equal(form.email, '')
  assert.equal(form.age, null)
  const input = document.getElementById('email')
  input.value = 'ada@example.com'
  input.dispatchEvent(new window.Event('input'))
  assert.equal(form.email, 'ada@example.com')
  form.email = 'grace@example.com'
  assert.equal(input.value, 'grace@example.com')
})

test('a field\'s message shows once the visitor leaves it, then follows what they type', () => {
  const { document, form, window } = mount()
  const input = document.getElementById('email')
  const message = document.getElementById('email-error')
  input.value = 'ada@'
  input.dispatchEvent(new window.Event('input'))
  assert.equal(message.textContent, '', 'not while typing the first time')
  input.dispatchEvent(new window.FocusEvent('focusout'))
  assert.equal(message.textContent, 'This field must be a valid email address.')
  assert.equal(form.touched.email, true)
  input.value = 'ada@example.com'
  input.dispatchEvent(new window.Event('input'))
  assert.equal(message.textContent, '')
})

test('valid is live; the button follows it', () => {
  const { document, form } = mount()
  const button = document.querySelector('button')
  assert.equal(form.valid, false)
  assert.equal(button.disabled, true)
  Object.assign(form, { name: 'Ada', email: 'ada@example.com', password: 'hunter2hunter2', password_confirmation: 'hunter2hunter2' })
  assert.equal(form.valid, true)
  assert.equal(button.disabled, false)
})

// The same inputs as contract/http's http.validation.* cases (the
// signup route every backend serves), with the messages they answer.
test('the browser gives the messages every backend gives for the same values', () => {
  const cases = [
    [{}, { name: 'Tell us your name.', email: 'This field is required.', password: 'This field is required.' }],
    [
      { name: 'Ada Augusta King, Countess of Lovelace', email: 'ada@', age: 12.5, role: 'root', password: 'short', password_confirmation: 'short' },
      { name: 'This field must be at most 20 characters.', email: 'This field must be a valid email address.', age: 'This field must be a whole number.', role: 'This field must be one of: admin, member.', password: 'This field must be at least 8 characters.' },
    ],
    [
      { name: 'Ada', email: 'a@b.co', age: 121, password: 'hunter2hunter2', password_confirmation: 'nope' },
      { age: 'This field must be at most 120.', password: 'The confirmation does not match.' },
    ],
  ]
  for (const [values, want] of cases) {
    const { form } = mount()
    Object.assign(form, values)
    form.validate()
    const got = {}
    for (const field of ['name', 'email', 'age', 'role', 'password']) if (form.errors[field]) got[field] = form.errors[field]
    assert.deepEqual(got, want)
  }
})

test('submit: nothing is sent while a field fails, and every message shows', async () => {
  const { form, document } = mount()
  const fetch = fakeFetch({ status: 200, body: {} })
  try {
    const result = await form.submit('/api/signup')
    assert.equal(result.ok, false)
    assert.equal(fetch.sent.length, 0)
    assert.equal(form.submitted, true)
    assert.equal(document.getElementById('name-error').textContent, 'Tell us your name.')
  } finally {
    fetch.restore()
  }
})

test('submit: posts the values; a 422 puts its messages on the fields until they change', async () => {
  const { form, document } = mount()
  Object.assign(form, { name: 'Ada', email: 'ada@example.com', password: 'hunter2hunter2', password_confirmation: 'hunter2hunter2' })
  const fetch = fakeFetch({ status: 422, body: { errors: { email: ['This value is already taken.'] } } })
  try {
    const pending = form.submit('/api/signup')
    assert.equal(form.submitting, true)
    const result = await pending
    assert.equal(form.submitting, false)
    assert.equal(result.status, 422)
    assert.deepEqual(fetch.sent[0], {
      url: '/api/signup',
      method: 'POST',
      body: { name: 'Ada', email: 'ada@example.com', age: null, role: '', password: 'hunter2hunter2', password_confirmation: 'hunter2hunter2' },
    })
    assert.equal(document.getElementById('email-error').textContent, 'This value is already taken.')
    form.email = 'ada2@example.com'
    assert.equal(document.getElementById('email-error').textContent, '')
  } finally {
    fetch.restore()
  }
})

test('submit: other failures go in form.error; success clears it; reset starts over', async () => {
  const { form } = mount()
  Object.assign(form, { name: 'Ada', email: 'ada@example.com', password: 'hunter2hunter2', password_confirmation: 'hunter2hunter2' })
  let fetch = fakeFetch({ status: 500, body: { error: 'Something broke' } })
  try {
    await form.submit('/api/signup', { method: 'PUT' })
    assert.equal(fetch.sent[0].method, 'PUT')
    assert.equal(form.error, 'Something broke')
  } finally {
    fetch.restore()
  }
  fetch = fakeFetch({ status: 201, body: { id: 1 } })
  try {
    const result = await form.submit('/api/signup')
    assert.equal(result.ok, true)
    assert.equal(form.error, null)
  } finally {
    fetch.restore()
  }
  assert.equal(form.dirty, true)
  form.reset()
  assert.equal(form.name, '')
  assert.equal(form.dirty, false)
  assert.equal(form.submitted, false)
  assert.equal(form.errors.name, undefined)
})

test('starting values can read props; setErrors puts messages on fields', () => {
  const compiled = compileComponent(`component Edit

props
  user: any

form profile
  name = this.user.name: required
  newsletter(boolean): isBoolean

template
  <p>{{ profile.errors.name }}</p>
`, 'Edit')
  const { window } = new JSDOM()
  const instance = new compiled.ComponentClass({ user: { name: 'Ada' } })
  assert.equal(instance.profile.name, 'Ada')
  assert.equal(instance.profile.newsletter, false)
  instance.profile.setErrors({ name: ['Taken'], other: 'Something else' })
  assert.equal(instance.profile.errors.name, 'Taken')
  assert.equal(instance.profile.error, 'Something else')
  void window
})

test('errors: unknown rules, uncalled factories, unique, reserved names, missing confirmation field', () => {
  const page = (fields) => () => compileComponent(`component F\n\nform f\n${fields}\n\ntemplate\n  <p></p>\n`, 'F')
  assert.throws(page('  email: required, isMail'), /form f, email \(line \d+\): unknown rule "isMail"/)
  assert.throws(page('  name: minLength'), /minLength needs a value, like minLength\(8\)/)
  assert.throws(page('  email: unique'), /unique needs the database, so it runs on the server only/)
  assert.throws(page('  errors: required'), /a field can't be called "errors"/)
  assert.throws(page('  password: confirmed'), /confirmed compares with the field "password_confirmation", which this form doesn't have/)
  assert.throws(page('  name: required(1, 2)'), /required takes no value; required\("message"\)/)
  assert.throws(() => compileComponent('component F\n\nstate\n  f: 1\n\nform f\n  a: required\n\ntemplate\n  <p></p>\n', 'F'), /"f" is declared as both a state field and a form/)
})

test('`form` is still an ordinary name elsewhere', () => {
  const compiled = compileComponent(`component F

state
  form: "x"

action
  go() {
    const form = this.form
    return form
  }

template
  <p>{{ form }}</p>
`, 'F')
  assert.equal(new compiled.ComponentClass().go(), 'x')
})

test('typecheck: fields are typed, and so are the form\'s members', () => {
  const diagnostics = typecheckPage(`page P

form signup
  email: required, isEmail
  age(number): min(13)

action
  async save() {
    const result = await this.signup.submit("/api/signup")
    const n: number = this.signup.email
    const ok: boolean = this.signup.valid
    return result.ok && ok && n
  }

template
  <p>{{ signup.errors.email }} {{ signup.nope }}</p>
`)
  const messages = diagnostics.map((d) => d.message)
  assert.ok(messages.some((m) => /'string' is not assignable to type 'number'/.test(m)), messages.join('\n'))
  assert.ok(messages.some((m) => /nope/.test(m)), messages.join('\n'))
  assert.equal(messages.length, 2, messages.join('\n'))
})

test('a page with a form runs with the runtime file\'s rules', async () => {
  const html = await renderPageDocument(`page P

form login
  email: required, isEmail

template
  <input bind:value="{{ login.email }}" />
  <p>{{ login.valid ? "ok" : "no" }}</p>
`, {})
  const dom = new JSDOM(html, { runScripts: 'dangerously', url: 'http://localhost/' })
  await new Promise((resolve) => dom.window.addEventListener('load', resolve))
  await new Promise((resolve) => setTimeout(resolve, 20))
  const doc = dom.window.document
  assert.equal(doc.querySelector('p')?.textContent, 'no')
  const input = doc.querySelector('input')
  input.value = 'ada@example.com'
  input.dispatchEvent(new dom.window.Event('input'))
  assert.equal(doc.querySelector('p').textContent, 'ok')
  dom.window.close()
})

// `form signup from POST /api/signup`: the fields and rules come from the
// route (app/types/api.rules.json, given to the compiler as routeRules).
const ROUTE_RULES = {
  version: 1,
  routes: {
    'POST /api/signup': [
      { field: 'name', rules: [{ rule: 'required', message: 'Tell us your name.' }, { rule: 'maxLength', value: 20 }] },
      { field: 'email', rules: [{ rule: 'required' }, { rule: 'isEmail' }] },
      { field: 'age', rules: [{ rule: 'isInteger' }, { rule: 'min', value: 13 }] },
      { field: 'role', rules: [{ rule: 'oneOf', value: ['admin', 'member'] }] },
      { field: 'code', rules: [{ rule: 'matches', value: '^[a-z]+$', flags: 'i', message: 'Letters only.' }, { rule: 'matches', value: '(?P<x>a)' }] },
      { field: 'password', rules: [{ rule: 'required' }, { rule: 'minLength', value: 8 }, { rule: 'confirmed' }] },
      { field: 'items.*.name', rules: [{ rule: 'required' }] },
      { field: 'nickname', rules: [{ rule: 'someServerRule' }] },
    ],
    'PUT /api/users/{id}': [{ field: 'name', rules: [{ rule: 'required' }] }],
  },
}

const ROUTE_FORM = `<script>
form signup from POST /api/signup
  email: maxLength(30)
  terms(boolean) = false
form edit from PUT /api/users/:id
</script>
<template><p id="name-error">{{ signup.errors.name }}</p></template>`

function mountRoute(source = ROUTE_FORM, options = { routeRules: ROUTE_RULES }) {
  const { window } = new JSDOM()
  const { instance } = compileSfc(source, 'Signup', options).mount(window.document)
  return { window, instance }
}

test('from a route: its fields, types and rules, plus the ones written under the form', () => {
  const { window, instance } = mountRoute()
  const form = instance.signup
  // Dotted fields stay on the server; confirmed brings its field.
  assert.deepEqual(form.values, { name: '', email: '', age: null, role: '', code: '', password: '', password_confirmation: '', nickname: '', terms: false })
  form.validate()
  assert.equal(form.errors.name, 'Tell us your name.')
  assert.equal(form.errors.email, 'This field is required.')
  Object.assign(form, { name: 'Ada', email: `${'a'.repeat(30)}@example.com`, code: 'ab1', password: 'longpass1', password_confirmation: 'other' })
  assert.match(form.errors.email, /30/)
  assert.equal(form.errors.code, 'Letters only.')
  assert.ok(form.errors.password_confirmation === undefined && form.errors.password)
  form.age = 9
  assert.match(form.errors.age, /13/)
  window.close()
})

test('from a route: submit() sends to it, with its :params', async () => {
  const { instance } = mountRoute()
  const fetched = fakeFetch({ status: 200, body: { ok: true } })
  try {
    Object.assign(instance.signup, { name: 'Ada', email: 'ada@example.com', password: 'longpass1', password_confirmation: 'longpass1' })
    assert.equal((await instance.signup.submit()).ok, true)
    instance.edit.name = 'Grace'
    assert.equal((await instance.edit.submit({ params: { id: 'a b' } })).ok, true)
    await assert.rejects(() => instance.edit.submit(), /its route \/api\/users\/:id needs id/)
    assert.deepEqual(fetched.sent.map((s) => `${s.method} ${s.url}`), ['POST /api/signup', 'PUT /api/users/a%20b'])
    assert.equal(fetched.sent[0].body.email, 'ada@example.com')
  } finally {
    fetched.restore()
  }
})

test('from a route: errors without the rules file, for an unknown route, and for a bad header', () => {
  assert.throws(() => mountRoute(ROUTE_FORM, {}), /reads the route's rules from app\/types\/api\.rules\.json, which isn't there yet/)
  assert.throws(
    () => compileSfc(ROUTE_FORM.replace('POST /api/signup', 'PATCH /api/signup'), 'Signup', { routeRules: ROUTE_RULES }),
    /no route PATCH \/api\/signup with rules .* It has POST \/api\/signup/,
  )
  assert.throws(() => compileSfc(ROUTE_FORM.replace('POST /api/signup', 'GET /api/signup'), 'Signup', { routeRules: ROUTE_RULES }), /"from" takes the route/)
  assert.throws(() => compileSfc(ROUTE_FORM.replace('POST /api/signup', 'POST api/signup'), 'Signup', { routeRules: ROUTE_RULES }), /starts with \//)
  assert.throws(() => compileSfc(ROUTE_FORM.replace('POST /api/signup', 'POST /api/ signup'), 'Signup', { routeRules: ROUTE_RULES }), /space/)
  // A quoted path works too.
  const { instance } = mountRoute(ROUTE_FORM.replace('/api/signup', '"/api/signup"'))
  assert.equal(instance.signup.name, '')
})

test('typecheck: a form from a route is typed from its rules', () => {
  const diagnostics = typecheckPage(`page P

form signup from POST /api/signup

action
  async save() {
    const n: number = this.signup.email
    const age: number | null = this.signup.age
    await this.signup.submit()
    await this.signup.submit({ params: { id: 1 } })
    return this.signup.nope && age
  }

template
  <p>{{ signup.errors.password }}</p>
`, '', { routeRules: ROUTE_RULES })
  const messages = diagnostics.map((d) => d.message)
  assert.ok(messages.some((m) => /'string' is not assignable to type 'number'/.test(m)), messages.join('\n'))
  assert.ok(messages.some((m) => /nope/.test(m)), messages.join('\n'))
  assert.equal(messages.length, 2, messages.join('\n'))
})

test('a page with a form from a route runs, and posts to it', async () => {
  const html = await renderPageDocument(`page P

form login from POST /api/signup

template
  <input bind:value="{{ login.email }}" />
  <p>{{ login.errors.email ?? "ok" }}</p>
`, {}, { language: { routeRules: ROUTE_RULES } })
  const dom = new JSDOM(html, { runScripts: 'dangerously', url: 'http://localhost/' })
  await new Promise((resolve) => dom.window.addEventListener('load', resolve))
  await new Promise((resolve) => setTimeout(resolve, 20))
  const doc = dom.window.document
  const input = doc.querySelector('input')
  input.value = 'not-an-email'
  input.dispatchEvent(new dom.window.Event('input'))
  input.dispatchEvent(new dom.window.Event('focusout', { bubbles: true }))
  assert.notEqual(doc.querySelector('p').textContent, 'ok')
  input.value = 'ada@example.com'
  input.dispatchEvent(new dom.window.Event('input'))
  assert.equal(doc.querySelector('p').textContent, 'ok')
  dom.window.close()
})
