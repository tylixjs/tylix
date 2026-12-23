// Encryption, image limits, long documents, and pages of other PDFs.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDecipheriv, createHash } from 'node:crypto'
import { createPdf, mergePdfs, renderPdf } from '../src/index.js'
import { PdfReader } from '../src/reader/PdfReader.js'
import { pageIndexes } from '../src/reader/copyPages.js'

const latin = (bytes) => Buffer.from(bytes).toString('latin1')
const raw = (text) => new Uint8Array(Buffer.from(text, 'latin1'))
const pagesOf = async (bytes) => (await PdfReader.open(new Uint8Array(bytes))).pages.length

// Algorithm 2.B of ISO 32000-2, written again with Node's own crypto.
async function hash2B(password, salt, extra = Buffer.alloc(0)) {
  const { createCipheriv } = await import('node:crypto')
  let k = createHash('sha256').update(password).update(salt).update(extra).digest()
  for (let i = 0; ; i++) {
    const k1 = Buffer.concat(Array(64).fill(Buffer.concat([password, k, extra])))
    const c = createCipheriv('aes-128-cbc', k.subarray(0, 16), k.subarray(16, 32)).setAutoPadding(false)
    const e = Buffer.concat([c.update(k1), c.final()])
    const mod = [...e.subarray(0, 16)].reduce((s, b) => s + b, 0) % 3
    k = createHash(['sha256', 'sha384', 'sha512'][mod]).update(e).digest()
    if (i >= 63 && e.at(-1) <= i - 31) return k.subarray(0, 32)
  }
}

