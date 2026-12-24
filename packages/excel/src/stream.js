// Workbooks of any length: rows are written to the file, or read from it,
// one at a time.

import { XLSX_TYPE, columnsFor } from './Workbook.js'
import { Worksheet, columnStyle, getPath } from './Worksheet.js'
import { XML_HEAD, NS, NS_R, REL, cellXml, colsXml, contentTypesXml, corePropertiesXml, appPropertiesXml, displayWidth, linksXml, relsXml, rootRelsXml, sheetViewXml, workbookDate, workbookRelsXml, workbookXml, absolute, mergesXml, protectionXml } from './writeXlsx.js'
import { StyleRegistry } from './styles.js'
import { cellRef } from './refs.js'
import { zipStream } from './zipStream.js'
import { readSheetRows } from './readXlsx.js'
import { loadSource } from './source.js'
import { parseCsv } from './csv.js'

const MAX_ROWS = 1048576
const MAX_LINKS = 65530 // Excel's limit per sheet
const SAMPLE = 100 // rows the column widths are measured on

/**
 * Rows (any iterable or async iterable, such as a database cursor) -> an
 * .xlsx file as a ReadableStream of bytes. Memory stays the same however
 * many rows there are.
 *
 * options: the workbook's (title, currency, ...) and one sheet's (sheet,
 * columns, freeze, autoFilter, headerStyle, ...). For several sheets pass
 * sheets: [{ name, columns, rows }] and no rows.
 */
export function xlsxStream(rows, options = {}) {
  const chunks = xlsxChunks(rows, options)
  return new ReadableStream(
    {
      async pull(controller) {
        try {
          const { done, value } = await chunks.next()
          if (done) controller.close()
          else controller.enqueue(value)
        } catch (error) {
          controller.error(error)
        }
      },
      cancel: () => chunks.return(),
    },
    { highWaterMark: 0 },
  )
}

/** Writes rows to a file as they arrive; resolves the number of rows. */
export async function saveXlsx(path, rows, options = {}) {
  const fs = await import('node:fs/promises')
  const { dirname } = await import('node:path')
  await fs.mkdir(dirname(path), { recursive: true })
  let count = 0
  const counted = (list) =>
    (async function* () {
      for await (const row of list ?? []) {
        count++
        yield row
      }
    })()
  const input = options.sheets ? { ...options, sheets: options.sheets.map((s) => ({ ...s, rows: counted(s.rows) })) } : options
  // Next to the target, then renamed: a failed export leaves no half file.
  const partial = `${path}.${process.pid}.partial`
  const file = await fs.open(partial, 'w')
  try {
    for await (const chunk of xlsxChunks(options.sheets ? undefined : counted(rows), input)) await file.write(chunk)
    await file.close()
    await fs.rename(partial, path)
  } catch (error) {
    await file.close().catch(() => {})
    await fs.rm(partial, { force: true })
    throw error
  }
  return count
}

