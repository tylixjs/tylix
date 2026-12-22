// .xlsx bytes -> Workbook with values: numbers, strings (shared, inline
// and rich), booleans, dates (from date number formats), errors and
// formulas (with their cached results), their styles, plus merges, column
// widths, links, comments and sheet protection.

import { readZip } from './zip.js'
import { attrs, unescapeXml, parseRef, serialToDate } from './refs.js'
import { parseStyles } from './readStyles.js'

// Excel's own limits, and how many cells a read keeps (memory).
const MAX_ROWS = 1048576
const MAX_COLS = 16384
export const MAX_CELLS = 5_000_000
// readRows(): what one sheet may unzip to, and one row's text.
const MAX_SHEET_BYTES = 2 * 1024 * 1024 * 1024
const MAX_ROW_TEXT = 64 * 1024 * 1024

// What every read starts with: the sheets' names and files, the shared
// strings and the styles.
async function openWorkbook(bytes, options) {
  const zip = readZip(bytes, { maxBytes: options.maxBytes, maxPartBytes: options.maxPartBytes })
  const text = async (name) => {
    const entry = zip.get(name)
    return entry ? entry.text() : null
  }
  const wbXml = await text('xl/workbook.xml')
  if (!wbXml) throw new Error('Not an .xlsx workbook (xl/workbook.xml is missing). Old .xls files are not supported.')
  const rels = await relations(text, 'xl/workbook.xml')
  const sheets = [...wbXml.matchAll(/<sheet\b[^>]*\/?>/g)].map((m, index) => {
    const a = attrs(m[0])
    return { name: a.name, state: a.state, index, file: rels.find((r) => r.id === a['r:id'])?.file ?? `xl/worksheets/sheet${index + 1}.xml` }
  })
  return {
    zip,
    text,
    sheets,
    date1904: /<workbookPr[^>]*date1904="(1|true)"/.test(wbXml),
    strings: parseSharedStrings((await text('xl/sharedStrings.xml')) ?? ''),
    styles: parseStyles((await text('xl/styles.xml')) ?? '', (await text('xl/theme/theme1.xml')) ?? '', { values: options.styles === false }),
  }
}

// A part's relations: [{ id, type, target, file }].
async function relations(text, part) {
  const folder = part.slice(0, part.lastIndexOf('/'))
  const xml = (await text(`${folder}/_rels/${part.slice(folder.length + 1)}.rels`)) ?? ''
  return [...xml.matchAll(/<Relationship\b[^>]*>/g)].map((m) => {
    const a = attrs(m[0])
    const target = a.Target ?? ''
    const names = target.startsWith('/') ? [] : folder.split('/')
    for (const name of target.split('/')) {
      if (name === '..') names.pop()
      else if (name && name !== '.') names.push(name)
    }
    return { id: a.Id, type: String(a.Type).split('/').pop(), target, file: a.TargetMode === 'External' ? null : names.join('/') }
  })
}

export async function readXlsx(bytes, Workbook, options = {}) {
  const book = await openWorkbook(bytes, options)
  const limit = options.maxCells ?? MAX_CELLS
  const budget = { cells: limit, limit }
  const { date1904, strings, styles } = book
  const workbook = new Workbook({ date1904, ...(options.styles === false ? {} : styles.defaultFont) })
  const wanted = options.sheets ? new Set([].concat(options.sheets)) : null
  for (const s of book.sheets) {
    if (wanted && !wanted.has(s.name) && !wanted.has(s.index)) continue
    const xml = (await book.text(s.file)) ?? ''
    const sheet = workbook.addSheet(s.name, { autoFilter: false, freeze: false })
    sheet.hidden = s.state === 'hidden' || s.state === 'veryHidden'
    parseSheet(xml, sheet, { strings, styles, date1904, raw: options.raw, budget })
    if (options.styles !== false) await parseExtras(xml, sheet, book, s.file)
  }
  return workbook
}

