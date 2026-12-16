// Dev source markers (sourceMarkers.js): every statement, template
// expression, handler and action names its .tyx file line.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderPageDocument, renderSharedAssets } from '../renderPageDocument.js'

const page = `page P

state
  post: null

action
  boom() {
    const x = 1
    if (x) {
      throw new Error("kaput")
    }
  }

template
  <h1>hi</h1>
  <p onclick="{{ boom() }}" use:mark>{{ post.title }}</p>
  <Card />
`
const card = `component Card

state
  n: 1

action
  go() {
    this.n++
  }

template
  <b>{{ n.x.y }}</b>
`
const opts = { capabilitiesDir: '/nonexistent', headFile: '/nonexistent', shellFile: '/nonexistent', loadingFile: '/nonexistent' }

test('markers name the unit and the line of its file', async () => {
  const html = await renderPageDocument(page, { Card: card }, { ...opts, sourceMarkers: true })
  for (const expected of [
    '/*@P:8*/const x = 1',
    '/*@P:10*/throw new Error("kaput")',
    'return /*@P:16*/instance.post.title',
    '/*@P:16*/el1.addEventListener("click"',
    '{ /*@P:16*/instance.boom(); }',
    '(__el, __v) => /*@P:16*/instance.mark(__el, __v)',
    '/*@Card:8*/(this.n++)',
    'return /*@Card:12*/instance.n.x.y',
  ]) assert.ok(html.includes(expected), `missing ${expected}`)
})

test('off by default: production output has none', async () => {
  const html = await renderPageDocument(page, { Card: card }, opts)
  assert.doesNotMatch(html, /\/\*@/)
  const assets = await renderSharedAssets({ components: { Card: card }, capabilitiesDir: '/nonexistent' })
  assert.doesNotMatch(assets.app.code, /\/\*@/)
  const dev = await renderSharedAssets({ components: { Card: card }, capabilitiesDir: '/nonexistent', sourceMarkers: true })
  assert.match(dev.app.code, /\/\*@Card:8\*\/\(this\.n\+\+\)/)
})
