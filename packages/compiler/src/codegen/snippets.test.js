// Template snippets: {{#snippet name(params)}}…{{/snippet}} and
// {{@render name(args)}}.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { generateTemplate } from './generateTemplate.js'
import { parseTemplate } from '../parser/parseTemplate.js'
import { reactive, effect, batch, ifBlock, eachBlock, awaitBlock, lazyBlock, clearRange, __tylixFail, __tylixClone, renderSnippet } from '../runtime/reactive.js'
import { typecheckPage } from '../typecheckPage.js'

// A component <Box> that renders its default slot, then its "footer" slot.
const components = {
  Box: {
    mount(doc, props) {
      const el = doc.createElement('aside')
      if (props.__slots?.default) el.appendChild(props.__slots.default(doc))
      if (props.__slots?.footer) el.appendChild(props.__slots.footer(doc))
      return { node: el }
    },
  },
  // <Show v="..."> shows its prop, following it.
  Show: {
    mount(doc, props) {
      const el = doc.createElement('span')
      effect(() => {
        el.textContent = String(props.v)
      })
      return { node: el }
    },
  },
}

function render(source, state, clone = true) {
  const { code, rootVar } = generateTemplate(parseTemplate(source), { clone })
  const { document } = new JSDOM().window
  const instance = reactive(structuredClone(state))
  const fn = new Function(
    'document', 'effect', 'instance', 'components', 'batch', 'ifBlock', 'eachBlock', 'awaitBlock', 'lazyBlock', 'clearRange', '__tylixFail', '__tylixClone', 'renderSnippet',
    `${code}\nreturn ${rootVar};`,
  )
  const host = document.createElement('div')
  host.appendChild(fn(document, effect, instance, components, batch, ifBlock, eachBlock, awaitBlock, lazyBlock, clearRange, __tylixFail, __tylixClone, renderSnippet))
  return { host, instance, code }
}

const html = (host) => host.innerHTML.replace(/<!--[^>]*-->/g, '')

test('a snippet renders with its arguments, in a list, cloned or not', () => {
  const source = `<ul>{{#snippet row(user, mark)}}<li class="{{ user.role }}">{{ user.name }}{{ mark }}</li>{{/snippet}}{{#each u in users}}{{@render row(u, "!")}}{{/each}}</ul>`
  for (const clone of [true, false]) {
    const { host, instance } = render(source, { users: [{ name: 'Ann', role: 'admin' }, { name: 'Bo', role: 'dev' }] }, clone)
    assert.equal(html(host), '<ul><li class="admin">Ann!</li><li class="dev">Bo!</li></ul>', `clone: ${clone}`)
    instance.users.push({ name: 'Cy', role: 'ops' })
    assert.equal(html(host), '<ul><li class="admin">Ann!</li><li class="dev">Bo!</li><li class="ops">Cy!</li></ul>')
  }
})

test('what the snippet reads, and new argument values, update the same nodes', () => {
  const source = `<div>{{#snippet badge(user, n)}}<b>{{ user.name }}</b><i>{{ n }}</i>{{/snippet}}{{@render badge(user, count)}}</div>`
  const { host, instance } = render(source, { user: { name: 'Ann' }, count: 1 })
  const b = host.querySelector('b')
  instance.user.name = 'Bea'
  assert.equal(html(host), '<div><b>Bea</b><i>1</i></div>')
  assert.equal(host.querySelector('b'), b, 'same node: only its text changed')
  instance.count = 2
  assert.equal(html(host), '<div><b>Bea</b><i>2</i></div>')
  instance.user = { name: 'Cy' }
  assert.equal(html(host), '<div><b>Cy</b><i>2</i></div>')
  assert.equal(host.querySelector('b'), b, 'new argument values update the same nodes')
})

test('keyed rows that get a new object for the same key show it', () => {
  const source = `<ul>{{#snippet row(p)}}<li>{{ p.title }}</li>{{/snippet}}{{#each p in posts key p.id}}{{@render row(p)}}{{/each}}</ul>`
  const { host, instance } = render(source, { posts: [{ id: 1, title: 'One' }, { id: 2, title: 'Two' }] })
  const first = host.querySelector('li')
  instance.posts = [{ id: 1, title: 'One again' }, { id: 2, title: 'Two' }]
  assert.equal(html(host), '<ul><li>One again</li><li>Two</li></ul>')
  assert.equal(host.querySelector('li'), first)
})

