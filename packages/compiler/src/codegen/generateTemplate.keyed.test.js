import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { generateTemplate } from './generateTemplate.js'
import { parseTemplate } from '../parser/parseTemplate.js'
import { reactive, effect, batch, ifBlock, eachBlock, __tylixFail, __tylixClone } from '../runtime/reactive.js'

function render(templateSource, instance, components = {}) {
  const { code, rootVar } = generateTemplate(parseTemplate(templateSource))
  const { document } = new JSDOM().window
  const fn = new Function('document', 'effect', 'instance', 'components', 'batch', 'ifBlock', 'eachBlock', '__tylixFail', '__tylixClone', `${code}\nreturn ${rootVar};`)
  const root = fn(document, effect, instance, components, batch, ifBlock, eachBlock, __tylixFail, __tylixClone)
  return { root, document }
}

const texts = (root, selector = 'li') => [...root.querySelectorAll(selector)].map((el) => el.textContent)

test('{{#each}} keeps the rows of items still in the list', () => {
  const a = { name: 'a' }
  const b = { name: 'b' }
  const state = reactive({ items: [a, b] })
  const { root } = render('<ul>{{#each item in items}}<li>{{ item.name }}</li>{{/each}}</ul>', state)
  const [liA, liB] = root.querySelectorAll('li')
  state.items.push({ name: 'c' })
  const after = root.querySelectorAll('li')
  assert.deepEqual(texts(root), ['a', 'b', 'c'])
  assert.equal(after[0], liA)
  assert.equal(after[1], liB)
})

test('{{#each}} moves rows on a swap instead of rebuilding them', () => {
  const state = reactive({ items: ['a', 'b', 'c', 'd'].map((name) => ({ name })) })
  const { root } = render('<ul>{{#each item in items}}<li>{{ item.name }}</li>{{/each}}</ul>', state)
  const before = [...root.querySelectorAll('li')]
  batch(() => {
    const items = state.items
    const first = items[1]
    items[1] = items[3]
    items[3] = first
  })
  const after = [...root.querySelectorAll('li')]
  assert.deepEqual(texts(root), ['a', 'd', 'c', 'b'])
  assert.deepEqual(after, [before[0], before[3], before[2], before[1]])
})

test('{{#each}} removes exactly the removed row', () => {
  const state = reactive({ items: [1, 2, 3].map((id) => ({ id })) })
  const { root } = render('<ul>{{#each item in items}}<li>{{ item.id }}</li>{{/each}}</ul>', state)
  const before = [...root.querySelectorAll('li')]
  state.items.splice(1, 1)
  const after = [...root.querySelectorAll('li')]
  assert.deepEqual(texts(root), ['1', '3'])
  assert.deepEqual(after, [before[0], before[2]])
})

test('{{#each}} handles repeated primitive items', () => {
  const state = reactive({ items: ['x', 'y', 'x'] })
  const { root } = render('<ul>{{#each item in items}}<li>{{ item }}</li>{{/each}}</ul>', state)
  state.items = ['x', 'x', 'y', 'x']
  assert.deepEqual(texts(root), ['x', 'x', 'y', 'x'])
  state.items = ['y']
  assert.deepEqual(texts(root), ['y'])
})

test('{{#each}} reorders a whole list and survives random shuffles', () => {
  const state = reactive({ items: Array.from({ length: 30 }, (_, id) => ({ id })) })
  const { root } = render('<ul>{{#each item in items}}<li>{{ item.id }}</li>{{/each}}</ul>', state)
  let seed = 7
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  for (let round = 0; round < 40; round++) {
    const next = state.items.filter(() => rand() > 0.2)
    for (let i = next.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1))
      ;[next[i], next[j]] = [next[j], next[i]]
    }
    if (rand() > 0.5) next.push({ id: 100 + round })
    state.items = next
    assert.deepEqual(texts(root), next.map((item) => String(item.id)))
  }
})

test('{{#each ... key ...}} keeps a row when its item is replaced by a new object with the same key', () => {
  const state = reactive({ posts: [{ id: 1, title: 'One' }, { id: 2, title: 'Two' }] })
  const { root } = render('<ul>{{#each post in posts key post.id}}<li>{{ post.title }}</li>{{/each}}</ul>', state)
  const [first, second] = root.querySelectorAll('li')
  state.posts = [{ id: 1, title: 'One (edited)' }, { id: 2, title: 'Two' }, { id: 3, title: 'Three' }]
  const after = root.querySelectorAll('li')
  assert.deepEqual(texts(root), ['One (edited)', 'Two', 'Three'])
  assert.equal(after[0], first)
  assert.equal(after[1], second)
})

