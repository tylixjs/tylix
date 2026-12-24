// HTML, SVG and PDFs from somebody who wants to stop the server: a small
// document may take little time and memory, or be refused.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import { mergePdfs, renderPdf } from '../src/index.js'
import { decodeEntities, parseCss, parseMarkup, parseStyle } from '../src/util/markup.js'
import { parseColor } from '../src/util/color.js'
import { parsePath } from '../src/graphics/svgPath.js'
import { listMarker } from '../src/layout/build.js'
import { htmlToNodes } from '../src/html/htmlToNodes.js'

const seconds = async (limit, name, work) => {
  const start = process.cpuUsage()
  const result = await work()
  const { user, system } = process.cpuUsage(start)
  assert.ok(user + system < limit * 1e6, `${name}: ${Math.round((user + system) / 1000)} ms of processor time`)
  return result
}
const svg = (body) => renderPdf({ content: [{ svg: `<svg width="100" height="100">${body}</svg>`, width: 100 }] })
const html = (body) => renderPdf({ content: [{ html: body }] })
const latin = (bytes) => Buffer.from(bytes).toString('latin1')

test('a number after Z in a path is skipped', () => {
  assert.deepEqual(parsePath('M0 0L5 5z1 2 3L4 4'), [['M', 0, 0], ['L', 5, 5], ['Z'], ['L', 4, 4]])
  // An arc that ends early doesn't throw.
  assert.equal(parsePath('M0 0a1 1 0')[0][0], 'M')
})

test('<use>: not inside itself, and not without end', async () => {
  const one = await svg('<g id="a"><rect width="5" height="5"/><use href="#a"/></g>')
  assert.match(latin(one), /^%PDF/)
  const doubled = '<defs><g id="l0"><rect width="1" height="1"/></g>' + Array.from({ length: 40 }, (_, i) => `<g id="l${i + 1}"><use href="#l${i}"/><use href="#l${i}"/></g>`).join('') + '</defs><use href="#l40"/>'
  await assert.rejects(seconds(10, 'doubled', () => svg(doubled)), /too much work/)
  const chain = '<defs><g id="l0"/>' + Array.from({ length: 100 }, (_, i) => `<g id="l${i + 1}"><use href="#l${i}"/></g>`).join('') + '</defs><use href="#l100"/>'
  await assert.rejects(svg(chain), /more than 64 <use>/)
  // A long path drawn many times.
  await assert.rejects(seconds(20, 'long path', () => svg(`<defs><path id="p" d="M0 0${'h1'.repeat(100_000)}"/></defs>${'<use href="#p"/>'.repeat(20_000)}`)), /too much work/)
  // An icon used all over a page is fine, and so is a long SVG.
  await svg(`<defs><g id="i">${'<path d="M0 0h1v1z"/>'.repeat(5)}</g></defs>${'<use href="#i"/>'.repeat(2000)}`)
  await svg('<path d="M0 0h1v1z" fill="red"/>'.repeat(20_000))
})

test('a picture used twice in an SVG is in the PDF once', async () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
  const bytes = await svg(`<defs><image id="i" href="${png}" width="5" height="5"/></defs><use href="#i"/><use href="#i" x="9"/>`)
  assert.equal(latin(bytes).match(/\/Subtype \/Image/g).length, 1)
})

test('markup, styles and colors are read in time that grows with their length', async () => {
  const spaces = ' '.repeat(100_000)
  await seconds(8, 'all of them', () => {
    parseCss('/*'.repeat(200_000))
    parseCss('a'.repeat(200_000))
    parseStyle(`fill:red${spaces}x`)
    parseMarkup('<style></style>'.repeat(30_000), { html: true })
    parseMarkup('<b>'.repeat(50_000) + '</x>'.repeat(50_000), { html: true })
    assert.throws(() => parseColor(`var(--a,${spaces}`), /Invalid color/)
    htmlToNodes(`<p style="border:1px ${'a '.repeat(50_000)}#">x</p>`)
    htmlToNodes(`<p style="border:1px ${'rgb('.repeat(50_000)}">x</p>`)
  })
  // The same results as ever.
  assert.deepEqual(parseCss('/* { */ a, .b { fill: red !important } x{y{z:1} }').map((r) => [r.parts[0].tag, r.decls]), [['a', { fill: 'red' }], ['y', { z: '1' }], [undefined, { fill: 'red' }]])
  assert.deepEqual(parseColor('var(--a, #ff0000)').values, [1, 0, 0])
})

test('SVG styles: every rule on every element is too much work', async () => {
  const many = `<style>${'.a .b{fill:red}'.repeat(5000)}</style>${'<g class="b">'.repeat(100)}${'<rect width="1" height="1" class="b"/>'.repeat(5000)}`
  await assert.rejects(seconds(20, 'rules', () => svg(many)), /too much work/)
  await assert.rejects(seconds(20, 'dashes', () => svg(`<g stroke="red" stroke-dasharray="${'1 '.repeat(100_000)}">${'<path d="M0 0h1"/>'.repeat(20_000)}</g>`)), /too much work/)
  await seconds(5, 'transform', () => svg(`<g transform="${'scale('.repeat(100_000)}"/>`))
})

