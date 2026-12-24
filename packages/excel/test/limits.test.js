import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import { readWorkbook, readRows, fromXlsx, toXlsx, parseCsv, Workbook } from '../src/index.js'
import { readZip, writeZip } from '../src/zip.js'

const zeros = (n) => new Uint8Array(n)

test('a part that unzips past maxPartBytes is refused while unzipping', async () => {
  const zip = await writeZip([{ name: 'big.xml', data: zeros(2 * 1024 * 1024) }])
  assert.ok(zip.length < 20_000, `compressed to ${zip.length} bytes`)
  const entry = readZip(zip, { maxPartBytes: 1024 * 1024 }).get('big.xml')
  await assert.rejects(entry.read(), /big\.xml unzips to more than 1 MB/)
  // Within the limit it reads.
  assert.equal((await readZip(zip, { maxPartBytes: 3 * 1024 * 1024 }).get('big.xml').read()).length, 2 * 1024 * 1024)
})

test('the parts together are limited by maxBytes', async () => {
  const zip = await writeZip([
    { name: 'a.xml', data: zeros(600 * 1024) },
    { name: 'b.xml', data: zeros(600 * 1024) },
  ])
  const entries = readZip(zip, { maxBytes: 1024 * 1024 })
  await entries.get('a.xml').read()
  await assert.rejects(entries.get('b.xml').read(), /b\.xml unzips to more than 1 MB \(with the other parts\)/)
})

test('a workbook with more cells than maxCells is refused, and { sheets } or a higher limit reads it', async () => {
  const rows = Array.from({ length: 50 }, (_, i) => ({ a: i, b: `x${i}` }))
  const bytes = await toXlsx(rows)
  await assert.rejects(readWorkbook(bytes, { maxCells: 20 }), /more than 20 cells/)
  const back = await fromXlsx(bytes, { maxCells: 200 })
  assert.equal(back.length, 50)
})

// A local server: it is on a private address, so it also shows that
// private addresses are refused unless allowed.
async function serve(t, handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  return `http://127.0.0.1:${server.address().port}`
}

test('URLs: private addresses are refused unless allowed, every redirect is checked, and size is capped', async (t) => {
  const bytes = await toXlsx([{ a: 1 }])
  const base = await serve(t, (req, res) => {
    if (req.url === '/book.xlsx') return res.end(Buffer.from(bytes))
    if (req.url === '/hop') {
      res.writeHead(302, { location: req.headers['x-target'] ?? `http://localhost:${req.socket.localPort}/book.xlsx` })
      return res.end()
    }
    res.end(Buffer.alloc(64 * 1024))
  })
  await assert.rejects(readWorkbook(`${base}/book.xlsx`), /127\.0\.0\.1 is a private address/)
  await assert.rejects(readWorkbook('http://169.254.169.254/latest/meta-data'), /private address/)
  await assert.rejects(readWorkbook('http://[::ffff:127.0.0.1]/x'), /private address/)
  await assert.rejects(readWorkbook(`${base}/book.xlsx`, { remote: false }), /turned off/)

  const trusted = { allowPrivate: true, hosts: ['127.0.0.1'] }
  assert.deepEqual((await fromXlsx(`${base}/book.xlsx`, { remote: trusted })).map(Object.values), [[1]])
  // The redirect goes to localhost, which isn't in hosts: checked again.
  await assert.rejects(readWorkbook(`${base}/hop`, { remote: trusted }), /localhost is not in the allowed hosts/)
  await assert.rejects(readWorkbook(`${base}/big`, { remote: { allowPrivate: true, maxBytes: 1024 } }), /larger than/)
})

test('the remote helper is the same file in @tylix/excel and @tylix/pdf', () => {
  const excel = fs.readFileSync(new URL('../src/remote.js', import.meta.url), 'utf8')
  const pdf = fs.readFileSync(new URL('../../pdf/src/util/remote.js', import.meta.url), 'utf8')
  assert.equal(excel, pdf)
})

