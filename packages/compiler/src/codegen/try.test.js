// Error boundaries: {{#try}}…{{#catch error, retry}}…{{/try}}.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { generateTemplate } from './generateTemplate.js'
import { parseTemplate } from '../parser/parseTemplate.js'
import {
  reactive, effect, batch, ifBlock, eachBlock, awaitBlock, lazyBlock, clearRange, __tylixFail, __tylixClone, renderSnippet, tryBlock,
  onCleanup, boundaryHere, failTo,
} from '../runtime/reactive.js'
import { renderPageDocument } from '../renderPageDocument.js'
import { typecheckPage } from '../typecheckPage.js'

let log = []
const components = {
  // Throws while it is built.
  Boom: {
    mount() {
      throw new Error('built badly')
    },
  },
  // Fine at first; its effect throws once props.bad is true.
  Later: {
    mount(doc, props) {
      const el = doc.createElement('em')
      effect(() => {
        if (props.bad) throw new Error('went bad')
        el.textContent = 'fine'
      })
      return { node: el }
    },
  },
  // Logs when it goes away.
  Tracked: {
    mount(doc, props) {
      onCleanup(() => log.push(`destroyed ${props.name}`))
      const el = doc.createElement('u')
      el.textContent = props.name
      return { node: el }
    },
  },
  // Fails later, like a component whose onMount rejects.
  Async: {
    mount(doc) {
      const boundary = boundaryHere()
      Promise.resolve().then(() => failTo(boundary, new Error('mount failed'), 'onMount failed'))
      return { node: doc.createElement('s') }
    },
  },
}

function render(source, state) {
  const { code, rootVar } = generateTemplate(parseTemplate(source))
  const { document } = new JSDOM().window
  const instance = reactive(structuredClone(state))
  const fn = new Function(
    'document', 'effect', 'instance', 'components', 'batch', 'ifBlock', 'eachBlock', 'awaitBlock', 'lazyBlock', 'clearRange', '__tylixFail', '__tylixClone', 'renderSnippet', 'tryBlock',
    `${code}\nreturn ${rootVar};`,
  )
  const host = document.createElement('div')
  host.appendChild(fn(document, effect, instance, components, batch, ifBlock, eachBlock, awaitBlock, lazyBlock, clearRange, __tylixFail, __tylixClone, renderSnippet, tryBlock))
  return { host, instance }
}

const html = (host) => host.innerHTML.replace(/<!--[^>]*-->/g, '')

// Runs fn with console.error collected.
function quiet(fn) {
  const errors = []
  const original = console.error
  console.error = (...args) => errors.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(' '))
  try {
    return { result: fn(), errors }
  } finally {
    console.error = original
  }
}

test('a throw while the content is built shows the catch content; what was built goes', () => {
  log = []
  const { result: { host }, errors } = quiet(() =>
    render(`<div>{{#try}}<Tracked name="a" /><Boom />{{#catch error}}<p>failed: {{ error.message }}</p>{{/try}}</div>`, {}),
  )
  assert.equal(html(host), '<div><p>failed: built badly</p></div>')
  assert.deepEqual(log, ['destroyed a'])
  assert.deepEqual(errors, ['Tylix: {{#try}} at line 1 caught: built badly'])
})

test('a throw in an effect later replaces the content; retry builds it again', () => {
  const source = `<div>{{#try}}<Later bad="{{ bad }}" />{{#catch error, retry}}<button onclick="{{ retry() }}">{{ error.message }}</button>{{/try}}</div>`
  const { result: { host, instance } } = quiet(() => render(source, { bad: false }))
  assert.equal(html(host), '<div><em>fine</em></div>')
  quiet(() => {
    instance.bad = true
  })
  assert.equal(html(host), '<div><button>went bad</button></div>')
  instance.bad = false
  host.querySelector('button').click()
  assert.equal(html(host), '<div><em>fine</em></div>')
})

test('a failure after mounting (needs, onMount) goes to the block it is in', async () => {
  const original = console.error
  console.error = () => {}
  try {
    const { host } = render(`<div>{{#try}}<Async />{{#catch e}}<i>{{ e.message }}</i>{{/try}}</div>`, {})
    assert.equal(html(host), '<div><s></s></div>')
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(html(host), '<div><i>mount failed</i></div>')
  } finally {
    console.error = original
  }
})