test('elements nested deeper than 512 are put next to each other', async () => {
  const depth = (node) => (typeof node === 'string' ? 0 : 1 + Math.max(0, ...node.children.map(depth)))
  assert.equal(depth(parseMarkup('<i>'.repeat(5000) + 'x', { html: true })), 513)
  await html('<div>'.repeat(20_000) + 'x')
  await svg('<g>'.repeat(20_000))
})

test('characters that do not exist, and names every object has', async () => {
  assert.equal(decodeEntities('&#x41;&#x110000;&#0;&#xd800;&#99999999999;&constructor;&amp;'), 'A\ufffd\ufffd\ufffd\ufffd&constructor;&')
  await html('<constructor><b>x</b></constructor><p class="constructor" style="font-family:constructor;font-size:constructor;color:constructor">y</p>')
})

test('html: what a document would refuse is left out, as in a browser', () => {
  const [node] = htmlToNodes('<p style="color:inherit;background:nope;border:1px solid bad;font-size:' + '9'.repeat(400) + 'px;line-height:1.2.3" bgcolor="x">y</p>')
  assert.deepEqual([node.color, node.background, node.borderColor, node.size], [undefined, undefined, undefined, undefined])
  assert.equal(htmlToNodes('<p style="border: 2px solid #ff0000">y</p>')[0].borderColor, '#ff0000')
})

test('html tables: spans and widths', async () => {
  const spans = (attrs) => htmlToNodes(`<table><tr><td ${attrs}>x</td></tr></table>`)[0].table.rows[0][0].colSpan
  assert.deepEqual(['', 'colspan=3', 'colspan=100000000', 'colspan=1e999', 'colspan=-5', 'colspan=x'].map(spans), [1, 3, 1000, 1000, 1, 1])
  const row = htmlToNodes(`<table><tr>${'<td colspan=1000>x'.repeat(50)}</table>`)[0].table.rows[0]
  assert.equal(row.reduce((sum, cell) => sum + cell.colSpan, 0), 10_000 + 40)
  await seconds(20, 'columns', () => html(`<table><tr>${'<th>x'.repeat(8000)}</tr><tr>${'<td>1'.repeat(8000)}</table>`))
  // A header that is most of the document isn't written on every page.
  const table = (words) => htmlToNodes(`<table><thead><tr><th>${'word '.repeat(words)}</thead><tr><td>x</table>`)[0].table
  assert.deepEqual([table(10).repeatHeader, table(10_000).repeatHeader], [undefined, false])
})

test('list numbers that would have no end', () => {
  assert.equal(listMarker('lower-roman', 1e9), '1000000000.')
  assert.equal(listMarker('lower-alpha', 703), 'aaa.')
  assert.equal(listMarker('upper-roman', 3999), 'MMMCMXCIX.')
  assert.equal(listMarker('lower-roman', Infinity), 'Infinity.')
  assert.equal(htmlToNodes('<ol type="a" start="Infinity"><li>x</ol>')[0].start, undefined)
})

test('right-to-left text with thousands of open brackets', async () => {
  await seconds(8, 'brackets', () => html(`<p>\u05d0${'('.repeat(30_000)}a${')'.repeat(30_000)}`))
})

test('a JPEG with thousands of Exif parts', async () => {
  const part = Buffer.concat([Buffer.from([0xff, 0xe1, 0, 16]), Buffer.from('Exif\0\0II*\0'), Buffer.from([8, 0, 0, 0])])
  const frame = Buffer.from([0xff, 0xc0, 0, 11, 8, 0, 9, 0, 9, 1, 0, 0, 0])
  // Every one says that its list has 65,535 entries.
  const image = new Uint8Array(Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.concat([part, Buffer.from([0xff, 0xff])]), ...Array(20_000).fill(part), frame]))
  await seconds(5, 'Exif', () => renderPdf({ content: [{ image, width: 10 }] }))
})

// PDFs

const S = (...parts) => Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'latin1') : p)))
const packed = (id, dict, data) => {
  const bytes = deflateSync(data)
  return S(`${id} 0 obj\n<<${dict}/Filter/FlateDecode/Length ${bytes.length}>>\nstream\n`, bytes, '\nendstream\nendobj\n')
}
const merge = (...parts) => mergePdfs([new Uint8Array(S('%PDF-1.5\n', ...parts))])
const tree = (page, count = 1) => S('1 0 obj\n<</Type/Catalog/Pages 2 0 R/Names<</Dests 4 0 R>>>>\nendobj\n2 0 obj\n<</Type/Pages/Kids[', Array.from({ length: count }, (_, i) => `${1000 + i} 0 R`).join(' '), ']/MediaBox[0 0 9 9]>>\nendobj\n', Array.from({ length: count }, (_, i) => `${1000 + i} 0 obj\n<<${page}>>\nendobj\n`).join(''))
const list = (n, entry) => Array.from({ length: n }, (_, i) => entry(i)).join(' ')