// A small workbook made by hand. `wb`, `before` and `after` go into the
// workbook part and around the sheet's data; `parts` are added.
const handmade = ({ wb = '', before = '', body = '', after = '', sheet, parts = {} } = {}) =>
  writeZip([
    { name: 'xl/workbook.xml', data: `<workbook>${wb}<sheets><sheet name="S" r:id="rId1"/></sheets></workbook>` },
    { name: 'xl/worksheets/sheet1.xml', data: sheet ?? `<worksheet>${before}<sheetData>${body}</sheetData>${after}</worksheet>` },
    ...Object.entries(parts).map(([name, data]) => ({ name, data })),
  ])

test('files made to be slow are read in linear time', async () => {
  const many = (text) => text.repeat(Math.ceil(150_000 / text.length))
  const styles = (xml) => handmade({ parts: { 'xl/styles.xml': `<styleSheet>${xml}</styleSheet>` } })
  const files = {
    workbookPr: handmade({ wb: many('<workbookPr ') }),
    attribute: handmade({ body: `<row ${many('a')}></row>` }),
    relationship: handmade({ parts: { 'xl/_rels/workbook.xml.rels': many('<Relationship ') } }),
    phonetic: handmade({ parts: { 'xl/sharedStrings.xml': `<sst><si>${many('<rPh>a</rPh>')}</si></sst>` } }),
    theme: handmade({ parts: { 'xl/theme/theme1.xml': many('<a:dk1>') } }),
    format: styles(`<numFmts><numFmt numFmtId="170" formatCode="${many('[')}"/></numFmts><cellXfs><xf numFmtId="170"/></cellXfs>`),
    bold: styles(`<fonts><font>${many('<b ')}</font></fonts>`),
  }
  // Tags that are never closed: with one ">" at the very end, and without.
  for (const tag of ['mergeCell', 'col', 'pane', 'autoFilter', 'sheetProtection', 'hyperlink']) {
    files[tag] = handmade({ after: many(`<${tag} `) })
    files[`${tag}, no end`] = handmade({ sheet: `<worksheet><sheetData/>${many(`<${tag} `)}` })
  }
  for (const tag of ['cellXfs', 'fonts', 'fills', 'borders', 'numFmts']) files[tag] = styles(many(`<${tag}>`))
  for (const [list, item] of [['cellXfs', 'xf'], ['fonts', 'font'], ['fills', 'fill'], ['borders', 'border'], ['numFmts', 'numFmt ']]) {
    files[item] = styles(`<${list}>${many(`<${item}>`)}</${list}>`)
  }
  for (const [name, file] of Object.entries(files)) {
    const bytes = await file
    const started = performance.now()
    await readWorkbook(bytes).catch(() => {})
    const ms = performance.now() - started
    assert.ok(ms < 1000, `${name}: ${Math.round(ms)} ms for a file of ${bytes.length} bytes`)
  }
  const digits = many('1')
  const started = performance.now()
  assert.equal(parseCsv(`a\n${digits}x`, { types: true })[0].a.length, digits.length + 1)
  assert.ok(performance.now() - started < 1000)
})

test('one cell far to the right does not make every row wide', async () => {
  const short = '<row><c><v>1</v></c></row>'.repeat(2000)
  const bytes = await handmade({ body: `${short}<row><c r="XFD2001"><v>1</v></c></row>` })
  assert.ok(bytes.length < 2000)
  await assert.rejects(fromXlsx(bytes), /would have 32784384 values, but the sheet holds only 2001/)
  const sheet = (await readWorkbook(bytes)).sheet(0)
  assert.equal(sheet.rowCount, 2001)
  assert.throws(() => sheet.toArrays(), /Pass \{ maxCells \}/)
  const wide = await handmade({ body: '<row><c r="XFD1"><v>1</v></c></row>'.repeat(2000) })
  await assert.rejects(async () => {
    for await (const row of readRows(wide, { headerRow: false })) void row
  }, /much wider than the others/)
  // A sheet that is sparse but not made for this is read as before.
  const sparse = new Workbook().addSheet('S', { freeze: false })
  for (let r = 0; r < 200; r++) sparse.set([r, r], r)
  assert.equal(sparse.toArrays().length, 200)
  assert.equal(sparse.toArrays()[7].length, 200)
  assert.throws(() => sparse.toArrays({ maxCells: 100 }), /would have 40000 values/)
})

