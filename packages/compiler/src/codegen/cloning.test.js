// Template cloning (staticMarkup.js): the DOM a cloned template builds is
// the DOM building every node builds, also where the HTML parser would
// rearrange markup, and it stays the same through updates.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { generateTemplate } from './generateTemplate.js'
import { parseTemplate } from '../parser/parseTemplate.js'
import { reactive, effect, batch, ifBlock, eachBlock, awaitBlock, lazyBlock, clearRange, __tylixFail, __tylixClone } from '../runtime/reactive.js'

function render(source, state, clone) {
  const { code, rootVar } = generateTemplate(parseTemplate(source), { clone })
  const { document } = new JSDOM().window
  const instance = reactive(structuredClone(state))
  const fn = new Function(
    'document', 'effect', 'instance', 'components', 'batch', 'ifBlock', 'eachBlock', 'awaitBlock', 'lazyBlock', 'clearRange', '__tylixFail', '__tylixClone',
    `${code}\nreturn ${rootVar};`,
  )
  const host = document.createElement('div')
  host.appendChild(fn(document, effect, instance, {}, batch, ifBlock, eachBlock, awaitBlock, lazyBlock, clearRange, __tylixFail, __tylixClone))
  return { host, instance, code }
}

// Structure, including text node boundaries and comments.
function shape(node) {
  if (node.nodeType === 3) return `"${node.data}"`
  if (node.nodeType === 8) return `<!--${node.data}-->`
  const attrs = [...node.attributes].map((a) => `${a.name}=${a.value}`).sort().join(' ')
  const kids = [...node.childNodes].map(shape).join('')
  return `<${node.namespaceURI === 'http://www.w3.org/2000/svg' ? 'svg:' : ''}${node.localName}${attrs ? ' ' + attrs : ''}>${kids}</>`
}
// The structure, once adjacent text nodes are merged (a run of text and
// {{ }} is one text node when cloned, several otherwise), with attributes
// in name order (static ones are in the markup, so they come first).
const normalized = (host) => {
  const copy = host.cloneNode(true)
  copy.normalize()
  return shape(copy)
}

const STATE = { name: 'Ada', n: 2, on: true, items: ['a', 'b'], rows: [{ id: 1, t: 'x' }, { id: 2, t: 'y' }], picked: 'b', html: '<b>raw</b>' }

const CORPUS = [
  ['text runs', `<p>Hello {{ name }}, you have {{ n }} new {{ n === 1 ? 'message' : 'messages' }}.</p>`],
  ['entities and quotes', `<p title="a &quot;q&quot; &amp; b" data-x="{{ '<&>' }}">1 &lt; 2 &amp;&amp; 3 &gt; 2 {{ name }}</p>`],
  ['a block between text', `<p>before {{ name }}{{#if on}}<b>mid</b>{{/if}}{{ n }} after</p>`],
  ['two runs around a block', `<div>{{ name }}{{#each i in items}}<i>{{ i }}</i>{{/each}}{{ n }}</div>`],
  ['div inside p', `<p>intro <div>block {{ name }}</div> outro</p>`],
  ['heading inside p inside span', `<p><span><h2>{{ name }}</h2></span></p>`],
  ['tr straight in table', `<table><tr><td>{{ name }}</td></tr></table>`],
  ['proper table', `<table class="t"><thead><tr><th>Name</th></tr></thead><tbody>{{#each r in rows key r.id}}<tr><td>{{ r.t }}</td><td>{{ r.id }}</td></tr>{{/each}}</tbody></table>`],
  ['td outside tr', `<div><td>cell</td></div>`],
  ['select', `<select bind:value="{{ picked }}"><option value="a">A</option>{{#each i in items}}<option value="{{ i }}">{{ i }}</option>{{/each}}</select>`],
  ['element in option', `<select><option><b>bold</b> {{ name }}</option></select>`],
  ['a inside a', `<a href="/x">outer <a href="/y">inner</a></a>`],
  ['form inside form', `<form><form><input name="q"></form></form>`],
  ['li inside li', `<ul><li>one<li>two</li></li></ul>`],
  ['pre with leading newline', `<pre>\nline one\n  line two {{ name }}</pre>`],
  ['textarea', `<div><textarea>{{ name }}</textarea></div>`],
  ['svg', `<div><svg viewBox="0 0 10 10" class="{{ on ? 'a' : 'b' }}"><path d="M0 0L10 10"></path><linearGradient id="g"><stop offset="0"></stop></linearGradient>{{#if on}}<circle r="1"></circle>{{/if}}</svg></div>`],
  ['html inside svg', `<svg><foreignObject><div>x</div></foreignObject><div>y</div></svg>`],
  ['void elements and booleans', `<div><input type="checkbox" disabled checked="{{ on }}"><br><img src="/a.png" alt="{{ name }}"><input value="{{ name }}" readonly="{{ false }}"></div>`],
  ['events and directives', `<div class="base" class:on="{{ on }}" style:color="{{ on ? 'red' : null }}"><button onclick="{{ n++ }}">+{{ n }}</button></div>`],
  ['raw html and await', `<section>{{@html html}}<span>{{ name }}</span>{{#await Promise.resolve(1)}}wait{{#then v}}{{ v }}{{/await}}</section>`],
  ['nested each in if', `<ul>{{#if on}}{{#each i in items}}<li class="{{ i }}">{{ i }} of {{ name }}</li>{{/each}}{{#else}}<li>none</li>{{/if}}</ul>`],
  ['attribute names', `<div data-A="1" aria-label="{{ name }}" tabIndex="0"></div>`],
  ['comment-like text', `<p>a <!-- not a comment --> b</p>`],
]