test('without {{#catch}} the content just goes; a throw in the catch content goes to the outer block', () => {
  const { result: a } = quiet(() => render(`<div>{{#try}}<Boom />{{/try}}<b>after</b></div>`, {}))
  assert.equal(html(a.host), '<div><b>after</b></div>')
  const { result: b } = quiet(() =>
    render(`<div>{{#try}}{{#try}}<Boom />{{#catch}}<Boom />{{/try}}{{#catch e}}<i>outer: {{ e.message }}</i>{{/try}}</div>`, {}),
  )
  assert.equal(html(b.host), '<div><i>outer: built badly</i></div>')
})

test('inner blocks catch first; blocks in rows are independent', () => {
  const source = `<ul>{{#each n in items}}<li>{{#try}}{{#if n.bad}}<Boom />{{#else}}{{ n.name }}{{/if}}{{#catch}}x{{/try}}</li>{{/each}}</ul>`
  const { result: { host, instance } } = quiet(() => render(source, { items: [{ name: 'a' }, { name: 'b', bad: true }, { name: 'c' }] }))
  assert.equal(html(host), '<ul><li>a</li><li>x</li><li>c</li></ul>')
  quiet(() => {
    instance.items[0].bad = true
  })
  assert.equal(html(host), '<ul><li>x</li><li>x</li><li>c</li></ul>')
})

test('outside a {{#try}} a throw still stops the render', () => {
  assert.throws(() => render(`<div><Boom /></div>`, {}), /built badly/)
})

test('parse errors', () => {
  assert.throws(() => parseTemplate('{{#try x}}a{{/try}}'), /\{\{#try\}\} takes nothing/)
  assert.throws(() => parseTemplate('{{#try}}a{{#catch 1}}b{{/try}}'), /Invalid \{\{#catch\}\} names/)
  assert.throws(() => parseTemplate('{{#try}}a'), /\{\{\/try\}\}/)
})

const Chart = `
component Chart

props
  data: any

state
  total: this.data.reduce((a, b) => a + b, 0)

template
  <p class="total">{{ total }}</p>
`

const Flaky = `
component Flaky

onMount {
  throw new Error("could not start")
}

template
  <span>flaky</span>
`

const Home = `
page Home

state
  stats: null
  clicks: 0

action
  fix(retry) {
    this.stats = [1, 2]
    retry()
  }
  boom() {
    this.clicks = this.clicks + 1
    throw new Error("handler failed")
  }

template
  <main>
    {{#try}}<Chart data="{{ stats }}" />{{#catch error, retry}}<p id="failed">The chart failed: {{ error.message }}</p><button id="retry" onclick="{{ fix(retry) }}">retry</button>{{/try}}
    {{#try}}<Flaky />{{#catch error}}<p id="flaky">{{ error.message }}</p>{{/try}}
    {{#try}}<button id="throw" onclick="{{ boom() }}">throw</button><p id="clicks">{{ clicks }}</p>{{#catch}}<p id="caught">caught</p>{{/try}}
  </main>
`

function loadDocument(html) {
  return new Promise((resolve) => {
    const dom = new JSDOM(html, { runScripts: 'dangerously', url: 'http://localhost' })
    dom.window.document.addEventListener('DOMContentLoaded', () => setTimeout(() => resolve(dom), 0))
  })
}

test('a page: a component\'s state and onMount failures are caught; event handler errors are not', async () => {
  const page = await renderPageDocument(Home, { Chart, Flaky }, {
    stylesheets: [], headFile: '/nonexistent', shellFile: '/nonexistent', loadingFile: '/nonexistent',
    extraHead: '<script>window.__errors = []; console.error = (...a) => window.__errors.push(a.map(String).join(" "))</script>',
  })
  const dom = await loadDocument(page)
  const { document } = dom.window
  await new Promise((r) => setTimeout(r, 10))
  assert.match(document.querySelector('#failed').textContent, /^The chart failed: .*reduce/)
  assert.equal(document.querySelector('#flaky').textContent, 'could not start')
  document.querySelector('#retry').click()
  assert.equal(document.querySelector('.total').textContent, '3')
  assert.equal(document.querySelector('#failed'), null)
  // An event handler that throws is not the content failing.
  const errors = []
  dom.window.addEventListener('error', (e) => {
    errors.push(e.message)
    e.preventDefault()
  })
  document.querySelector('#throw').click()
  assert.equal(document.querySelector('#clicks').textContent, '1')
  assert.equal(document.querySelector('#caught'), null)
})

test('the typechecker sees the catch names', () => {
  const diagnostics = typecheckPage(`page P

template
  {{#try}}<p>a</p>{{#catch error, retry}}<p>{{ error.message }} {{ retry() }} {{ nope }}</p>{{/try}}
`)
  const messages = diagnostics.map((d) => d.message)
  assert.ok(messages.every((m) => !/'error'|'retry'/.test(m)), messages.join('\n'))
})