test('CSV: a wide header does not make every short line wide', () => {
  const text = `${','.repeat(4000)}\n${'a\n'.repeat(4000)}`
  assert.throws(() => parseCsv(text), /would have 16004000 values/)
  assert.equal(parseCsv(text, { header: false }).length, 4001)
  assert.equal(parseCsv('a,b,c\n1\n')[0].c, '')
  // Lines that are mostly short are fine in a file of normal size.
  assert.equal(parseCsv(`${','.repeat(49)}\n${'a\n'.repeat(2000)}`).length, 2000)
})

test('a CSV file is held to maxCells too', async () => {
  const bytes = new TextEncoder().encode('a,b\n'.repeat(60))
  await assert.rejects(readWorkbook(bytes, { maxCells: 100 }), /more than 100 cells/)
  assert.equal((await readWorkbook(bytes, { maxCells: 120 })).sheet(0).rowCount, 60)
})

test('damaged files are refused with a reason', async () => {
  const link = (ref, times = 1) => handmade({ after: `<hyperlinks>${`<hyperlink ref="${ref}" location="S!A1"/>`.repeat(times)}</hyperlinks>` })
  await assert.rejects(readWorkbook(await link('A99999999999')), /cell A99999999999 in S is outside Excel's range/)
  await assert.rejects(readWorkbook(await link('A9', 20), { maxCells: 10 }), /more than 10 cells/)
  assert.equal((await readWorkbook(await link('A9'))).sheet(0).rowCount, 9)
  const cols = await handmade({ before: `<cols>${'<col min="1" max="256" hidden="1"/>'.repeat(100)}</cols>` })
  await assert.rejects(readWorkbook(cols), /more than 16384 columns/)
  const twice = await writeZip([
    { name: 'xl/workbook.xml', data: '<workbook><sheets><sheet name="A" r:id="r1"/><sheet name="B" r:id="r1"/></sheets></workbook>' },
    { name: 'xl/_rels/workbook.xml.rels', data: '<Relationships><Relationship Id="r1" Type="x/worksheet" Target="worksheets/sheet1.xml"/></Relationships>' },
    { name: 'xl/worksheets/sheet1.xml', data: '<worksheet><sheetData/></worksheet>' },
  ])
  await assert.rejects(readWorkbook(twice), /two sheets are stored in xl\/worksheets\/sheet1\.xml/)
  // A directory that points outside the file.
  const broken = new Uint8Array(await toXlsx([{ a: 1 }]))
  new DataView(broken.buffer).setUint32(broken.length - 6, 0xfffffff0, true)
  await assert.rejects(readWorkbook(broken), /Corrupt ZIP directory/)
})

test('names and characters that need care', async () => {
  const rows = await fromXlsx(await toXlsx([['__proto__', 'b'], ['x', 'y']]))
  assert.deepEqual(Object.entries(rows[0]), [['__proto__', 'x'], ['b', 'y']])
  const odd = await handmade({ body: '<row><c t="inlineStr"><is><t>a&#x110000;b&#65;</t></is></c></row>' })
  assert.deepEqual((await readWorkbook(odd)).sheet(0).toArrays(), [['a\ufffdbA']])
  // How a word is pronounced isn't part of it.
  const strings = '<sst><si><r><t>東京</t></r><rPh sb="0" eb="2"><t>トウキョウ</t></rPh><r><t>都</t></r><rPh sb="2" eb="3"><t>ト</t></rPh></si></sst>'
  const spoken = await handmade({ body: '<row><c t="s"><v>0</v></c></row>', parts: { 'xl/sharedStrings.xml': strings } })
  assert.deepEqual((await readWorkbook(spoken)).sheet(0).toArrays(), [['東京都']])
})