/** The same as a download: a web Response. */
export function xlsxResponse(rows, filename = 'workbook.xlsx', options = {}) {
  const name = String(filename).replace(/["\\\r\n]/g, '_')
  return new Response(xlsxStream(rows, options), {
    headers: {
      'Content-Type': XLSX_TYPE,
      'Content-Disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      'Cache-Control': 'private, no-cache',
    },
  })
}

async function* xlsxChunks(rows, options) {
  const { sheet: sheetName = 'Sheet1', sheets, ...rest } = options
  const list = sheets ?? [{ ...rest, name: sheetName, rows }]
  if (!list.length) throw new Error('A workbook needs at least one sheet')
  const styles = new StyleRegistry({ currency: rest.currency, font: rest.font, size: rest.fontSize })
  const modified = workbookDate(rest.modified, 'modified') ?? new Date()
  // Only the settings: a Worksheet without rows checks and keeps them.
  const book = { options: rest, sheets: [], names: rest.names ?? [], properties: rest, activeSheet: rest.activeSheet ?? 0 }
  for (const { rows: _rows, totals, table, ...spec } of list) {
    if (table || totals) throw new Error('Tables and totals need the whole sheet: use createWorkbook() for them, or leave them out of a stream.')
    const name = spec.name ?? `Sheet${book.sheets.length + 1}`
    if (book.sheets.some((s) => s.name.toLowerCase() === String(name).toLowerCase())) throw new Error(`A sheet named "${name}" already exists`)
    book.sheets.push(new Worksheet(book, name, { ...spec, columns: undefined }))
  }
  const definedNames = [...book.names]
  // The first row before the first byte: a query that fails does so while
  // the caller can still answer with an error.
  const opened = await openRows(list[0].rows)
  const inputs = [{ ...list[0], rows: opened }, ...list.slice(1)]

  async function* entries() {
    yield { name: '[Content_Types].xml', data: [contentTypesXml(book.sheets.length)] }
    yield { name: '_rels/.rels', data: [rootRelsXml()] }
    yield { name: 'docProps/core.xml', data: [corePropertiesXml(book.properties, modified)] }
    yield { name: 'docProps/app.xml', data: [appPropertiesXml(book.properties)] }
    yield { name: 'xl/_rels/workbook.xml.rels', data: [workbookRelsXml(book.sheets.length, { strings: false })] }
    for (const [i, spec] of inputs.entries()) {
      const rels = []
      yield { name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(book, i, spec, { styles, rels, definedNames }) }
      if (rels.length) yield { name: `xl/worksheets/_rels/sheet${i + 1}.xml.rels`, data: [relsXml(rels)] }
    }
    yield { name: 'xl/styles.xml', data: [styles.xml()] }
    yield { name: 'xl/workbook.xml', data: [workbookXml(book, definedNames)] }
  }
  try {
    yield* zipStream(entries(), { date: modified, compress: rest.compress !== false })
  } finally {
    await opened.close()
  }
}

// Rows with the first one read already. close() ends the source, also when
// its sheet was never reached.
async function openRows(rows) {
  const source = (rows ?? [])[Symbol.asyncIterator]?.() ?? (rows ?? [])[Symbol.iterator]()
  let first = await source.next()
  let closed = first.done
  const close = async () => {
    if (closed) return
    closed = true
    await source.return?.()
  }
  return {
    close,
    [Symbol.asyncIterator]: () => ({
      async next() {
        const step = first ?? (await source.next())
        first = null
        if (step.done) closed = true
        return step
      },
      return: async () => {
        await close()
        return { done: true, value: undefined }
      },
    }),
  }
}

async function* sheetXml(book, index, spec, { styles, rels, definedNames }) {
  const sheet = book.sheets[index]
  const opts = book.options
  const iterator = (spec.rows ?? [])[Symbol.asyncIterator]?.() ?? (spec.rows ?? [])[Symbol.iterator]()
  try {
    // The first rows tell the columns and their widths, which come before
    // the rows in the file.
    const sample = []
    let more = true
    while (sample.length < SAMPLE) {
      const { done, value } = await iterator.next()
      if (done) {
        more = false
        break
      }
      sample.push(value)
    }
    const columns = spec.columns ?? opts.columns ?? columnsFor(sample)
    if (columns) sheet.setColumns(columns, { headerStyle: spec.headerStyle })
    if (sheet.headerRow != null && spec.freeze === undefined) sheet.freeze(sheet.headerRow + 1, 0)
    const columnStyles = sheet.columns.map(columnStyle)
    // What a column's value() makes is yours; the rest is data.
    const values = (row) => {
      if (Array.isArray(row) || !sheet.columns.length) return Object.values(row ?? {}).map((v) => safeValue(v, opts))
      return sheet.columns.map((c) => (c.value ? (c.value(row) ?? null) : safeValue(getPath(row, c.key), opts)))
    }
    const cellOf = (value, c) => ({ value, style: columnStyles[c] ?? null })
    const first = sample.map(values)

    const widths = new Map()
    if (sheet.autoWidth) {
      const measure = (cell, c) => {
        const width = displayWidth(cell, opts)
        if (width > (widths.get(c) ?? 0)) widths.set(c, width)
      }
      if (sheet.headerRow != null) for (const [c, cell] of sheet.rows.get(sheet.headerRow)) measure(cell, c)
      for (const row of first) row.forEach((v, c) => measure(cellOf(v, c), c))
    }

    let head = XML_HEAD + `<worksheet xmlns="${NS}" xmlns:r="${NS_R}">` + sheetViewXml(sheet, index === book.activeSheet, opts)
    head += colsXml(sheet, widths, styles)
    yield head + '<sheetData>'

    const links = []
    const context = { styles, opts, sheet, strings: { inline: true } }
    let r = 0
    const rowXml = (cells) => {
      if (r >= MAX_ROWS) throw new Error(`${sheet.name} has more than 1,048,576 rows, the most a sheet can hold. Split the rows over several sheets.`)
      let xml = ''
      cells.forEach((cell, c) => {
        xml += cellXml(cell, r, c, context)
        // Not cell.value?.link: every string has a link() of its own.
        const link = cell.value !== null && typeof cell.value === 'object' ? cell.value.link : null
        if (link && links.length < MAX_LINKS) links.push({ ref: cellRef(r, c), target: link, tooltip: cell.value.tooltip })
      })
      r++
      return `<row r="${r}">${xml}</row>`
    }
    if (sheet.headerRow != null) yield rowXml([...sheet.rows.get(sheet.headerRow).values()])
    for (const row of first) yield rowXml(row.map(cellOf))
    while (more) {
      const { done, value } = await iterator.next()
      if (done) break
      yield rowXml(values(value).map(cellOf))
    }
    more = false

    let tail = '</sheetData>'
    tail += await protectionXml(sheet)
    if (sheet.headerRow != null && (spec.autoFilter ?? true)) {
      const ref = typeof spec.autoFilter === 'string' ? spec.autoFilter : `${cellRef(0, 0)}:${cellRef(Math.max(r - 1, 0), Math.max(0, sheet.columns.length - 1))}`
      tail += `<autoFilter ref="${ref}"/>`
      definedNames.push({ name: '_xlnm._FilterDatabase', sheet: index, ref: absolute(sheet.name, ref), hidden: true })
    }
    tail += mergesXml(sheet)
    tail += linksXml(links, rels)
    yield tail + '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>'
  } finally {
    // Closes a database cursor when the download is cancelled.
    await iterator.return?.()
  }
}

// Rows often come straight from a database, whose JSON columns can hold
// what a visitor sent: an object isn't taken for a formula or a link
// unless the caller says so (formulas: true), and is written as JSON.
function safeValue(value, opts) {
  if (value === undefined) return null
  if (opts.formulas === true || value === null || typeof value !== 'object' || value instanceof Date) return value
  return JSON.stringify(value)
}

/**
 * The rows of one sheet, one at a time: an async iterator of objects keyed
 * by the header row (headerRow: false gives arrays). The file stays
 * compressed in memory; its rows don't.
 */
export async function* readRows(source, { sheet = 0, headerRow = 1, raw = false, skipEmpty = true, ...options } = {}) {
  const isCsv = typeof source === 'string' && /\.(csv|tsv|txt)$/i.test(source)
  const bytes = await loadSource(source, options.basePath, options.remote)
  if (isCsv || !(bytes[0] === 0x50 && bytes[1] === 0x4b)) {
    if (bytes[0] === 0xd0 && bytes[1] === 0xcf) throw new Error('This is an old .xls file. Save it as .xlsx (or .csv) first.')
    yield* parseCsv(new TextDecoder().decode(bytes), { header: headerRow !== false, types: options.types ?? true, delimiter: options.delimiter, maxCells: options.maxCells })
    return
  }
  let header = null
  for await (const { index, values } of readSheetRows(bytes, { ...options, sheet, raw })) {
    const empty = values.every((v) => v == null || v === '')
    if (headerRow === false) {
      if (!(skipEmpty && empty)) yield values
      continue
    }
    if (index < headerRow - 1) continue
    if (index === headerRow - 1) {
      header = values.map((v) => (v == null || v === '' ? null : String(v)))
      continue
    }
    header ??= []
    if (skipEmpty && empty) continue
    const width = Math.max(header.length, values.length)
    const row = {}
    for (let c = 0; c < width; c++) row[header[c] ?? cellRef(0, c).slice(0, -1)] = values[c] ?? null
    yield row
  }
}
