// exportRows(rows, 'paid.csv'): a query's rows as .csv, .json or .xlsx.
// CSV and JSON are written as the rows are read, a page at a time, and
// .xlsx goes through @tylix/excel's streaming writer, so a big table never
// sits in memory. Only under the app's folder, and a file that exists is
// kept unless { overwrite: true }.
import { once } from 'node:events'
import { createWriteStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { createProjectImporter } from '../frontend/importFromProject.js'

// What can be exported: a model, a query, an array, or anything to loop over.
async function rowsOf(input) {
  const value = await input
  if (typeof value?.getTable === 'function') return value.query().each()
  if (typeof value?.each === 'function' && typeof value.toDescriptor === 'function') return value.each()
  if (Array.isArray(value?.data) && value.meta) return value.data
  if (value && typeof value !== 'string' && (value[Symbol.asyncIterator] || value[Symbol.iterator])) return value
  throw new Error('Pass a model, a query or rows, such as exportRows(Post.where("status", "live"), "posts.csv").')
}

const FORMULA = /^[=+\-@\t\r]/

function csvCell(value) {
  if (value === null || value === undefined) return ''
  let text = value instanceof Date ? value.toISOString() : typeof value === 'object' ? JSON.stringify(value) : String(value)
  // Text a spreadsheet would run as a formula, as in @tylix/excel's toCsv().
  if (typeof value === 'string' && FORMULA.test(text) && !/^-?\d/.test(text)) text = `'${text}`
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

async function* csv(rows, counter) {
  let columns = null
  for await (const row of rows) {
    if (!columns) {
      columns = Object.keys(row)
      yield `${columns.map(csvCell).join(',')}\r\n`
    }
    counter.rows++
    yield `${columns.map((name) => csvCell(row[name])).join(',')}\r\n`
  }
}

async function* json(rows, counter) {
  yield '['
  for await (const row of rows) yield `${counter.rows++ ? ',' : ''}\n${JSON.stringify(row, (key, value) => (typeof value === 'bigint' ? String(value) : value))}`
  yield counter.rows ? '\n]\n' : ']\n'
}

async function* counted(rows, counter) {
  for await (const row of rows) {
    counter.rows++
    yield row
  }
}

async function writeText(file, pieces) {
  const out = createWriteStream(file, { flags: 'wx' })
  await once(out, 'open')
  try {
    let waiting = ''
    for await (const piece of pieces) {
      waiting += piece
      if (waiting.length < 65536) continue
      if (!out.write(waiting)) await once(out, 'drain')
      waiting = ''
    }
    out.end(waiting)
    await once(out, 'finish')
  } finally {
    out.destroy()
  }
}

export function createExportRows({ baseDir, print = console.log }) {
  return async function exportRows(input, file, { overwrite = false } = {}) {
    if (typeof file !== 'string' || !file) throw new Error('Name the file: exportRows(rows, "posts.csv"), .json or .xlsx.')
    const format = path.extname(file).toLowerCase()
    if (!['.csv', '.json', '.xlsx'].includes(format)) throw new Error(`exportRows() writes .csv, .json and .xlsx, not "${path.basename(file)}".`)

    const target = path.resolve(baseDir, file)
    const root = await fs.realpath(baseDir)
    const inApp = (full) => full === root || full.startsWith(root + path.sep)
    if (!inApp(path.resolve(root, path.relative(baseDir, target)))) throw new Error(`exportRows() only writes inside the app's folder, and "${file}" is outside it.`)
    await fs.mkdir(path.dirname(target), { recursive: true })
    // A linked folder may lead out of it.
    if (!inApp(await fs.realpath(path.dirname(target)))) throw new Error(`exportRows() only writes inside the app's folder, and "${file}" is outside it.`)
    const exists = async () => fs.lstat(target).then(() => true, () => false)
    if (!overwrite && (await exists())) throw new Error(`${file} exists already. Choose another name, or pass { overwrite: true }.`)

    const rows = await rowsOf(input)
    const counter = { rows: 0 }
    // Written next to it and renamed at the end: a failed export leaves
    // nothing that looks finished.
    const partial = path.join(path.dirname(target), `.${path.basename(target)}.${randomBytes(4).toString('hex')}${format}`)
    try {
      if (format === '.xlsx') {
        const { saveXlsx } = await createProjectImporter(baseDir)('@tylix/excel').catch(() => {
          throw new Error('.xlsx needs @tylix/excel: npm install @tylix/excel. Or write a .csv.')
        })
        await saveXlsx(partial, counted(rows, counter))
      } else await writeText(partial, format === '.csv' ? csv(rows, counter) : json(rows, counter))
      if (!overwrite && (await exists())) throw new Error(`${file} exists already. Choose another name, or pass { overwrite: true }.`)
      await fs.rename(partial, target)
    } catch (error) {
      await fs.rm(partial, { force: true })
      throw error
    }
    print(`✔ ${path.relative(baseDir, target)}: ${counter.rows} row${counter.rows === 1 ? '' : 's'}`)
  }
}