// Every <tag> in a piece of XML: { tag: its attributes' text, body }. Goes
// through the text once whatever is in it: a pattern that looks for the
// closing tag from each opening one takes minutes on a file made for that.
function* elements(text, name) {
  const open = `<${name}`
  const close = `</${name}>`
  let p = 0
  while ((p = text.indexOf(open, p)) !== -1) {
    const next = text.charCodeAt(p + open.length)
    // Another tag that starts the same: <col> for <c>.
    if (next > 32 && next !== 62 && next !== 47) {
      p += open.length
      continue
    }
    const gt = text.indexOf('>', p)
    if (gt === -1) return
    if (text.charCodeAt(gt - 1) === 47) {
      yield { tag: text.slice(p + open.length, gt - 1), body: '' }
      p = gt + 1
      continue
    }
    const end = text.indexOf(close, gt)
    if (end === -1) return
    yield { tag: text.slice(p + open.length, gt), body: text.slice(gt + 1, end) }
    p = end + close.length
  }
}

function first(text, name) {
  for (const e of elements(text, name)) return e.body
  return undefined
}

function textOf(xml) {
  let out = ''
  for (const t of elements(xml, 't')) out += unescapeXml(t.body)
  return out
}

function parseSharedStrings(xml) {
  const out = []
  for (const { body } of elements(xml, 'si')) {
    let text = body
    // <rPh>: how to pronounce it, not part of the text.
    for (const ph of body.includes('<rPh') ? elements(body, 'rPh') : []) text = text.replace(ph.body, () => '')
    out.push(textOf(text))
  }
  return out
}

function rowIndexOf(a, previous, name) {
  const index = a.r ? Number(a.r) - 1 : previous + 1
  if (!(index >= 0 && index < MAX_ROWS)) throw new Error(`Damaged .xlsx: row ${index + 1} in ${name} is outside Excel's range`)
  return index
}

// The cells of one <row>: calls onCell(column, value, formula, style).
function parseCells(body, name, { strings, styles, date1904, raw }, onCell) {
  let colIndex = -1
  for (const { tag, body: inner } of elements(body, 'c')) {
    const a = attrs(tag)
    colIndex = a.r ? parseRef(a.r).col : colIndex + 1
    if (!(colIndex >= 0 && colIndex < MAX_COLS)) throw new Error(`Damaged .xlsx: column ${colIndex + 1} in ${name} is outside Excel's range`)
    const v = inner ? first(inner, 'v') : undefined
    const f = inner.includes('<f') ? first(inner, 'f') || undefined : undefined
    const type = a.t ?? 'n'
    const style = styles.cells[Number(a.s ?? 0)]
    let value = null
    if (type === 's') value = v != null ? strings[Number(v)] ?? '' : null
    else if (type === 'inlineStr') value = textOf(inner)
    else if (type === 'str') value = v != null ? unescapeXml(v) : ''
    else if (type === 'b') value = v === '1' || v === 'true'
    else if (type === 'e') value = { error: v != null ? unescapeXml(v) : '#ERROR' }
    else if (type === 'd') value = v != null ? new Date(unescapeXml(v)) : null
    else if (v != null && v !== '') {
      value = Number(v)
      if (style?.date && !raw && Number.isFinite(value)) value = serialToDate(value, { date1904 })
    }
    if (value === null && f == null && !a.s) continue
    onCell(colIndex, value, f == null ? null : unescapeXml(f), style?.style ?? null)
  }
}

function parseSheet(xml, sheet, context) {
  const { raw, budget } = context
  const data = first(xml, 'sheetData') ?? ''
  let rowIndex = -1
  for (const { tag, body } of elements(data, 'row')) {
    const ra = attrs(tag)
    rowIndex = rowIndexOf(ra, rowIndex, sheet.name)
    if (ra.ht && ra.customHeight === '1') sheet.row(rowIndex + 1).height = Number(ra.ht)
    if (ra.hidden === '1') sheet.row(rowIndex + 1).hidden = true
    if (!body) continue
    parseCells(body, sheet.name, context, (col, value, formula, style) => {
      if (--budget.cells < 0) throw new Error(`This workbook has more than ${budget.limit} cells. Pass { maxCells } to read more, or { sheets } to read fewer sheets.`)
      const cell = sheet.cell(rowIndex, col)
      cell.value = formula != null ? { formula, result: value } : value
      if (formula != null && !raw) cell.formula = formula
      // A copy: changing one cell's style must not change its neighbours'.
      if (style) cell.style = { ...style }
    })
  }
  for (const m of xml.matchAll(/<mergeCell\b[^>]*>/g)) sheet.merges.push(attrs(m[0]).ref)
  for (const m of xml.matchAll(/<col\b[^>]*>/g)) {
    const a = attrs(m[0])
    const style = context.styles.cells[Number(a.style ?? 0)]?.style
    for (let c = Number(a.min); c <= Number(a.max) && c - Number(a.min) < 256; c++) {
      const p = sheet.column(c - 1)
      if (a.width && a.customWidth === '1') p.width = Number(a.width)
      if (a.hidden === '1') p.hidden = true
      if (style) p.style = { ...style }
    }
  }
  const pane = /<pane\b[^>]*state="frozen"[^>]*>/.exec(xml)
  if (pane) {
    const a = attrs(pane[0])
    sheet.freeze(Number(a.ySplit ?? 0), Number(a.xSplit ?? 0))
  }
  sheet.autoWidth = false
}

