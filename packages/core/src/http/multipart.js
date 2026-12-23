// Splits a multipart/form-data body into its parts as it arrives. Nothing
// but a part's headers and the few bytes that could be the start of a
// boundary is kept.
const MAX_PART_HEADERS = 16 * 1024
const MAX_PARTS = 1000
const CRLF2 = Buffer.from('\r\n\r\n')

export class InvalidFormData extends Error {
  constructor() {
    super('Invalid form data')
    this.status = 400
  }
}

// The boundary of a multipart/form-data content type; null for any other
// type, '' when it is missing.
export function multipartBoundary(contentType) {
  const text = String(contentType ?? '')
  if (text.split(';')[0].trim().toLowerCase() !== 'multipart/form-data') return null
  const found = /;\s*boundary\s*=\s*(?:"([^"]*)"|([^;\s]*))/i.exec(text)
  const boundary = found?.[1] ?? found?.[2] ?? ''
  return boundary.length <= 70 ? boundary : ''
}

// The parameters of a Content-Disposition header: { name, filename }.
// Browsers write a quote in a name as %22 (kept as sent), curl as \".
function dispositionOf(value) {
  if (value.split(';')[0].trim().toLowerCase() !== 'form-data') return {}
  const out = {}
  const params = /;\s*([^\s=;]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;\s]*))/g
  for (const [, key, quoted, plain] of value.matchAll(params)) {
    out[key.toLowerCase()] ??= quoted === undefined ? plain : quoted.replace(/\\([()<>@,;:\\"/[\]?=])/g, '$1')
  }
  return out
}

function parseHeaders(bytes) {
  const headers = {}
  for (const line of bytes.toString('utf8').split('\r\n')) {
    const colon = line.indexOf(':')
    if (colon <= 0) throw new InvalidFormData()
    headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim()
  }
  const { name, filename } = dispositionOf(headers['content-disposition'] ?? '')
  if (name === undefined) throw new InvalidFormData()
  return { name, filename, type: headers['content-type'] }
}

// Feeds chunks in, gets events out: { part }, { data }, { end: true }.
// finish() throws when the body stopped before its last boundary.
export class MultipartSplitter {
  constructor(boundary) {
    if (!boundary) throw new InvalidFormData()
    this.delimiter = Buffer.from(`\r\n--${boundary}`)
    // The first boundary has no line break before it.
    this.buffer = Buffer.from('\r\n')
    this.state = 'preamble'
    this.parts = 0
  }

  *push(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
    for (;;) {
      if (this.state === 'done') {
        this.buffer = Buffer.alloc(0)
        return
      }
      if (this.state === 'preamble' || this.state === 'data') {
        const at = this.buffer.indexOf(this.delimiter)
        const keep = at === -1 ? Math.max(0, this.buffer.length - this.delimiter.length + 1) : at
        if (this.state === 'data' && keep > 0) yield { data: this.buffer.subarray(0, keep) }
        this.buffer = this.buffer.subarray(at === -1 ? keep : at + this.delimiter.length)
        if (at === -1) return
        if (this.state === 'data') yield { end: true }
        this.state = 'boundary'
      }
      if (this.state === 'boundary') {
        // Spaces may follow a boundary, then the end of its line, or "--"
        // after the last one.
        if (this.buffer.length < 2) return
        if (this.buffer[0] === 0x2d && this.buffer[1] === 0x2d) {
          this.state = 'done'
          continue
        }
        let i = 0
        while (this.buffer[i] === 0x20 || this.buffer[i] === 0x09) i++
        if (i > MAX_PART_HEADERS) throw new InvalidFormData()
        if (this.buffer.length < i + 2) return
        if (this.buffer[i] !== 0x0d || this.buffer[i + 1] !== 0x0a) throw new InvalidFormData()
        this.buffer = this.buffer.subarray(i + 2)
        this.state = 'headers'
      }
      if (this.state === 'headers') {
        const at = this.buffer.indexOf(CRLF2)
        if ((at === -1 ? this.buffer.length : at) > MAX_PART_HEADERS) throw new InvalidFormData()
        if (at === -1) return
        if (++this.parts > MAX_PARTS) throw new InvalidFormData()
        const part = parseHeaders(this.buffer.subarray(0, at))
        this.buffer = this.buffer.subarray(at + 4)
        this.state = 'data'
        yield { part }
      }
    }
  }

  finish() {
    if (this.state !== 'done') throw new InvalidFormData()
  }
}