test('encrypt: the password opens the file, and nothing in it is readable', async () => {
  const bytes = await renderPdf({ title: 'Secret title', content: ['Hello', { text: 'x', link: 'https://example.com/private' }], compress: false, encrypt: { password: 'pässword', ownerPassword: 'boss', allow: ['print'] } })
  const text = latin(bytes)
  assert.match(text, /^%PDF-2\.0/)
  assert.doesNotMatch(text, /Secret title|example\.com|\(H/)

  const field = (name) => Buffer.from(new RegExp(`/${name} <([0-9a-f]+)>`).exec(text)[1], 'hex')
  const [U, UE, O, OE, Perms] = ['U', 'UE', 'O', 'OE', 'Perms'].map(field)
  const password = Buffer.from('pässword')
  assert.deepEqual(await hash2B(password, U.subarray(32, 40)), U.subarray(0, 32))
  const unwrap = (key, data) => createDecipheriv('aes-256-cbc', key, Buffer.alloc(16)).setAutoPadding(false).update(data)
  const key = unwrap(await hash2B(password, U.subarray(40, 48)), UE)
  assert.deepEqual(await hash2B(Buffer.from('boss'), O.subarray(32, 40), U), O.subarray(0, 32))
  assert.deepEqual(unwrap(await hash2B(Buffer.from('boss'), O.subarray(40, 48), U), OE), key)

  // The permissions, protected with the key: print only (bits 3 and 12).
  const perms = createDecipheriv('aes-256-ecb', key, null).setAutoPadding(false).update(Perms)
  assert.equal(perms.toString('latin1', 9, 12), 'adb')
  const p = perms.readInt32LE(0)
  assert.equal(p, Number(/\/P (-?\d+)/.exec(text)[1]))
  assert.deepEqual([3, 4, 5, 6, 9, 11, 12].map((bit) => (p >> (bit - 1)) & 1), [1, 0, 0, 0, 0, 0, 1])

  // A string: 16 bytes of IV, then the text.
  const title = Buffer.from(/\/Title <([0-9a-f]+)>/.exec(text)[1], 'hex')
  const d = createDecipheriv('aes-256-cbc', key, title.subarray(0, 16))
  assert.equal(Buffer.concat([d.update(title.subarray(16)), d.final()]).toString(), 'Secret title')
})

test('encrypt: says what is wrong with its options', async () => {
  await assert.rejects(renderPdf({ content: 'x', encrypt: { password: 'a', allow: ['fly'] } }), /unknown permission "fly" \(print/)
  await assert.rejects(renderPdf({ content: 'x', encrypt: {} }), /needs a password, or allow/)
  // Permissions alone: opens without a password.
  assert.match(latin(await renderPdf({ content: 'x', encrypt: { allow: [] } })), /\/Encrypt /)
})

test('images over the pixel limit are refused before they are decoded', async () => {
  const header = Buffer.alloc(33)
  header.write('\x89PNG\r\n\x1a\n', 'latin1')
  header.writeUInt32BE(13, 8)
  header.write('IHDR', 12)
  header.writeUInt32BE(40000, 16)
  header.writeUInt32BE(40000, 20)
  header[24] = 8
  header[25] = 6
  await assert.rejects(renderPdf({ content: [{ image: new Uint8Array(header) }] }), /40000 × 40000 pixels, over the limit of 50,000,000/)
  header.writeUInt32BE(20, 16)
  header.writeUInt32BE(20, 20)
  await assert.rejects(renderPdf({ maxImagePixels: 100, content: [{ image: new Uint8Array(header) }] }), /20 × 20 pixels.*maxImagePixels/)
})

test('a long table is laid out as its pages need it, with every row once', async () => {
  const rows = Array.from({ length: 1000 }, (_, i) => ({ n: `row${i};` }))
  const doc = createPdf({ compress: false, content: [{ table: { rows, columns: [{ header: 'N', key: 'n', footer: 'the end' }] } }, 'after'] })
  const text = latin(await doc.toBuffer()).replace(/\)\s*-?[\d.]+\s*\(/g, '')
  const seen = [...text.matchAll(/row(\d+);/g)].map((m) => Number(m[1]))
  assert.deepEqual(seen, rows.map((_, i) => i))
  assert.ok(text.indexOf('the end') > text.lastIndexOf('row999'))
  assert.ok(doc.pageCount > 20)
})

const three = () => renderPdf({ content: [{ h1: 'One' }, { text: 'to three', link: '#three' }, { text: 'site', link: 'https://example.com/' }, { pageBreak: true }, { h1: 'Two' }, { pageBreak: true }, { h1: 'Three', id: 'three' }], compress: false })

test('pages of other PDFs go before and after the content', async () => {
  const terms = await three()
  const doc = createPdf({ content: 'Invoice', compress: false, prepend: { pdf: terms, pages: 2 }, append: [terms, { pdf: terms, pages: '1,3' }] })
  const bytes = await doc.toBuffer()
  assert.equal(doc.pageCount, 7)
  assert.equal(await pagesOf(bytes), 7)
  // The link to the third page works in both copies that have it.
  const reader = await PdfReader.open(new Uint8Array(bytes))
  const links = []
  for (const page of reader.pages) {
    for (const ref of (await reader.get(page.dict.Annots)) ?? []) {
      const a = await reader.get(ref)
      links.push(a.Dest ? reader.pages.findIndex((p) => p.id === a.Dest[0].id) : 'web')
    }
  }
  assert.deepEqual(links, [4, 'web', 6, 'web'])
})

test('a link to a page that was not copied is left out', async () => {
  const bytes = await mergePdfs([{ pdf: await three(), pages: [1] }], { compress: false })
  assert.equal(await pagesOf(bytes), 1)
  assert.equal(latin(bytes).match(/\/Subtype\/Link|\/Subtype \/Link/g).length, 1)
})

test('mergePdfs joins files; a merged one can be merged again', async () => {
  const one = await renderPdf({ content: 'A' })
  const merged = await mergePdfs([one, await three()], { title: 'All of them' })
  assert.equal(await pagesOf(merged), 4)
  assert.equal(await pagesOf(await mergePdfs([merged, merged])), 8)
})

test('a file with packed objects and a cross-reference stream can be read', async () => {
  const { deflateSync } = await import('node:zlib')
  const packed = '2 0 3 33 <</Type/Pages/Kids[3 0 R]/Count 1>> <</Type/Page/Parent 2 0 R/MediaBox[0 0 100.5 50]/Contents 5 0 R>>'
  const first = 9
  const body = packed.replace(/^2 0 3 33 /, '')
  const head = `2 0 3 ${body.indexOf('<</Type/Page/')}`.padEnd(first)
  const stream = deflateSync(Buffer.from(head + body))
  let file = '%PDF-1.7\n'
  const at = {}
  const add = (id, text) => {
    at[id] = file.length
    file += `${id} 0 obj\n${text}\nendobj\n`
  }
  add(1, '<</Type/Catalog/Pages 2 0 R/OpenAction<</S/JavaScript/JS(app.alert\\(1\\))>>>>')
  add(4, `<</Type/ObjStm/N 2/First ${first}/Filter/FlateDecode/Length ${stream.length}>>stream\n${stream.toString('latin1')}\nendstream`)
  add(5, '<</Length 6 0 R>>stream\n0 0 10 10 re f\nendstream')
  add(6, '14')
  const xref = file.length
  // Rows of type (1), offset (2), index (1), with the "up" predictor.
  const rows = [[0, 0, 0, 0], [1, at[1] >> 8, at[1] & 255, 0], [2, 0, 4, 0], [2, 0, 4, 1], [1, at[4] >> 8, at[4] & 255, 0], [1, at[5] >> 8, at[5] & 255, 0], [1, at[6] >> 8, at[6] & 255, 0], [1, xref >> 8, xref & 255, 0]]
  const predicted = Buffer.from(rows.flatMap((row, y) => [2, ...row.map((v, x) => (v - (y ? rows[y - 1][x] : 0)) & 255)]))
  const table = deflateSync(predicted)
  file += `7 0 obj\n<</Type/XRef/Size 8/W[1 2 1]/Root 1 0 R/Filter/FlateDecode/DecodeParms<</Predictor 12/Columns 4>>/Length ${table.length}>>stream\n${table.toString('latin1')}\nendstream\nendobj\nstartxref\n${xref}\n%%EOF`

  const out = latin(await mergePdfs([raw(file)], { compress: false }))
  assert.match(out, /0 0 10 10 re f/)
  assert.match(out, /MediaBox\s*\[0 0 100\.5 50\]/)
  assert.doesNotMatch(out, /JavaScript/)

  // The same with a wrong startxref: found by looking for the objects.
  assert.match(latin(await mergePdfs([raw(file.replace(/startxref\n\d+/, 'startxref\n5'))], { compress: false })), /0 0 10 10 re f/)
})

test('files that can not be merged say why', async () => {
  const file = await three()
  await assert.rejects(mergePdfs([raw('hello')]), /The PDF to append can't be read: it is not a PDF file/)
  await assert.rejects(mergePdfs([await renderPdf({ content: 'x', encrypt: { password: 'x' } })]), /it is encrypted/)
  await assert.rejects(mergePdfs([{ pdf: file, pages: '2-9' }]), /has 3 pages; 2-9 was asked for/)
  await assert.rejects(mergePdfs([{ pdf: file, pages: 'last' }]), /"last" is not a page or a range/)
  await assert.rejects(mergePdfs([raw('%PDF-1.4\n' + '1 0 obj' + '['.repeat(5000))]), /can't be read/)
  assert.deepEqual(pageIndexes('1-2, 5-', 6, 'x'), [0, 1, 4, 5])
})

test('a crafted file is refused in little time', async () => {
  // The processor's time, not the clock's: other programs don't count.
  const start = process.cpuUsage()
  for (const unit of ['1 0 obj(', '1 0 obj<<>>stream\n', '1 0 obj[', '1 0 obj<', '7 0 obj<</A(']) {
    await assert.rejects(mergePdfs([raw('%PDF-1.4\n' + Array.from({ length: 40000 }, (_, i) => unit.replace(/^\d+/, i + 1)).join(''))]), /can't be read/)
  }
  // Loops in the page tree and between objects.
  const loop = '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[2 0 R 3 0 R 3 0 R]>>endobj\n3 0 obj<</Type/Page/Resources 4 0 R>>endobj\n4 0 obj<</A 4 0 R/B[4 0 R 3 0 R]>>endobj\ntrailer<</Root 1 0 R>>'
  assert.equal(await pagesOf(await mergePdfs([raw(loop)])), 1)
  const { user, system } = process.cpuUsage(start)
  const ms = (user + system) / 1000
  // About 5 s, in step with the size. Work that grows with its square takes
  // minutes.
  assert.ok(ms < 20000, `took too long: ${Math.round(ms)} ms`)
})