test('{{#each ... key ...}} with a destructured item updates the names in place', () => {
  const state = reactive({ rows: [{ id: 1, name: 'a' }] })
  const { root } = render('<ul>{{#each { id, name } in rows key id}}<li>{{ id }}:{{ name }}</li>{{/each}}</ul>', state)
  const li = root.querySelector('li')
  state.rows = [{ id: 1, name: 'b' }]
  assert.equal(root.querySelector('li'), li)
  assert.equal(li.textContent, '1:b')
})

test('the index variable follows a row when rows before it are removed', () => {
  const state = reactive({ items: ['a', 'b', 'c'].map((name) => ({ name })) })
  const { root } = render('<ul>{{#each item, i in items}}<li>{{ i }}-{{ item.name }}</li>{{/each}}</ul>', state)
  const c = root.querySelectorAll('li')[2]
  state.items.shift()
  assert.deepEqual(texts(root), ['0-b', '1-c'])
  assert.equal(root.querySelectorAll('li')[1], c)
})

test('{{#else}} shows for an empty list and goes away again', () => {
  const state = reactive({ items: [] })
  const { root } = render('<ul>{{#each item in items}}<li>{{ item }}</li>{{#else}}<p>None</p>{{/each}}</ul>', state)
  assert.equal(root.querySelector('p')?.textContent, 'None')
  state.items = ['x']
  assert.equal(root.querySelector('p'), null)
  assert.deepEqual(texts(root), ['x'])
  state.items = []
  assert.equal(root.querySelector('p')?.textContent, 'None')
  assert.equal(root.querySelectorAll('li').length, 0)
})

test('nested {{#each}} inside a keyed row follows the outer item', () => {
  const state = reactive({ groups: [{ id: 1, tags: ['a', 'b'] }] })
  const { root } = render(
    '<div>{{#each g in groups key g.id}}<ul>{{#each t in g.tags}}<li>{{ t }}</li>{{/each}}</ul>{{/each}}</div>',
    state,
  )
  const ul = root.querySelector('ul')
  state.groups = [{ id: 1, tags: ['c'] }]
  assert.equal(root.querySelector('ul'), ul)
  assert.deepEqual(texts(root), ['c'])
})

test('rows with several root nodes and blocks move as a whole', () => {
  const state = reactive({ items: [{ n: 1, on: true }, { n: 2, on: false }, { n: 3, on: true }] })
  const { root } = render(
    '<div>{{#each item in items}}<b>{{ item.n }}</b>{{#if item.on}}<i>on</i>{{/if}}{{/each}}</div>',
    state,
  )
  state.items = [state.items[2], state.items[0], state.items[1]]
  assert.equal(root.textContent, '3on1on2')
  state.items[1].on = false
  assert.equal(root.textContent, '3on12')
})

test('{{#if}} keeps its branch when the condition changes but the branch does not', () => {
  const state = reactive({ count: 1 })
  const { root } = render('<div>{{#if count > 0}}<p>positive</p>{{#else}}<p>none</p>{{/if}}</div>', state)
  const p = root.querySelector('p')
  state.count = 2
  assert.equal(root.querySelector('p'), p, 'same branch, same node')
  state.count = 0
  assert.equal(root.querySelector('p').textContent, 'none')
  state.count = 3
  assert.equal(root.querySelector('p').textContent, 'positive')
  assert.notEqual(root.querySelector('p'), p)
})

test('{{#else if}} chains pick the right branch', () => {
  const state = reactive({ n: 0 })
  const { root } = render('<div>{{#if n === 1}}one{{#else if n === 2}}two{{#else}}other{{/if}}</div>', state)
  const seen = []
  for (const n of [1, 2, 3, 1]) {
    state.n = n
    seen.push(root.textContent)
  }
  assert.deepEqual(seen, ['one', 'two', 'other', 'one'])
})

test('an event handler is one batch: two writes, one update', () => {
  const state = reactive({ a: 0, b: 0 })
  let renders = 0
  state.bump = function () {
    this.a++
    this.b++
  }
  const { root, document } = render('<div><button onclick="{{ bump() }}">go</button><span>{{ a + b }}</span></div>', state)
  effect(() => {
    state.a + state.b
    renders++
  })
  root.querySelector('button').dispatchEvent(new document.defaultView.Event('click'))
  assert.equal(root.querySelector('span').textContent, '2')
  assert.equal(renders, 2)
})
