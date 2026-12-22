import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createWorkbook, fromXlsx, readRows, readWorkbook, renderXlsx, saveXlsx, toXlsx, xlsxResponse, xlsxStream } from '../src/index.js'
import { crc32, readZip, writeZip } from '../src/zip.js'

const bytesOf = async (stream) => new Uint8Array(await new Response(stream).arrayBuffer())
const part = async (bytes, name) => readZip(bytes).get(name).text()
const all = async (rows) => {
  const list = []
  for await (const row of rows) list.push(row)
  return list
}
const day = (n) => new Date(Date.UTC(2026, 0, 1 + n))
async function* people(count) {
  for (let i = 0; i < count; i++) yield { id: i + 1, name: `Person ${i + 1} <&"'>`, joined: day(i % 300), active: i % 2 === 0, score: i / 4 }
}

test('a streamed workbook reads back the same, whole and in rows', async () => {
  const bytes = await bytesOf(xlsxStream(people(2500), { sheet: 'People', title: 'All', modified: '2026-01-01T00:00:00Z' }))
  const rows = await fromXlsx(bytes)
  assert.equal(rows.length, 2500)
  assert.deepEqual(rows[2499], { Id: 2500, Name: `Person 2500 <&"'>`, Joined: day(2499 % 300), Active: false, Score: 2499 / 4 })
  assert.deepEqual(await all(readRows(bytes, { sheet: 'people' })), rows)
  const wb = await readWorkbook(bytes)
  assert.equal(wb.sheets[0].name, 'People')
  assert.equal(wb.sheets[0].filter, 'A1:E2501')
  assert.deepEqual(wb.sheets[0].pane, { row: 1, col: 0 })
  assert.equal(wb.sheets[0].cell('A1').style.bold, true)
  assert.equal(wb.sheets[0].cell('C2').style.format, 'yyyy-mm-dd')
})

test('a streamed zip has the sizes and checksums its directory says', async () => {
  const bytes = await bytesOf(xlsxStream([{ a: 1 }]))
  const view = new DataView(bytes.buffer)
  let p = view.getUint32(bytes.length - 22 + 16, true)
  let count = 0
  while (view.getUint32(p, true) === 0x02014b50) {
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + view.getUint16(p + 28, true)))
    const data = await readZip(bytes).get(name).read()
    assert.equal(data.length, view.getUint32(p + 24, true), name)
    assert.equal(crc32(data), view.getUint32(p + 16, true), name)
    p += 46 + view.getUint16(p + 28, true)
    count++
  }
  assert.equal(count, view.getUint16(bytes.length - 12, true))
})

