// render() from @tylix/cli/testing: components and pages in jsdom.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { render, respond } from './render.js'

let baseDir

const FILES = {
  'package.json': '{"type":"module"}',
  'tylix.config.js': 'export default {}',
  'app/pages/components/Counter.tyx': `component Counter

props
  start: number
  label: string
  onChange: any

state
  n: 0

onMount
  this.n = this.start

action
  inc() {
    this.n = this.n + 1
    if this.onChange {
      this.onChange(this.n)
    }
  }

template
  <p>{{ label }}: {{ n }}</p>
  <button onclick="{{ inc() }}">Add</button>
`,
  'app/pages/components/Card.tyx': `component Card

props
  title: string

template
  <article>
    <h2>{{ title }}</h2>
    <slot>No content</slot>
  </article>
`,
  'app/pages/components/Badge.tyx': `component Badge

props
  n: number

template
  <span class="badge">{{ n }}</span>
`,
  'app/pages/components/Broken.tyx': `component Broken

template
  <p>{{ nothing.here }}</p>
`,
  'app/pages/posts/[id].tyx': `page Post

props
  id: string

load
  post: GET \`/api/posts/\${this.id}\`

form comment
  body: required, minLength(3)

action
  async send() {
    const result = await this.comment.submit(\`/api/posts/\${this.id}/comments\`)
    if result.ok {
      navigateTo(\`/posts/\${this.id}#comments\`)
    }
  }

template
{{#if post.loading}}
  <p>Loading</p>
{{#else if post.status is 404}}
  <h1>Post not found</h1>
{{#else}}
  <h1>{{ post.data.title }}</h1>
  <Badge n="{{ post.data.likes }}" />
  <form onsubmit.prevent="{{ send() }}">
    <textarea bind:value="{{ comment.body }}"></textarea>
    <p class="error">{{ comment.errors.body }}</p>
    <button>Send</button>
  </form>
  <a href="/posts">All posts</a>
{{/if}}
`,
  'app/lang/en.json': JSON.stringify({ cart: { title: 'Cart', items: { '=0': 'Empty', one: '{count} item', other: '{count} items' } } }),
  'app/lang/fr.json': JSON.stringify({ cart: { title: 'Panier', items: { '=0': 'Vide', one: '{count} article', other: '{count} articles' } } }),
  'app/pages/components/CartTitle.tyx': `component CartTitle

props
  count: number

template
  <h2>{{ t("cart.title") }}</h2>
  <p>{{ t("cart.items", { count: count }) }}</p>
  <button onclick="{{ setLocale(getLocale() === 'fr' ? 'en' : 'fr') }}">Switch</button>
`,
}

before(async () => {
  baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-render-'))
  for (const [rel, text] of Object.entries(FILES)) {
    const file = path.join(baseDir, rel)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, text)
  }
})

after(async () => {
  await fs.rm(baseDir, { recursive: true, force: true })
})

