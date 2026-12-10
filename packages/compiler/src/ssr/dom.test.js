import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Document, SVG_NS, FREE, serializeChildren, packOrder } from './dom.js'

function fresh() {
  const doc = new Document()
  const root = doc.createElement('div')
  doc.__count = 0
  return { doc, root }
}

test('serializes with markers the browser undoes, and numbers in document order', () => {
  const { doc, root } = fresh()
  const p = doc.createElement('p') // 0
  p.appendChild(doc.createTextNode('a < b & "c"')) // 1
  p.appendChild(doc.createTextNode('next')) // 2
  p.appendChild(doc.createTextNode('')) // 3
  const c = doc.createComment('if') // 4
  root.appendChild(c)
  root.appendChild(p)
  const out = serializeChildren(root)
  assert.equal(out.html, '<!--if--><p>a &lt; b &amp; "c"<!--$s-->next<!--$e--></p>')
  assert.deepEqual(out.order, [4, 0, 1, 2, 3])
  assert.deepEqual(packOrder(out.order), [4, 1, 0, 4])
  assert.deepEqual(packOrder([3, 4, 5, 9, -8]), [3, 3, 9, 1, -8, 1])
})

test('attributes, properties, void and foreign elements', () => {
  const { doc, root } = fresh()
  const input = doc.createElement('input')
  input.setAttribute('class', 'x "y"')
  input.value = 'typed & sent'
  input.checked = true
  const area = doc.createElement('textarea')
  area.value = '\nfirst line'
  const select = doc.createElement('select')
  for (const v of ['a', 'b']) {
    const o = doc.createElement('option')
    o.setAttribute('value', v)
    select.appendChild(o)
  }
  select.value = 'b'
  const svg = doc.createElementNS(SVG_NS, 'svg')
  svg.appendChild(doc.createElementNS(SVG_NS, 'linearGradient'))
  const br = doc.createElement('br')
  root.append(input, area, select, svg, br)
  const out = serializeChildren(root)
  assert.equal(
    out.html,
    '<input class="x &quot;y&quot;" value="typed &amp; sent" checked><textarea>\n\nfirst line</textarea>' +
      '<select><option value="a"></option><option value="b" selected></option></select>' +
      '<svg><linearGradient></linearGradient></svg><br>',
  )
  // The textarea's own children are not the render's.
  assert.equal(out.order[1], -1 - area.__i)
})

test('innerHTML stays text between raw markers; DOM-made nodes get no number', () => {
  const { doc, root } = fresh()
  const t = doc.createElement('template')
  t.innerHTML = '<b>bold</b>'
  root.appendChild(t.content)
  const p = doc.createElement('p')
  p.textContent = 'set'
  p.append('more')
  root.appendChild(p)
  const out = serializeChildren(root)
  assert.equal(out.html, '<!--$r--><b>bold</b><!--$/r--><p>set<!--$s-->more</p>')
  assert.deepEqual(out.order, [p.__i, FREE, FREE])
  assert.deepEqual(packOrder(out.order), [p.__i, 1, FREE, 1, FREE, 1])
  assert.equal(doc.__count, 2) // the template and the <p>
})

test('classList, style, dataset and simple selectors', () => {
  const { doc, root } = fresh()
  const el = doc.createElement('div')
  el.classList.add('a', 'b')
  el.classList.toggle('a', false)
  el.style.setProperty('margin-top', '4px')
  el.style.color = 'red'
  el.dataset.userId = '7'
  el.setAttribute('data-tylix-slot', 'true')
  root.appendChild(el)
  assert.equal(serializeChildren(root).html, '<div class="b" style="margin-top: 4px; color: red;" data-user-id="7" data-tylix-slot="true"></div>')
  assert.equal(root.querySelector('[data-tylix-slot]'), el)
  assert.equal(root.querySelector('div.b[data-user-id="7"]'), el)
  assert.equal(root.querySelector('section, .b'), el)
  assert.equal(root.querySelector('div > p'), null)
})