for (const [name, source] of CORPUS) {
  test(`cloning builds the same DOM: ${name}`, async () => {
    const a = render(source, STATE, true)
    const b = render(source, STATE, false)
    assert.equal(normalized(a.host), normalized(b.host))
    await Promise.resolve()
    for (const s of [a, b]) {
      s.instance.name = 'Grace'
      s.instance.n = 1
      s.instance.on = false
      s.instance.items.push('c')
      s.instance.rows.reverse()
      s.instance.picked = 'c'
    }
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(normalized(a.host), normalized(b.host))
  })
}

test('cloning is used for the corpus', () => {
  const cloned = CORPUS.filter(([, source]) => /__tylixClone/.test(render(source, STATE, true).code))
  assert.ok(cloned.length >= CORPUS.length - 2, `${cloned.length} of ${CORPUS.length}`)
})

test('where the parser would rearrange markup, the element is built, not cloned', () => {
  const { host } = render(`<table><tr><td>x</td></tr></table>`, STATE, true)
  assert.equal(host.querySelector('table > tr > td').textContent, 'x')
  assert.equal(host.querySelector('tbody'), null)
  const p = render(`<p>a<div>b</div>c</p>`, STATE, true).host
  assert.equal(p.querySelector('p > div').textContent, 'b')
})

test('a text run with {{ }} is one text node, set by one effect', () => {
  const { host, instance, code } = render(`<p>Hi {{ name }}, {{ n }} left</p>`, STATE, true)
  const p = host.firstChild
  assert.equal(p.childNodes.length, 1)
  assert.equal(p.textContent, 'Hi Ada, 2 left')
  instance.n = 0
  assert.equal(p.textContent, 'Hi Ada, 0 left')
  assert.equal(code.match(/effect\(/g).length, 1)
})

test('one parse per template and document', () => {
  const source = `<ul class="list">{{#each i in items}}<li class="row"><b>{{ i }}</b></li>{{/each}}</ul>`
  const { code } = generateTemplate(parseTemplate(source))
  assert.equal(code.match(/__tylixClone\(/g).length, 2)
  const { host, instance } = render(source, { items: ['a', 'b', 'c'] }, true)
  assert.equal(host.querySelectorAll('li.row b').length, 3)
  instance.items.push('d')
  assert.equal(host.querySelectorAll('li.row').length, 4)
})