test('a component: props, clicks, its instance, new props, a callback', async () => {
  const changes = []
  const view = await render('app/pages/components/Counter.tyx', { baseDir, props: { start: 2, label: 'Clicks', onChange: (n) => changes.push(n) } })
  assert.equal(view.text('p'), 'Clicks: 2')
  await view.click('button')
  await view.click(view.getByText('Add'))
  assert.equal(view.text('p'), 'Clicks: 4')
  assert.equal(view.instance.n, 4)
  assert.deepEqual(changes, [3, 4])
  await view.setProps({ label: 'Taps' })
  assert.equal(view.text('p'), 'Taps: 4')
  await assert.rejects(() => view.setProps({ other: 1 }), /wasn't passed to render\(\)/)
  view.instance.n = 10
  await view.settled()
  assert.equal(view.text('p'), 'Taps: 10')
  view.unmount()
})

test('a component with a slot, and the fallback without one', async () => {
  const filled = await render('app/pages/components/Card.tyx', { baseDir, props: { title: 'Hello' }, slot: '<p>Body</p>' })
  assert.equal(filled.text('h2'), 'Hello')
  assert.equal(filled.text('article > p'), 'Body')
  const empty = await render('app/pages/components/Card.tyx', { baseDir, props: { title: 'Hi' } })
  assert.match(empty.text('article'), /No content/)
})

test('a page: params, load answered by the test, the app\'s components, a form with a 422, navigation', async () => {
  const view = await render('app/pages/posts/[id].tyx', {
    baseDir,
    props: { id: '7' },
    api: {
      'GET /api/posts/:id': (req) => ({ id: Number(req.params.id), title: `Post ${req.params.id}`, likes: 3 }),
      'POST /api/posts/:id/comments': (req) => (req.body.body === 'spam' ? respond(422, { errors: { body: ['That looks like spam.'] } }) : { ok: true }),
    },
  })
  assert.equal(view.text('h1'), 'Post 7')
  assert.equal(view.text('.badge'), '3')
  assert.deepEqual(view.requests.map((r) => `${r.method} ${r.url}`), ['GET /api/posts/7'])

  // The form's own rules first: nothing is sent.
  await view.submit()
  assert.equal(view.text('.error'), 'This field is required.')
  assert.equal(view.requests.length, 1)

  await view.type('textarea', 'spam')
  await view.submit()
  assert.equal(view.text('.error'), 'That looks like spam.')
  assert.deepEqual(view.requests.at(-1).body, { body: 'spam' })

  await view.type('textarea', 'Nice post')
  await view.submit()
  assert.deepEqual(view.navigations, [{ url: '/posts/7#comments', replace: false }])
  // A link the page doesn't handle is recorded, not followed.
  await view.click('a')
  assert.equal(view.navigations.at(-1).url, '/posts')
  assert.deepEqual(view.unanswered, [])
})

test('a page whose request has no answer gets 404, listed in unanswered; answer() changes an answer', async () => {
  const view = await render('app/pages/posts/[id].tyx', { baseDir, props: { id: '1' } })
  assert.equal(view.text('h1'), 'Post not found')
  assert.deepEqual(view.unanswered, ['GET /api/posts/1'])
  view.answer('GET /api/posts/:id', { title: 'Back', likes: 0 })
  view.instance.post.refresh()
  await view.settled()
  assert.equal(view.text('h1'), 'Back')
  assert.equal(view.requests.length, 2)
})

test('a slow answer: the page shows loading until it settles', async () => {
  let release
  const gate = new Promise((resolve) => (release = resolve))
  const pending = render('app/pages/posts/[id].tyx', {
    baseDir,
    props: { id: '2' },
    api: { 'GET /api/posts/:id': async () => (await gate, { title: 'Late', likes: 1 }) },
  })
  setTimeout(release, 30)
  const view = await pending
  assert.equal(view.text('h1'), 'Late')
})

test('errors the page logs fail the test, with what was logged', async () => {
  await assert.rejects(() => render('app/pages/components/Broken.tyx', { baseDir }), /The page logged/)
  const view = await render('app/pages/components/Broken.tyx', { baseDir, allowErrors: true })
  assert.ok(view.errors.length > 0)
})

test('helpful errors: a missing file, a missing element, a bad api key', async () => {
  await assert.rejects(() => render('app/pages/components/Nope.tyx', { baseDir }), /no file app\/pages\/components\/Nope\.tyx/)
  const view = await render('app/pages/components/Card.tyx', { baseDir, props: { title: 'x' } })
  assert.throws(() => view.get('.missing'), /No element matches "\.missing"/)
  assert.throws(() => view.getByText('Nope'), /No element has the text Nope/)
  await assert.rejects(() => render('app/pages/components/Card.tyx', { baseDir, props: { title: 'x' }, api: { '/api/x': 1 } }), /"METHOD \/path"/)
  assert.throws(() => respond(42), /HTTP status/)
})

test('source instead of a file', async () => {
  const view = await render({ source: 'component Hello\n\nprops\n  name: string\n\ntemplate\n  <p>Hello {{ name }}</p>\n' }, { baseDir, props: { name: 'Ada' } })
  assert.equal(view.text(), 'Hello Ada')
})

test('translations: the browser language, a chosen locale, setLocale()', async () => {
  const view = await render('app/pages/components/CartTitle.tyx', { baseDir, props: { count: 0 } })
  assert.equal(view.text('h2'), 'Cart')
  assert.equal(view.text('p'), 'Empty')
  await view.setProps({ count: 3 })
  assert.equal(view.text('p'), '3 items')
  await view.click('button')
  assert.equal(view.text('h2'), 'Panier')
  assert.equal(view.text('p'), '3 articles')
  assert.equal(view.document.documentElement.lang, 'fr')

  const fr = await render('app/pages/components/CartTitle.tyx', { baseDir, props: { count: 1 }, locale: 'fr' })
  assert.equal(fr.text('p'), '1 article')
  await assert.rejects(() => render('app/pages/components/CartTitle.tyx', { baseDir, locale: 'de' }), /locale "de" is not one of the app's \(en, fr\)/)
})
