import { test } from 'node:test'
import assert from 'node:assert/strict'
import jsdom from 'jsdom'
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

// What a browser makes of the HTML, with JavaScript on and off.
function parsed(html) {
  const page = `<!doctype html><body>${html}</body>`
  return ['outside-only', undefined].map((runScripts) => new jsdom.JSDOM(page, { runScripts }).window.document)
}

test('text and attributes inside <script>, <style>, <noscript> and the like never end the element', () => {
  for (const tag of ['script', 'style', 'noscript', 'iframe', 'xmp', 'noembed', 'noframes', 'textarea', 'title']) {
    for (const parts of [
      [`</${tag}><img src=x onerror=alert(1)>`],
      [`</${tag.toUpperCase()} ><img src=x>`],
      ['</' + tag.slice(0, 2), tag.slice(2) + '><img src=x>'],
      ['<!--<script>', `</${tag}><img src=x>`],
    ]) {
      const { doc, root } = fresh()
      const el = doc.createElement(tag)
      for (const part of parts) el.appendChild(doc.createTextNode(part))
      root.appendChild(el)
      const after = doc.createElement('p')
      after.setAttribute('id', 'after')
      root.appendChild(after)
      for (const page of parsed(serializeChildren(root).html)) {
        assert.equal(page.querySelector('img'), null, `${tag}: ${parts}`)
        assert.ok(page.getElementById('after'), `${tag} closes: ${parts}`)
      }
    }
    const { doc, root } = fresh()
    const el = doc.createElement(tag)
    const inner = doc.createElement('b')
    inner.setAttribute('title', `</${tag}><img src=x>`)
    el.appendChild(inner)
    root.appendChild(el)
    for (const page of parsed(serializeChildren(root).html)) assert.equal(page.querySelector('img'), null, `${tag} attribute`)
  }
})

test('data and strings in <script> and <style> keep their meaning', () => {
  const { doc, root } = fresh()
  const data = { name: '</script><Script>alert(1)</SCRIPT> <!-- & "x" </style>' }
  const script = doc.createElement('script')
  script.setAttribute('type', 'application/ld+json')
  script.appendChild(doc.createTextNode(JSON.stringify(data)))
  root.appendChild(script)
  const style = doc.createElement('style')
  style.appendChild(doc.createTextNode('a > b { color: red } p::after { content: "</style>" }'))
  root.appendChild(style)
  const [page] = parsed(serializeChildren(root).html)
  assert.deepEqual(JSON.parse(page.querySelector('script').textContent), data)
  const [ab, after] = page.styleSheets[0].cssRules
  assert.equal(ab.style.color, 'red')
  assert.match(after.cssText, /content: "<\/(style|\\73 tyle)>"/)
})

test('style.setProperty takes one value, as in a browser', () => {
  const { doc } = fresh()
  const styleOf = (value, name = 'color') => {
    const el = doc.createElement('p')
    el.setAttribute('style', 'margin: 0')
    el.style.setProperty(name, value)
    return el.getAttribute('style')
  }
  for (const value of [
    'red; position: fixed',
    'red;',
    'red !important',
    'red } body { color: red',
    'a) ; position: fixed; x: (',
    '"open',
    "'a\n'; position: fixed; x: ''",
    'url(//x.test',
    'url(/*); position: fixed; x: */)',
    'url(a"); position: fixed; x: url(")',
    'u\\72l(/*); position: fixed; x: */)',
    'u\\72 l(/*); position: fixed; x: */)',
    '1.url(/*); position: fixed; x: */)',
    '/* open',
    'red\\',
  ]) {
    assert.equal(styleOf(value), 'margin: 0', value)
  }
  for (const value of [
    'red',
    'rgb(1, 2, 3)',
    'url("a;b.png")',
    'url(data:image/png;base64,iVBORw0KGgo=)',
    '"a; b" / 2',
    'calc((1px + 2px) * 3)',
    'var(--x, {a: b; c: d})',
    'Foo\\ Bar',
    '/* a; b */ red',
    '#url(a)',
  ]) {
    assert.equal(styleOf(value), `margin: 0; color: ${value};`, value)
  }
  assert.equal(styleOf('red', 'color: red; position'), 'margin: 0')
  // A ";" inside a url() doesn't cut it when another property is set.
  const el = doc.createElement('p')
  el.style.backgroundImage = 'url(data:image/png;base64,iVBORw0KGgo=)'
  el.style.setProperty('width', '10px')
  el.style.setProperty('height', '4px', 'important')
  assert.equal(el.getAttribute('style'), 'background-image: url(data:image/png;base64,iVBORw0KGgo=); width: 10px; height: 4px !important;')
  assert.equal(el.style.getPropertyPriority('height'), 'important')
  el.style.width = ''
  assert.equal(el.style.width, '')
})

test('names that would end the tag are refused', () => {
  const { doc } = fresh()
  const el = doc.createElement('p')
  for (const name of ['', 'x onclick=alert(1)', 'a>', 'a/b', 'a=b', 'a\nb']) assert.throws(() => el.setAttribute(name, 'v'), /can't be the name of an attribute/)
  for (const tag of ['', 'img src=x', 'p>', '1a', 'a/b']) assert.throws(() => doc.createElement(tag), /can't be the name of an element/)
  el.setAttribute('xlink:href', '#a')
  assert.equal(doc.createElement('my-element').localName, 'my-element')
})

test('long broken styles and markup are read in one pass', () => {
  const { doc, root } = fresh()
  const start = process.cpuUsage()
  for (const text of ['(;'.repeat(200_000), '\\'.repeat(400_000), 'a:' + ' '.repeat(400_000) + '!x', '"\n;'.repeat(200_000)]) {
    const el = doc.createElement('p')
    el.setAttribute('style', text)
    el.style.setProperty('color', 'red')
    assert.match(el.getAttribute('style'), /color: red;$/)
  }
  root.innerHTML = '<'.repeat(400_000)
  assert.equal(root.firstChild.textContent.length, 400_000)
  const { user } = process.cpuUsage(start)
  assert.ok(user < 3_000_000, `took ${user / 1000} ms`)
})
