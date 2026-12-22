// show(rows): rows as a table that fits the terminal.

// Text from the database is printed as it is, except what could move the
// cursor or change the terminal: line breaks become ⏎, other control
// characters a dot.
const clean = (text) => text.replace(/\r?\n/g, '⏎').replace(/[\x00-\x1f\x7f-\x9f]/g, '·')

const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Extended_Pictographic}/u
const NONE = /[\p{Mn}\p{Me}\u200b-\u200f\ufe0e\ufe0f]/u
const widthOf = (text) => {
  let width = 0
  for (const char of text) width += NONE.test(char) ? 0 : WIDE.test(char) ? 2 : 1
  return width
}

function cut(text, max) {
  if (widthOf(text) <= max) return text
  let out = ''
  let width = 0
  for (const char of text) {
    const w = widthOf(char)
    if (width + w > max - 1) break
    out += char
    width += w
  }
  return `${out}…`
}

export function cellText(value) {
  if (value === undefined) return ''
  if (value === null) return 'null'
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString()
  if (value instanceof Uint8Array) return `<${value.length} bytes>`
  if (typeof value === 'object') {
    // An ObjectId and the like print themselves; plain data as JSON.
    if (typeof value.toHexString === 'function') return value.toHexString()
    try {
      return clean(JSON.stringify(value, (key, v) => (typeof v === 'bigint' ? String(v) : v)) ?? '')
    } catch {
      return clean(String(value))
    }
  }
  return clean(String(value))
}

const numeric = (value) => typeof value === 'number' || typeof value === 'bigint'

// The lines of a table: { header: [..], rows: [..], hidden } where hidden
// names the columns there was no room for.
export function tableLines(rows, { width = Infinity, maxCell = 60, color = false } = {}) {
  const dim = (text) => (color ? `\x1b[2m${text}\x1b[0m` : text)
  const bold = (text) => (color ? `\x1b[1m${text}\x1b[0m` : text)
  const plain = rows.some((row) => row === null || typeof row !== 'object' || row instanceof Date)
  const list = plain ? rows.map((value) => ({ value })) : rows
  const names = [...new Set(list.flatMap((row) => Object.keys(row)))]
  let columns = names.map((name) => {
    const cells = list.map((row) => cellText(row[name]))
    const widest = cells.reduce((max, cell) => Math.max(max, widthOf(cell)), 0)
    const right = list.some((row) => numeric(row[name])) && list.every((row) => row[name] == null || numeric(row[name]))
    return { name, cells, right, width: Math.max(widthOf(name), Math.min(widest, maxCell)) }
  })

  // Too wide: the widest columns give first, down to 12 characters; then
  // the last columns go.
  const total = () => columns.reduce((sum, c) => sum + c.width + 2, -2)
  while (total() > width) {
    const widest = columns.reduce((a, b) => (b.width > a.width ? b : a))
    if (widest.width <= 12) break
    widest.width = Math.max(12, widest.width - (total() - width))
  }
  const hidden = []
  while (total() > width && columns.length > 1) hidden.unshift(columns.pop().name)

  const pad = (text, column) => {
    const space = ' '.repeat(Math.max(0, column.width - widthOf(text)))
    return column.right ? space + text : text + space
  }
  const line = (cells) => cells.join('  ').trimEnd()
  return {
    header: [line(columns.map((c) => bold(pad(cut(c.name, c.width), c)))), dim(line(columns.map((c) => '─'.repeat(c.width))))],
    rows: list.map((row, i) =>
      line(
        columns.map((c) => {
          const text = pad(cut(c.cells[i], c.width), c)
          return row[c.name] === null ? dim(text) : text
        }),
      ),
    ),
    hidden,
  }
}

// One row: a line per column, with more room for each value.
export function recordLines(row, { width = Infinity, color = false } = {}) {
  const names = Object.keys(row)
  const label = names.reduce((max, name) => Math.max(max, widthOf(name)), 0)
  return names.map((name) => {
    const text = cut(cellText(row[name]), Math.max(20, width - label - 2))
    return `${name}${' '.repeat(label - widthOf(name))}  ${color && row[name] === null ? `\x1b[2m${text}\x1b[0m` : text}`
  })
}

// Without a terminal to page through, this many rows are printed.
export const PRINTED_ROWS = 200

// show(value): one row, rows, or a page ({ data, meta }) from paginate().
// `ask(question)` pages through more rows than fit, when somebody is there.
export function createShow({ print = console.log, terminal = () => process.stdout.isTTY, columns = () => process.stdout.columns ?? 80, height = () => process.stdout.rows ?? 24, ask = () => null } = {}) {
  return async function show(input) {
    let value = await input
    // A model or a query that wasn't run yet: Post, Post.where(...).
    if (typeof value?.getTable === 'function') value = await value.query().get()
    else if (typeof value?.toDescriptor === 'function' && typeof value.get === 'function') value = await value.get()

    const look = terminal() ? { width: columns(), color: process.env.NO_COLOR === undefined } : {}
    const page = value && Array.isArray(value.data) && value.meta ? value.meta : null
    const rows = page ? value.data : value
    if (!Array.isArray(rows)) {
      if (rows === null || typeof rows !== 'object' || rows instanceof Date) return print(cellText(rows))
      return recordLines(rows, look).forEach((line) => print(line))
    }
    if (rows.length === 0) print('(no rows)')
    else {
      const table = tableLines(rows, look)
      const question = terminal() ? ask() : null
      const screen = question ? Math.max(5, height() - 4) : PRINTED_ROWS
      for (let at = 0; at < table.rows.length; at += screen) {
        if (at === 0 || question) for (const line of table.header) print(line)
        for (const line of table.rows.slice(at, at + screen)) print(line)
        const left = table.rows.length - at - screen
        if (left <= 0) break
        if (!question) {
          print(`… ${left} more row${left === 1 ? '' : 's'}: use limit() and offset(), or exportRows() for a file.`)
          break
        }
        if (/^\s*(q|n|no|quit)\s*$/i.test(await question(`-- ${left} more (Enter: go on, q: stop) -- `))) break
      }
      if (table.hidden.length) print(`Not shown (too wide): ${table.hidden.join(', ')}. show(rows[0]) lists every column of one row.`)
    }
    if (page) print(`Page ${page.page} of ${Math.max(1, page.totalPages)}, ${page.total} row${page.total === 1 ? '' : 's'} in all`)
  }
}