// Filter, links, comments and protection, so a workbook that is read,
// changed and written back keeps them.
async function parseExtras(xml, sheet, book, file) {
  const after = xml.slice(xml.indexOf('</sheetData>') + 1)
  const filter = /<autoFilter\b[^>]*>/.exec(after)
  if (filter) sheet.autoFilter(attrs(filter[0]).ref)
  const protection = /<sheetProtection\b[^>]*>/.exec(after)
  if (protection) sheet.protection = { attributes: attrs(protection[0]) }
  const hyperlinks = [...after.matchAll(/<hyperlink\b[^>]*>/g)].map((m) => attrs(m[0]))
  const rels = await relations(book.text, file)
  for (const link of hyperlinks) {
    const target = link.location ? `#${link.location}` : rels.find((r) => r.id === link['r:id'])?.target
    if (target && link.ref && !link.ref.includes(':')) sheet.link(link.ref, target, undefined, link.tooltip)
  }
  const comments = rels.find((r) => r.type === 'comments')
  const text = comments?.file ? await book.text(comments.file) : null
  if (!text) return
  const authors = [...elements(text, 'author')].map((e) => unescapeXml(e.body))
  for (const { tag, body } of elements(text, 'comment')) {
    const a = attrs(tag)
    sheet.comment(a.ref, textOf(body), { author: authors[Number(a.authorId)] })
  }
}

/**
 * One sheet's rows as they are unzipped: { index, values } with a value
 * per column. Only the current piece of the sheet is in memory.
 */
export async function* readSheetRows(bytes, options = {}) {
  const book = await openWorkbook(bytes, { ...options, styles: false })
  const { sheet: wanted } = options
  const sheet = typeof wanted === 'number' ? book.sheets[wanted] : book.sheets.find((s) => s.name.toLowerCase() === String(wanted).toLowerCase())
  if (!sheet) throw new Error(`No sheet "${wanted}" in this workbook (${book.sheets.map((s) => s.name).join(', ')})`)
  const entry = book.zip.get(sheet.file)
  if (!entry) return
  const context = { strings: book.strings, styles: book.styles, date1904: book.date1904, raw: options.raw }
  const decoder = new TextDecoder()
  // What isn't read yet, in pieces: joined only once a row is complete.
  let held = []
  let size = 0
  let edge = ''
  let started = false
  let last = -1
  for await (const piece of entry.stream({ maxBytes: options.maxSheetBytes ?? MAX_SHEET_BYTES })) {
    const text = decoder.decode(piece, { stream: true })
    const seam = edge + text
    held.push(text)
    size += text.length
    edge = seam.slice(-12)
    if (!seam.includes(started ? '</row>' : '<sheetData')) {
      if (size > MAX_ROW_TEXT) throw new Error(`Damaged .xlsx: a row in ${sheet.name} doesn't end`)
      continue
    }
    let buffer = held.join('')
    if (!started) {
      started = true
      buffer = buffer.slice(buffer.indexOf('<sheetData'))
    }
    const end = buffer.lastIndexOf('</row>') + 6
    if (end > 5) {
      for (const { tag, body } of elements(buffer.slice(0, end), 'row')) {
        last = rowIndexOf(attrs(tag), last, sheet.name)
        const values = []
        if (body) {
          parseCells(body, sheet.name, context, (col, value) => {
            values[col] = value && typeof value === 'object' && 'error' in value ? value.error : value
          })
        }
        for (let c = 0; c < values.length; c++) values[c] ??= null
        yield { index: last, values }
      }
      buffer = buffer.slice(end)
    }
    held = [buffer]
    size = buffer.length
    edge = buffer.slice(-12)
  }
}
