// .xlsx bytes -> Workbook with values: numbers, strings (shared, inline
// and rich), booleans, dates (from date number formats), errors and
// formulas (with their cached results), their styles, plus merges, column
// widths, links, comments and sheet protection.

import { readZip } from './zip.js'
import { attrs, unescapeXml, parseRef, serialToDate } from './refs.js'
import { parseStyles } from './readStyles.js'
import { elements, first, firstTag, tags, without } from './xml.js'
import { MAX_CELLS, checkSpread } from './limits.js'

// Excel's own limits.
const MAX_ROWS = 1048576
const MAX_COLS = 16384
const MAX_SHEETS = 10_000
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
  const rels = byId(await relations(text, 'xl/workbook.xml'))
  const sheets = []
  const files = new Set()
  for (const tag of tags(wbXml, 'sheet')) {
    if (sheets.length === MAX_SHEETS) throw new Error(`Damaged .xlsx: more than ${MAX_SHEETS} sheets`)
    const a = attrs(tag)
    const index = sheets.length
    const file = rels.get(a['r:id'])?.file ?? `xl/worksheets/sheet${index + 1}.xml`
    // Each sheet has its own part: a small file could name one thousands of times.
    if (files.has(file)) throw new Error(`Damaged .xlsx: two sheets are stored in ${file}`)
    files.add(file)
    sheets.push({ name: a.name, state: a.state, index, file })
  }
  return {
    zip,
    text,
    sheets,
    date1904: ['1', 'true'].includes(attrs(firstTag(wbXml, 'workbookPr') ?? '').date1904),
    strings: parseSharedStrings((await text('xl/sharedStrings.xml')) ?? ''),
    styles: parseStyles((await text('xl/styles.xml')) ?? '', (await text('xl/theme/theme1.xml')) ?? '', { values: options.styles === false }),
  }
}

// A part's relations: [{ id, type, target, file }].
async function relations(text, part) {
  const folder = part.slice(0, part.lastIndexOf('/'))
  const xml = (await text(`${folder}/_rels/${part.slice(folder.length + 1)}.rels`)) ?? ''
  return Array.from(tags(xml, 'Relationship'), (tag) => {
    const a = attrs(tag)
    const target = a.Target ?? ''
    const names = target.startsWith('/') ? [] : folder.split('/')
    for (const name of target.split('/')) {
      if (name === '..') names.pop()
      else if (name && name !== '.') names.push(name)
    }
    return { id: a.Id, type: String(a.Type).split('/').pop(), target, file: a.TargetMode === 'External' ? null : names.join('/') }
  })
}

function byId(rels) {
  const out = new Map()
  for (const r of rels) if (!out.has(r.id)) out.set(r.id, r)
  return out
}

// Counts a cell (or a link or comment) against { maxCells }.
function spend(budget) {
  if (--budget.cells < 0) throw new Error(`This workbook has more than ${budget.limit} cells. Pass { maxCells } to read more, or { sheets } to read fewer sheets.`)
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
    if (options.styles !== false) await parseExtras(xml, sheet, book, s.file, budget)
  }
  return workbook
}

function textOf(xml) {
  let out = ''
  for (const t of elements(xml, 't')) out += unescapeXml(t.body)
  return out
}

function parseSharedStrings(xml) {
  const out = []
  for (const { body } of elements(xml, 'si')) {
    // <rPh>: how to pronounce it, not part of the text.
    out.push(textOf(body.includes('<rPh') ? without(body, 'rPh') : body))
  }
  return out
}

// The position a link or comment names, which must be one Excel has.
function placeOf(ref, name) {
  const at = parseRef(ref)
  if (at.row < 0 || at.row >= MAX_ROWS || at.col >= MAX_COLS) throw new Error(`Damaged .xlsx: cell ${ref} in ${name} is outside Excel's range`)
  return at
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
      spend(budget)
      const cell = sheet.cell(rowIndex, col)
      cell.value = formula != null ? { formula, result: value } : value
      if (formula != null && !raw) cell.formula = formula
      // A copy: changing one cell's style must not change its neighbours'.
      if (style) cell.style = { ...style }
    })
  }
  for (const tag of tags(xml, 'mergeCell')) sheet.merges.push(attrs(tag).ref)
  let columns = 0
  for (const tag of tags(xml, 'col')) {
    const a = attrs(tag)
    const style = context.styles.cells[Number(a.style ?? 0)]?.style
    const from = Number(a.min)
    if (!(from >= 1)) continue
    for (let c = from; c <= Math.min(Number(a.max), from + 255, MAX_COLS); c++) {
      if (++columns > MAX_COLS) throw new Error(`Damaged .xlsx: ${sheet.name} describes more than ${MAX_COLS} columns`)
      const p = sheet.column(c - 1)
      if (a.width && a.customWidth === '1') p.width = Number(a.width)
      if (a.hidden === '1') p.hidden = true
      if (style) p.style = { ...style }
    }
  }
  for (const tag of tags(xml, 'pane')) {
    const a = attrs(tag)
    if (a.state !== 'frozen') continue
    sheet.freeze(Number(a.ySplit ?? 0), Number(a.xSplit ?? 0))
    break
  }
  sheet.autoWidth = false
}

// Filter, links, comments and protection, so a workbook that is read,
// changed and written back keeps them.
async function parseExtras(xml, sheet, book, file, budget) {
  const after = xml.slice(xml.indexOf('</sheetData>') + 1)
  const filter = firstTag(after, 'autoFilter')
  if (filter !== undefined) sheet.autoFilter(attrs(filter).ref)
  const protection = firstTag(after, 'sheetProtection')
  if (protection !== undefined) sheet.protection = { attributes: attrs(protection) }
  const rels = await relations(book.text, file)
  const targets = byId(rels)
  for (const tag of tags(after, 'hyperlink')) {
    const link = attrs(tag)
    const target = link.location ? `#${link.location}` : targets.get(link['r:id'])?.target
    if (!target || !link.ref || link.ref.includes(':')) continue
    spend(budget)
    sheet.link(placeOf(link.ref, sheet.name), target, undefined, link.tooltip)
  }
  const comments = rels.find((r) => r.type === 'comments')
  const text = comments?.file ? await book.text(comments.file) : null
  if (!text) return
  const authors = [...elements(text, 'author')].map((e) => unescapeXml(e.body))
  for (const { tag, body } of elements(text, 'comment')) {
    const a = attrs(tag)
    spend(budget)
    sheet.comment(placeOf(a.ref, sheet.name), textOf(body), { author: authors[Number(a.authorId)] })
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
  let stored = 0
  let spread = 0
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
            stored++
            values[col] = value && typeof value === 'object' && 'error' in value ? value.error : value
          })
        }
        spread += values.length
        checkSpread(spread, stored, options.maxCells)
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