test('a PDF whose table claims fields without an end', async () => {
  for (const dict of ['/W[1000000000000000 1 1]', '/W[0 0 0]/Index[0 1000000000000000]', '/W[1 -1 0]/Index[0 1000000000000000]', '/W 5']) {
    const file = S('%PDF-1.5\n', tree(''))
    const table = packed(9, `/Type/XRef/Root 1 0 R/Size 10${dict}`, Buffer.alloc(1000, 1))
    await seconds(5, dict, () => mergePdfs([new Uint8Array(S(file, table, `startxref\n${file.length}\n%%EOF`))]))
  }
})

test('PDFs that make the same bytes be read again and again', async () => {
  await seconds(10, 'a long word', () => merge(tree(''), `5 0 obj\n${'1'.repeat(200_000)}x\nendobj\n`))
  await assert.rejects(seconds(20, 'trailers', () => merge(tree(''), 'trailer('.repeat(100_000))), /can't be read/)
  const missing = list(20_000, (i) => `${100_000 + i} 0 R`)
  await seconds(20, 'missing objects', () => merge(tree(`/Resources[${missing}]`), ...Array.from({ length: 2000 }, (_, i) => packed(10 + i, '/Type/ObjStm/N 1/First 4', Buffer.from('9 0 null')))))
  await assert.rejects(seconds(20, 'shared kids', () => merge(tree('/Kids 5 0 R', 5000), `5 0 obj\n[${'9 0 R '.repeat(20_000)}]\nendobj\n9 0 obj\n<<>>\nendobj\n`)), /can't be read: it is damaged/)
  const names = S('4 0 obj\n<</Kids[', list(5000, (i) => `${10_000 + i} 0 R`), ']>>\nendobj\n', list(5000, (i) => `${10_000 + i} 0 obj\n<</Names 5 0 R>>\nendobj\n`), `5 0 obj\n[${'(b) 1 '.repeat(20_000)}]\nendobj\n`)
  await assert.rejects(seconds(20, 'shared names', () => merge(tree('/Annots[<</Subtype/Link/Dest(a)>>]'), names)), /can't be read: it is damaged/)
})

test('PDFs that unpack into far more than they are', async () => {
  const stream = (body) => packed(50, '/Type/ObjStm/N 1/First 6', S('100 0 ', body))
  await assert.rejects(seconds(20, 'arrays', () => merge(tree('/Resources 100 0 R'), stream(Buffer.concat([Buffer.from('['), Buffer.alloc(30e6, '[]'), Buffer.from(']')])))), /can't be read: it is damaged/)
  const objects = 4000
  const head = list(objects, (i) => `${100 + i} 0`) + ' '
  await assert.rejects(seconds(20, 'overlapping', () => merge(tree('/Resources 100 0 R'), packed(50, `/Type/ObjStm/N ${objects}/First ${head.length}`, S(head, `[${'1 '.repeat(200_000)}]`)))), /can't be read: it is damaged/)
})

test('PDFs whose pages share what they are made of', async () => {
  // A large dictionary that every page inherits is written once.
  const count = 2000
  const shared = S('1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n2 0 obj\n<</MediaBox[0 0 9 9]/Kids[', list(count, (i) => `${10 + i} 0 R`), `]/Resources<</X[${'/abc '.repeat(50_000)}]>>>>\nendobj\n`, list(count, (i) => `${10 + i} 0 obj\n<<>>\nendobj\n`))
  const bytes = await seconds(20, 'inherited', () => merge(shared))
  assert.ok(bytes.length < 1e6, `${bytes.length} bytes`)
  assert.equal(latin(bytes).match(/\/MediaBox \[0 0 9 9\]/g).length, count)

  // A list of notes that all pages point at, and streams inside streams.
  await assert.rejects(seconds(20, 'annotations', () => merge(tree('/Annots 5 0 R', 5000), `5 0 obj\n[${'6 0 R '.repeat(5000)}]\nendobj\n6 0 obj\n<</Subtype/Text>>\nendobj\n`)), /can't be read: it is damaged/)
  const inside = S(tree(`/Contents[${list(5000, (i) => `${10_000 + i} 0 R`)}]`), list(5000, (i) => `${10_000 + i} 0 obj\n<<>>\nstream\n`), '\nendstream\nendobj\n')
  await assert.rejects(seconds(20, 'streams', () => merge(inside)), /can't be read: it is damaged/)

  // Many names for one object: it is written once.
  const aliases = S(tree(`/Contents[${list(1000, (i) => `${10_000 + i} 0 R`)}]`), list(1000, (i) => `${10_000 + i} 0 obj\n5 0 R\nendobj\n`), `5 0 obj\n<</Length 100000>>\nstream\n${'a'.repeat(100_000)}\nendstream\nendobj\n`)
  assert.ok((await merge(aliases)).length < 500_000)
})
