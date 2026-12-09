# Documents described as data (`contract/documents`, step D0)

`@tylix/pdf` and `@tylix/excel` take a document as plain data: a PDF is
`renderPdf({ title, content: [{ h1 }, { table }] })`, a workbook is
`renderXlsx({ sheets: [{ name, columns, rows }] })`. A Go, Rust or Java
app builds the same data with a typed builder and has it rendered by the
one JS renderer (docs/roadmap/BACKENDS.md §3). This folder pins both ends.

`vectors.json` (written by `node scripts/document-vectors.mjs`, checked
by `npm run test:contract` and CI):

| Key | Each case | What must hold |
|---|---|---|
| `pdf` | `{ id, doc, size, sha256 }` | `renderPdf(doc)` gives `size` bytes with this SHA-256 |
| `xlsx` | `{ id, doc, size, sha256 }` | `renderXlsx(doc)` gives `size` bytes with this SHA-256 |
| `csv.write` | `{ id, rows, options?, text }` | `toCsv(rows, options)` is `text` |
| `csv.parse` | `{ id, text, options?, rows }` | `parseCsv(text, options)` is `rows` |

Who checks what:

- **The renderer.** Whatever renders documents for a backend (the Node
  worker of D1, the queued job of D3, an embedded JS engine of D5) must
  give these bytes. An engine that can't is not used for that backend.
- **Builders (D2).** A builder in another language must be able to
  produce each `doc`, key for key, from its own API.
- **CSV (D4).** Each backend's own `parse_csv` / `to_csv` gives `text` and
  `rows` exactly.

## Determinism

The bytes are the same on every machine because each description fixes
what would otherwise change:

- PDFs set `info.id` (the document id) and `info.creationDate`;
  workbooks set `created` and `modified` (which also dates the files in
  the zip).
- Every case sets `compress: false`. zlib, zlib-ng, Go's `compress/flate`
  and `java.util.zip` all deflate differently, while inflating is the
  same everywhere, so compressed bytes can't be pinned across hosts. A
  renderer compresses as usual when the description doesn't say otherwise.
- Times are rendered in UTC (the script sets `TZ=UTC`).
- Dates in a description are ISO 8601 strings (JSON has no dates). In a
  workbook column whose format is `date`, `datetime` or `time`, such a
  string is written as a date.

Number and date formats come from `Intl` (`Feb 1, 2026`, `€1,250.00`).
When an ICU update changes one of them, `--check` fails and prints the
Node and ICU versions; regenerate the file and note it in the changelog.

## Not yet in D0

- A JSON Schema for both descriptions, generated from `index.d.ts`, so a
  builder (and a renderer receiving JSON) can reject a bad description
  instead of drawing something odd.
- Function-valued options (`header: (ctx) => ...`, a column's `value` or
  `format` function, `canvas`) have no JSON form. Page numbers and
  headers use the data forms (`pageNumbers: { format: '{page} / {pages}' }`,
  `header: { text }`). Fonts and images go as data: URLs until D1 settles
  how bytes travel.
