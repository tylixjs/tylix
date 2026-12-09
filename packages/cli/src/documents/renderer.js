// The document renderer every backend uses (docs/roadmap/BACKENDS.md §3,
// D1): `@tylix/pdf` and `@tylix/excel` behind one function that takes a
// request and gives a reply, with nothing that needs Node. It is bundled
// with both packages (and `@tylix/charts`) into one script,
// packages/cli/renderer/documents.js (scripts/bundle-renderer.mjs), which
// every host loads the same way:
//
//   - renderer/worker.mjs: Node, over stdin/stdout, started by a Rust, Go
//     or Java app the first time it renders a document (D1);
//   - the queued document job (D3);
//   - an embedded JS engine in the backend (D5: goja, rquickjs, GraalJS).
//
// The script sets globalThis.TylixDocuments = { version, handle }.
//
//   handle({ render: "pdf",  doc })            -> { header: { ok }, body: PDF bytes }
//   handle({ render: "xlsx", doc })            -> { header: { ok }, body: .xlsx bytes }
//   handle({ read: "xlsx", sheet? }, bytes)    -> { header: { ok, sheets: [{ name, rows }] } }
//
// `doc` is a description as in contract/documents (renderPdf's definition,
// renderXlsx's description). Fonts and images come as bytes in data: URLs:
// a host may have no files to read. `rows` are arrays of cell values, dates
// as ISO 8601 strings. A failure resolves { header: { ok: false, error } }.

import { renderPdf } from '@tylix/pdf'
import { renderXlsx, readWorkbook } from '@tylix/excel'
import * as charts from '@tylix/charts'

// Bumped when a request or reply changes shape.
export const version = 1

const EMPTY = new Uint8Array(0)

export async function handle(header, body = EMPTY) {
  try {
    if (!header || typeof header !== 'object') throw new TypeError('A request is a JSON object.')
    if (header.render === 'pdf') {
      const doc = Array.isArray(header.doc) || typeof header.doc === 'string' ? { content: header.doc } : { ...(header.doc ?? {}) }
      return { header: { ok: true }, body: await renderPdf({ ...doc, charts }) }
    }
    if (header.render === 'xlsx') {
      return { header: { ok: true }, body: await renderXlsx(header.doc ?? {}) }
    }
    if (header.read === 'xlsx') {
      const wb = await readWorkbook(body)
      const wanted = header.sheet === undefined || header.sheet === null ? wb.sheets : [wb.sheet(header.sheet)]
      if (wanted.some((s) => !s)) throw new Error(`No sheet ${JSON.stringify(header.sheet)} in this workbook (${wb.sheets.map((s) => s.name).join(', ')}).`)
      const sheets = wanted.map((s) => ({ name: s.name, rows: s.toArrays().map((row) => row.map(cellJson)) }))
      return { header: { ok: true, sheets }, body: EMPTY }
    }
    const asked = header.render ?? header.read
    throw new Error(asked === undefined ? 'Say what to do: { "render": "pdf" | "xlsx" } or { "read": "xlsx" }.' : `Can't do ${JSON.stringify(asked)}: use pdf or xlsx.`)
  } catch (err) {
    return { header: { ok: false, error: describe(err) }, body: EMPTY }
  }
}

// Never an empty message: some platform errors carry their reason only in
// `cause` or `code`.
function describe(err) {
  if (!(err instanceof Error)) return String(err)
  return err.message || err.cause?.message || err.code || err.name || 'The renderer failed.'
}

function cellJson(value) {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'number' && !Number.isFinite(value)) return null
  return value ?? null
}
