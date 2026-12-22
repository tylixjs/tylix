// Writes contract/documents/vectors.json: documents described as plain data
// (what a Go, Rust or Java builder sends) and the SHA-256 of the bytes
// `@tylix/pdf` and `@tylix/excel` render from them, plus CSV read and write
// cases. Step D0 of docs/roadmap/BACKENDS.md §3:
//
//   - a builder in another language must produce these descriptions
//     (D2), so a document comes out the same whichever backend asks;
//   - whatever renders them (the Node worker of D1, the queued job of D3,
//     an embedded JS engine of D5) must give these bytes;
//   - CSV is ported to each backend (D4) and checked against the cases.
//
//   node scripts/document-vectors.mjs          rewrite the file
//   node scripts/document-vectors.mjs --check  fail if the renderers no longer
//                                              give the committed bytes
//
// Every description fixes what would otherwise change from run to run:
// PDFs set info.id and info.creationDate, workbooks created and modified.
// They also set compress: false, so the bytes don't depend on the host's
// deflate (zlib, zlib-ng, Go's compress/flate and java.util.zip all
// compress differently; inflating is the same everywhere). Times are
// rendered in UTC (TZ=UTC is set here).

process.env.TZ = 'UTC'

import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderPdf } from '../packages/pdf/src/index.js'
import { renderXlsx, parseCsv, toCsv } from '../packages/excel/src/index.js'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const out = path.join(root, 'contract', 'documents', 'vectors.json')

const WHEN = '2026-01-02T03:04:05Z'
const pdf = (id, doc) => ({ id, doc: { compress: false, ...doc, info: { id, creationDate: WHEN, ...(doc.info ?? {}) } } })
const xlsx = (id, doc) => ({ id, doc: { compress: false, created: WHEN, modified: WHEN, ...doc } })

// A 2x2 RGB PNG and a 1x1 RGBA one (the second goes through the alpha
// split: inflate, then a soft mask).
const PNG_RGB = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg=='
const PNG_RGBA = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

const items = [
  { name: 'Design', qty: 2, price: 1250, due: '2026-02-01', paid: true },
  { name: 'Hosting (12 months)', qty: 1, price: 240.5, due: '2026-03-15', paid: false },
  { name: 'Support – “priority”', qty: 10, price: 0.99, due: '2026-04-30', paid: false },
]