test('several sheets, columns with value(), links, and saving to a file', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-excel-'))
  try {
    const file = path.join(dir, 'deep', 'report.xlsx')
    const count = await saveXlsx(file, undefined, {
      sheets: [
        { name: 'Orders', columns: [{ header: 'No', key: 'id' }, { header: 'Total', value: (r) => ({ formula: `A${r.id + 1}*2`, result: r.id * 2 }) }, { header: 'See', value: (r) => ({ text: `#${r.id}`, link: `https://shop.test/${r.id}` }) }], rows: people(3) },
        { name: 'Empty', columns: ['a', 'b'], rows: [] },
      ],
    })
    assert.equal(count, 3)
    assert.deepEqual(await fs.readdir(path.dirname(file)), ['report.xlsx'])
    const wb = await readWorkbook(file)
    assert.deepEqual(wb.sheets.map((s) => s.name), ['Orders', 'Empty'])
    assert.deepEqual(wb.sheet('Orders').get('B3'), { formula: 'A3*2', result: 4 })
    assert.equal(wb.sheet('Orders').cell('C2').link.target, 'https://shop.test/1')
    assert.deepEqual(await all(readRows(file, { sheet: 'Empty' })), [])
    // A failed export leaves neither the file nor a part of it.
    const failing = (async function* () {
      yield { a: 1 }
      throw new Error('the database went away')
    })()
    await assert.rejects(saveXlsx(path.join(dir, 'x.xlsx'), failing), /database went away/)
    assert.deepEqual(await fs.readdir(dir), ['deep'])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('rows are asked for as they are needed, and the source is closed when the reader leaves', async () => {
  let asked = 0
  let closed = false
  const rows = (async function* () {
    try {
      for (;;) yield { n: ++asked, text: `${Math.random()}`.repeat(20) }
    } finally {
      closed = true
    }
  })()
  const reader = xlsxResponse(rows, 'endless.xlsx').body.getReader()
  for (let i = 0; i < 40; i++) await reader.read()
  assert.ok(asked < 20000, `${asked} rows read for 40 pieces`)
  await reader.cancel()
  assert.equal(closed, true)
})

test('data is never a formula or a link by itself', async () => {
  const evil = { formula: 'HYPERLINK("https://evil.test?"&A1)' }
  const bytes = await bytesOf(xlsxStream([{ note: evil, link: { text: 'x', link: 'https://evil.test' }, text: '=1+1', list: [1, 2] }]))
  const xml = await part(bytes, 'xl/worksheets/sheet1.xml')
  assert.doesNotMatch(xml, /<f>|hyperlink /)
  assert.deepEqual((await fromXlsx(bytes))[0], { Note: JSON.stringify(evil), Link: '{"text":"x","link":"https://evil.test"}', Text: '=1+1', List: '[1,2]' })
  assert.match(await part(await bytesOf(xlsxStream([{ note: evil }], { formulas: true })), 'xl/worksheets/sheet1.xml'), /<f>/)
})

test('text that starts like a formula is marked as text, numbers and dates are not', async () => {
  const bytes = await toXlsx([{ a: '=SUM(A1)', b: '+44 1234', c: '-5', d: '@x', e: 'plain' }])
  const styles = await part(bytes, 'xl/styles.xml')
  assert.equal(styles.match(/quotePrefix="1"/g).length, 1)
  const row = /<row r="2">(.*?)<\/row>/.exec(await part(bytes, 'xl/worksheets/sheet1.xml'))[1]
  assert.deepEqual([...row.matchAll(/<c r="(\w+)"( s="\d+")?/g)].map((m) => [m[1], Boolean(m[2])]), [['A2', true], ['B2', true], ['C2', false], ['D2', true], ['E2', false]])
  assert.doesNotMatch(await part(await toXlsx([{ a: '=1' }], { escapeFormulas: false }), 'xl/styles.xml'), /quotePrefix/)
})

test('comments and protection are written and read back', async () => {
  const wb = createWorkbook({ creator: 'Ann' })
  const sheet = wb.addSheet('Budget', { columns: [{ header: 'Item', key: 'item' }, { header: 'Amount', key: 'amount', locked: false }], rows: [{ item: 'Rent', amount: 1 }], protect: { password: 'pä55', allow: ['sort'] } })
  sheet.comment('B2', 'Ask Bo\nbefore <changing>').comment('A1', 'Names', { author: 'Cy' })
  const bytes = await wb.toUint8Array()
  const xml = await part(bytes, 'xl/worksheets/sheet1.xml')
  assert.match(xml, /<\/sheetData><sheetProtection algorithmName="SHA-512" hashValue="[\w+/=]{88}" saltValue="[\w+/=]{24}" spinCount="10000" sheet="1" objects="1" scenarios="1" sort="0"\/><autoFilter/)
  assert.match(await part(bytes, 'xl/styles.xml'), /<protection locked="0"\/>/)
  assert.match(await part(bytes, '[Content_Types].xml'), /Extension="vml"/)
  const back = await readWorkbook(bytes)
  const again = back.sheet('Budget')
  assert.deepEqual([...again.comments].map(([ref, c]) => [ref, c.text, c.author]), [['A1', 'Names', 'Cy'], ['B2', 'Ask Bo\nbefore <changing>', 'Ann']])
  assert.equal(again.cell('B2').style.locked, false)
  // Written back, the password it came with still guards it.
  assert.equal(/<sheetProtection[^>]*>/.exec(await part(await back.toUint8Array(), 'xl/worksheets/sheet1.xml'))[0].includes(/hashValue="[^"]*"/.exec(xml)[0]), true)
  assert.throws(() => sheet.protect({ allow: ['everything'] }), /unknown permission "everything"/)
})

test('styles survive reading, changing and writing back', async () => {
  const wb = createWorkbook({ font: 'Arial', fontSize: 10 })
  const sheet = wb.addSheet('S', { autoWidth: false })
  const style = { bold: true, italic: true, underline: 'double', size: 14, color: '#dc2626', fill: '#fef3c7', align: 'center', valign: 'middle', wrap: true, rotate: -45, indent: 1, format: '0.000', border: { top: { style: 'thin', color: '#111111' } }, locked: false }
  sheet.set('A1', 1.5, style)
  sheet.set('A2', 'plain')
  sheet.set('A3', null, { fill: '#00ff00' })
  sheet.column('C').style = { format: '0%' }
  const back = await readWorkbook(await wb.toUint8Array())
  assert.deepEqual(back.sheets[0].cell('A1').style, style)
  assert.equal(back.sheets[0].cell('A2').style, null)
  assert.deepEqual(back.sheets[0].cell('A3').style, { fill: '#00ff00' })
  assert.deepEqual(back.sheets[0].column('C').style, { format: '0%' })
  back.sheets[0].set('A2', 'changed')
  const twice = await readWorkbook(await back.toUint8Array())
  assert.deepEqual(twice.sheets[0].cell('A1').style, style)
  assert.equal(twice.sheets[0].get('A2'), 'changed')
  assert.equal(twice.options.font, 'Arial')
  assert.equal((await readWorkbook(await wb.toUint8Array(), { styles: false })).sheets[0].cell('A1').style, null)
})

test("theme, indexed and tinted colours become the colours they show", async () => {
  const files = [
    { name: 'xl/workbook.xml', data: '<workbook><sheets><sheet name="S" r:id="rId1"/></sheets></workbook>' },
    { name: 'xl/theme/theme1.xml', data: '<a:clrScheme><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr lastClr="FFFFFF"/></a:lt1><a:accent1><a:srgbClr val="4472C4"/></a:accent1></a:clrScheme>' },
    { name: 'xl/styles.xml', data: '<styleSheet><fonts><font><sz val="11"/><name val="Calibri"/><color theme="1"/></font></fonts><fills><fill/><fill><patternFill patternType="solid"><fgColor theme="4" tint="0.5"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor indexed="10"/></patternFill></fill></fills><borders><border/></borders><cellXfs><xf/><xf fillId="1"/><xf fillId="2"/></cellXfs></styleSheet>' },
    { name: 'xl/worksheets/sheet1.xml', data: '<worksheet><sheetData><row><c s="1"><v>1</v></c><c s="2"><v>2</v></c></row></sheetData></worksheet>' },
  ]
  const { sheets } = await readWorkbook(await writeZip(files))
  assert.deepEqual([sheets[0].cell('A1').style, sheets[0].cell('B1').style], [{ fill: '#a2b9e2' }, { fill: '#ff0000' }])
})

test('files made to be slow to read are read or refused quickly', async () => {
  const sheet = (body) => [
    { name: 'xl/workbook.xml', data: '<workbook><sheets><sheet name="S" r:id="rId1"/></sheets></workbook>' },
    { name: 'xl/worksheets/sheet1.xml', data: `<worksheet><sheetData>${body}</sheetData></worksheet>` },
  ]
  const many = (text) => text.repeat(Math.floor(4e6 / text.length))
  for (const body of [`<row>${many('<c>')}</row>`, `<row><c>${many('<v>')}</c></row>`, `<row><c t="inlineStr">${many('<t>')}</c></row>`, many('<row>')]) {
    const bytes = await writeZip(sheet(body))
    const started = performance.now()
    await readWorkbook(bytes)
    await all(readRows(bytes))
    assert.ok(performance.now() - started < 5000, `${body.slice(0, 30)}: ${Math.round(performance.now() - started)} ms`)
  }
  await assert.rejects(all(readRows(await writeZip(sheet(many('<row><c><v>1</v></c></row>'))), { maxSheetBytes: 1e6 })), /maxSheetBytes/)
})

test('tables and totals say why they are not in a stream; renderXlsx knows the new options', async () => {
  await assert.rejects(bytesOf(xlsxStream([], { totals: true })), /createWorkbook/)
  const bytes = await renderXlsx({ sheets: [{ name: 'A', columns: [{ header: 'x', key: 'x' }], rows: [{ x: 1 }], protect: true, comments: { A2: 'Hi' } }] })
  assert.match(await part(bytes, 'xl/comments1.xml'), /Hi/)
  assert.match(await part(bytes, 'xl/worksheets/sheet1.xml'), /<sheetProtection sheet="1"/)
})

test('a query that fails at the start fails before the first byte', async () => {
  const failing = (async function* () {
    throw new Error('no such table')
  })()
  await assert.rejects(xlsxStream(failing).getReader().read(), /no such table/)
})

test('a cancelled stream closes its source, also before its sheet is reached', async () => {
  let closed = 0
  const rows = async function* () {
    try {
      for (let i = 0; ; i++) yield { i }
    } finally {
      closed++
    }
  }
  const reader = xlsxStream(rows()).getReader()
  await reader.read()
  await reader.cancel()
  assert.equal(closed, 1)
})