test('a component prop from a snippet parameter follows a new argument', () => {
  const source = `<div>{{#snippet card(u)}}<Show v="{{ u.name }}" />{{/snippet}}{{@render card(user)}}</div>`
  const { host, instance } = render(source, { user: { name: 'Ann' } })
  const span = host.querySelector('span')
  instance.user = { name: 'Bo' }
  assert.equal(html(host), '<div><span>Bo</span></div>')
  assert.equal(host.querySelector('span'), span)
})

test('snippets call themselves and each other; no arguments is a plain call', () => {
  const source = `{{#snippet tree(node)}}<li>{{ node.name }}{{#if node.kids.length}}<ul>{{#each k in node.kids}}{{@render tree(k)}}{{/each}}</ul>{{/if}}</li>{{/snippet}}{{#snippet title()}}<h1>Tree</h1>{{/snippet}}<section>{{@render title()}}<ul>{{@render tree(root)}}</ul></section>`
  const { host, instance, code } = render(source, { root: { name: 'a', kids: [{ name: 'b', kids: [{ name: 'c', kids: [] }] }] } })
  assert.equal(html(host), '<section><h1>Tree</h1><ul><li>a<ul><li>b<ul><li>c</li></ul></li></ul></li></ul></section>')
  assert.match(code, /const render\d+ = __snippet_title\(document, \{ args: \[\], effect, sync\(\) \{\}, track\(\) \{\} \}\);/)
  instance.root.kids[0].kids.push({ name: 'd', kids: [] })
  assert.equal(html(host), '<section><h1>Tree</h1><ul><li>a<ul><li>b<ul><li>c</li><li>d</li></ul></li></ul></li></ul></section>')
})

test('a snippet sees the block it is in, and is declared through plain elements', () => {
  const source = `<div>{{#each g in groups}}<p>{{#snippet item(x)}}<i>{{ g.name }}:{{ x }}</i>{{/snippet}}{{#each x in g.items}}{{@render item(x)}}{{/each}}</p>{{/each}}</div>`
  const { host } = render(source, { groups: [{ name: 'a', items: [1, 2] }, { name: 'b', items: [3] }] })
  assert.equal(html(host), '<div><p><i>a:1</i><i>a:2</i></p><p><i>b:3</i></p></div>')
})

test('snippets in a component\'s content can be rendered in any of its slots', () => {
  const source = `<Box>{{#snippet tag(t)}}<em>{{ t }}</em>{{/snippet}}<p>{{@render tag("body")}}</p><footer slot="footer">{{@render tag("foot")}}</footer></Box>`
  const { host } = render(source, {})
  assert.equal(html(host), '<aside><p><em>body</em></p><footer><em>foot</em></footer></aside>')
})

test('unknown, out-of-scope and duplicate snippets are compile errors', () => {
  const compile = (src) => generateTemplate(parseTemplate(src))
  assert.throws(() => compile('<p>{{@render nope()}}</p>'), /\{\{@render nope\(…\)\}\} \(line 1\): there is no \{\{#snippet nope\}\}/)
  assert.throws(() => compile('{{#if a}}{{#snippet s()}}<b></b>{{/snippet}}{{/if}}{{@render s()}}'), /no \{\{#snippet s\}\}/)
  assert.throws(() => compile('{{#snippet s()}}<b></b>{{/snippet}}<p>{{#snippet s()}}<i></i>{{/snippet}}</p>'), /declared twice/)
  // A nested block may declare its own with the same name.
  compile('{{#snippet s()}}<b></b>{{/snippet}}{{#if a}}{{#snippet s()}}<i></i>{{/snippet}}{{@render s()}}{{/if}}{{@render s()}}')
})

test('parse errors name the problem', () => {
  assert.throws(() => parseTemplate('{{@render row}}'), /takes a snippet call/)
  assert.throws(() => parseTemplate('{{#snippet a(b c)}}{{/snippet}}'), /Invalid \{\{#snippet\}\} parameter "b c"/)
  assert.throws(() => parseTemplate('{{#snippet a(b, b)}}{{/snippet}}'), /parameter twice/)
  assert.throws(() => parseTemplate('{{#snippet a()}}x'), /\{\{\/snippet\}\}/)
})

test('the typechecker checks snippet bodies and render arguments', () => {
  const diagnostics = typecheckPage(`page P

state
  count(number): 0

template
  {{#snippet row(user, { id })}}<li>{{ user.name }} {{ id }} {{ count.toFixed(1) }} {{ count.nope }}</li>{{/snippet}}
  <ul>{{@render row({ name: "a" }, count.missing)}}</ul>
`)
  const messages = diagnostics.map((d) => `${d.line}: ${d.message}`).join('\n')
  assert.match(messages, /7: .*'nope'/)
  assert.match(messages, /8: .*'missing'/)
  assert.equal(diagnostics.length, 2, messages)
})