const PDF_CASES = [
  pdf('pdf.minimal', { content: 'Hello' }),
  pdf('pdf.text', {
    title: 'Text',
    content: [
      { h1: 'Heading one' },
      { h2: 'Heading two', outline: false },
      { text: ['Plain, ', { text: 'bold', bold: true }, ', ', { text: 'italic', italics: true }, ' and ', { text: 'a link', link: 'https://tylix.dev' }, '.'] },
      { text: 'Right aligned, grey', align: 'right', color: '#666666' },
      { text: 'Ünïcödé in a standard font: café, naïve, €' },
      { hr: true },
      { text: 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(12), align: 'justify' },
    ],
  }),
  pdf('pdf.invoice', {
    title: 'Invoice #1042',
    author: 'Acme',
    pageNumbers: true,
    currency: 'EUR',
    content: [
      { columns: [{ stack: [{ h1: 'Invoice #1042' }, 'Acme Ltd', '1 Main Street'] }, { qr: 'https://acme.dev/pay/1042', size: 72, align: 'right' }] },
      {
        table: {
          columns: [
            { header: 'Item', key: 'name' },
            { header: 'Qty', key: 'qty', format: 'integer', align: 'right' },
            { header: 'Price', key: 'price', format: 'currency', align: 'right' },
            { header: 'Due', key: 'due', format: 'date' },
          ],
          rows: items,
          zebra: true,
        },
      },
      { barcode: 'TYLIX-1042', type: 'code128', height: 40 },
    ],
  }),
  pdf('pdf.lists', {
    content: [
      { ul: ['One', 'Two', { ul: ['Two A', 'Two B'], type: 'dash' }, 'Three'] },
      { ol: ['First', 'Second', 'Third'], type: 'upper-roman', start: 4 },
      { ul: ['Done', 'Also done'], type: 'check' },
    ],
  }),
  pdf('pdf.pages', {
    size: 'A5',
    orientation: 'landscape',
    header: { text: 'Report', align: 'right', size: 8 },
    pageNumbers: { format: '{page} / {pages}', align: 'right' },
    watermark: 'DRAFT',
    content: [
      { toc: true },
      { h1: 'Chapter one' },
      { text: 'Text on page two. '.repeat(40) },
      { pageBreak: true },
      { h1: 'Chapter two' },
      { h2: 'Section' },
      { text: 'More text. '.repeat(200) },
    ],
  }),
  pdf('pdf.graphics', {
    content: [
      { svg: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60" viewBox="0 0 120 60"><rect x="2" y="2" width="116" height="56" rx="8" fill="#0034ca"/><circle cx="30" cy="30" r="14" fill="#ffffff"/><path d="M60 15 L100 30 L60 45 Z" fill="#ffc46b" stroke="#17151c" stroke-width="2"/></svg>' },
      { image: PNG_RGB, fit: [40, 40] },
      { image: PNG_RGBA, fit: [20, 20], align: 'center' },
      { box: ['Boxed text'], background: '#f3f2f6', padding: 8, border: 1, borderColor: '#dedbe6' },
      { barcode: '4006381333931', type: 'ean13' },
    ],
  }),
  pdf('pdf.html', {
    content: [{ html: '<h2>From HTML</h2><p>A <b>bold</b> word, an <i>italic</i> one and a <a href="https://tylix.dev">link</a>.</p><ul><li>one</li><li>two</li></ul><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>' }],
  }),
]

const XLSX_CASES = [
  xlsx('xlsx.minimal', { sheets: [{ name: 'Sheet1', rows: [['a', 1], ['b', 2]] }] }),
  xlsx('xlsx.orders', {
    title: 'Orders',
    creator: 'Acme',
    currency: 'EUR',
    sheets: [
      {
        name: 'Orders',
        columns: [
          { header: 'Item', key: 'name', width: 28 },
          { header: 'Qty', key: 'qty', format: 'integer', total: 'sum' },
          { header: 'Price', key: 'price', format: 'currency', total: 'sum' },
          { header: 'Due', key: 'due', format: 'date' },
          { header: 'Paid', key: 'paid' },
        ],
        rows: items,
        table: { name: 'Orders', style: 'TableStyleMedium2' },
        tabColor: '#0034ca',
      },
      { name: 'Notes', rows: [['Exported for the contract'], ['Second line']], merge: 'A1:C1', gridLines: false, print: { orientation: 'landscape', paper: 'A4', fitToWidth: true } },
    ],
    names: [{ name: 'Prices', ref: 'Orders!$C$2:$C$4' }],
  }),
  xlsx('xlsx.styles', {
    sheets: [
      {
        name: 'Styled',
        headerStyle: { fill: '#17151c', color: '#ffffff', bold: true },
        columns: [
          { header: 'Percent', key: 'p', format: 'percent1' },
          { header: 'Decimal', key: 'd', format: 'decimal', style: { italic: true } },
          { header: 'When', key: 'w', format: 'datetime' },
        ],
        rows: [
          { p: 0.125, d: 3.14159, w: '2026-05-06T07:08:09Z' },
          { p: 1, d: -2, w: '2026-12-31' },
        ],
        freeze: 'B2',
        autoFilter: true,
        zoom: 120,
      },
    ],
  }),
  xlsx('xlsx.protected', {
    sheets: [
      {
        name: 'Prices',
        columns: [
          { header: 'Item', key: 'name' },
          { header: 'Price', key: 'price', locked: false },
        ],
        rows: [{ name: 'Oak table', price: 1200 }],
        comments: { A1: 'Set by the warehouse', B2: 'Yours to change' },
        protect: { allow: ['sort', 'formatCells'] },
      },
    ],
  }),
]

const CSV_ROWS = [
  { name: 'Ada', note: 'says "hi"', n: 1, ok: true },
  { name: 'Grace, Admiral', note: 'line one\nline two', n: 2.5, ok: false },
  { name: '=SUM(A1)', note: '', n: null, ok: null },
]

const CSV_WRITE = [
  { id: 'csv.write.objects', rows: CSV_ROWS },
  { id: 'csv.write.semicolon-bom', rows: CSV_ROWS, options: { delimiter: ';', bom: true, eol: '\n' } },
  { id: 'csv.write.no-escape', rows: CSV_ROWS, options: { escapeFormulas: false, header: false } },
  { id: 'csv.write.columns', rows: CSV_ROWS, options: { columns: ['n', { key: 'name', header: 'Who' }] } },
  { id: 'csv.write.arrays', rows: [['a', 'b'], [1, 'x y'], ['', null]] },
]

const CSV_PARSE = [
  { id: 'csv.parse.basic', text: 'name,n\r\nAda,1\r\nGrace,2\r\n' },
  { id: 'csv.parse.quoted', text: 'a,b\n"x, y","say ""hi"""\n"multi\nline",z\n' },
  { id: 'csv.parse.semicolon', text: 'a;b;c\n1;2;3\n' },
  { id: 'csv.parse.tab', text: 'a\tb\n1\t2\n' },
  { id: 'csv.parse.bom', text: '﻿a,b\n1,2\n' },
  { id: 'csv.parse.types', text: 'n,b,e,s\n1.5,true,,x\n-2,false,,007\n', options: { types: true } },
  { id: 'csv.parse.trim-empty', text: 'a,b\n x , y \n\n,\n', options: { trim: true } },
  { id: 'csv.parse.keep-empty', text: 'a,b\n1,2\n\n3,4\n', options: { skipEmpty: false } },
  { id: 'csv.parse.no-header', text: '1,2\n3,4\n', options: { header: false } },
  { id: 'csv.parse.columns', text: '1,2\n3,4\n', options: { columns: ['x', 'y'] } },
  { id: 'csv.parse.ragged', text: 'a,b,c\n1\n1,2,3,4\n' },
]

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

// The CSV writer turns null into ''; JSON keeps the null.
const csvWrite = ({ rows, options }) => toCsv(rows, options)
const csvParse = ({ text, options }) => parseCsv(text, options)

export async function build() {
  const vectors = {
    version: 1,
    note: 'Generated by scripts/document-vectors.mjs. PDFs: renderPdf(doc) from @tylix/pdf; workbooks: renderXlsx(doc) from @tylix/excel; sha256 and size of the bytes. CSV: toCsv(rows, options) and parseCsv(text, options) from @tylix/excel.',
    pdf: [],
    xlsx: [],
    csv: { write: [], parse: [] },
  }
  for (const c of PDF_CASES) {
    const bytes = await renderPdf(structuredClone(c.doc))
    vectors.pdf.push({ ...c, size: bytes.length, sha256: sha256(bytes) })
  }
  for (const c of XLSX_CASES) {
    const bytes = await renderXlsx(structuredClone(c.doc))
    vectors.xlsx.push({ ...c, size: bytes.length, sha256: sha256(bytes) })
  }
  for (const c of CSV_WRITE) vectors.csv.write.push({ ...c, text: csvWrite(structuredClone(c)) })
  for (const c of CSV_PARSE) vectors.csv.parse.push({ ...c, rows: csvParse(c) })
  return vectors
}

const text = JSON.stringify(await build(), null, 2) + '\n'
if (process.argv.includes('--check')) {
  const committed = await fs.readFile(out, 'utf8').catch(() => '')
  if (committed !== text) {
    const want = JSON.parse(committed || '{}')
    const got = JSON.parse(text)
    for (const kind of ['pdf', 'xlsx']) {
      for (const c of got[kind]) {
        const w = want[kind]?.find((x) => x.id === c.id)
        if (!w || w.sha256 !== c.sha256) console.error(`  ✘ ${c.id}: ${w ? `${w.size} bytes ${w.sha256.slice(0, 12)}, now ${c.size} bytes ${c.sha256.slice(0, 12)}` : 'not in the file'}`)
      }
    }
    for (const kind of ['write', 'parse']) {
      for (const c of got.csv[kind]) {
        const w = want.csv?.[kind]?.find((x) => x.id === c.id)
        if (JSON.stringify(w) !== JSON.stringify(c)) console.error(`  ✘ ${c.id}`)
      }
    }
    console.error(`contract/documents/vectors.json is out of date: run node scripts/document-vectors.mjs (Node ${process.versions.node}, ICU ${process.versions.icu})`)
    process.exit(1)
  }
  console.log(`✔ contract/documents/vectors.json: ${PDF_CASES.length} PDFs, ${XLSX_CASES.length} workbooks, ${CSV_WRITE.length + CSV_PARSE.length} CSV cases`)
} else {
  await fs.mkdir(path.dirname(out), { recursive: true })
  await fs.writeFile(out, text)
  console.log(`Wrote ${path.relative(root, out)}`)
}
