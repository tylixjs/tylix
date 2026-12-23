import test from 'node:test'
import assert from 'node:assert/strict'
import { createLoadMemory, runServerRender } from './serverRender.js'

// A page that loads a list, then something for its first item.
const page = async ({ load }) => {
  const list = await load('/api/list')
  const item = await load(`/api/items/${list.data[0]}`)
  return { html: String(item.data), data: {} }
}

function host(answers) {
  const log = []
  const load = async (url) => {
    log.push(url)
    await new Promise((resolve) => setTimeout(resolve, 5))
    log.push(`${url} done`)
    return { status: 200, data: answers[url] ?? null }
  }
  return { load, log }
}
const user = (id) => ({ user: { id } })

test('the second render starts a chain of loads together, once each', async () => {
  const memory = createLoadMemory()
  const answers = { '/api/list': [7], '/api/items/7': 'seven', '/api/items/8': 'eight' }
  const first = host(answers)
  const go = (h, session = null) => runServerRender(page, { url: '/', session, load: h.load, memory })
  assert.equal((await go(first)).html, 'seven')
  assert.deepEqual(first.log, ['/api/list', '/api/list done', '/api/items/7', '/api/items/7 done'])
  const second = host(answers)
  assert.equal((await go(second)).html, 'seven')
  assert.deepEqual(second.log.slice(0, 2), ['/api/list', '/api/items/7'])
  assert.equal(second.log.length, 4)
  // The list changed: the page is right, and the old item is forgotten.
  answers['/api/list'] = [8]
  assert.equal((await go(host(answers))).html, 'eight')
  assert.deepEqual(memory.expected('/', 'guest'), ['/api/list', '/api/items/8'])
})

test("a visitor's own URLs are never loaded for another", async () => {
  const memory = createLoadMemory()
  const visit = async (id, item) => {
    const h = host({ '/api/list': [item] })
    await runServerRender(page, { url: '/', session: user(id), load: h.load, memory })
    return h.log.filter((line) => !line.endsWith('done'))
  }
  assert.deepEqual(await visit(1, 10), ['/api/list', '/api/items/10'])
  assert.deepEqual(await visit(2, 20), ['/api/list', '/api/items/20'])
  // Two visitors asked for the list: it is started for everybody.
  assert.deepEqual(memory.expected('/', 'user 3'), ['/api/list'])
  assert.deepEqual(await visit(3, 30), ['/api/list', '/api/items/30'])
  // Someone whose id the session doesn't say: nothing is remembered.
  await runServerRender(page, { url: '/x', session: { user: { name: 'A' } }, load: host({ '/api/list': [1] }).load, memory })
  assert.deepEqual(memory.expected('/x', null), [])
  assert.deepEqual(memory.expected('/x', 'guest'), [])
})

test('asking twice loads twice; a load that fails fails only for who asks', async () => {
  const memory = createLoadMemory()
  let calls = 0
  let fail = false
  const load = async () => {
    calls++
    if (fail) throw new Error('down')
    return { status: 200, data: calls }
  }
  const twice = async ({ load }) => ({ html: `${(await load('/api/a')).data},${(await load('/api/a')).data}` })
  await runServerRender(twice, { url: '/', load, memory })
  assert.equal((await runServerRender(twice, { url: '/', load, memory })).html, '3,4')
  fail = true
  assert.equal((await runServerRender(async () => ({ html: 'no loads' }), { url: '/', load, memory })).html, 'no loads')
  assert.deepEqual(memory.expected('/', 'guest'), [])
  assert.match(String((await runServerRender(twice, { url: '/', load, memory })).error), /down/)
})

test('the memory is bounded', () => {
  const memory = createLoadMemory({ maxPages: 2 })
  for (const p of ['/a', '/b', '/a', '/c']) memory.learn(p, 'guest', new Set(['/api/x', 'https://other.example/']))
  assert.deepEqual(['/a', '/b', '/c'].map((p) => memory.expected(p, 'guest')), [['/api/x'], [], ['/api/x']])
})
