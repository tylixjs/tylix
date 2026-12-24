import { createHash } from 'node:crypto'
import http from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import zlib from 'node:zlib'

function serializeCookie(name, value, options = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`]

  if (options.maxAge != null) {
    parts.push(`Max-Age=${Math.floor(options.maxAge)}`)
  }
  if (options.expires) {
    parts.push(`Expires=${options.expires.toUTCString()}`)
  }
  parts.push(`Path=${options.path || '/'}`)
  if (options.domain) {
    parts.push(`Domain=${options.domain}`)
  }
  if (options.httpOnly !== false) {
    parts.push('HttpOnly')
  }
  if (options.secure) {
    parts.push('Secure')
  }
  parts.push(`SameSite=${options.sameSite || 'Lax'}`)

  return parts.join('; ')
}

// The response helpers (res.status, res.json, res.send, res.cookie,
// res.clearCookie). The Tylix server defines them once on its response
// class; enhanceResponse() adds them to any other response object.
// JSON and HTML bodies at least this big are compressed when the client
// accepts it (the server turns this on per response; see Server's
// compression). Brotli at a low quality and gzip at level 5 compress well
// at a small CPU cost, since this runs on every such response.
const BROTLI_QUALITY = 4
const GZIP_LEVEL = 5

// Adds a request header to Vary, next to those the app has set: a cache that
// only hears about the encoding would give one visitor another's answer.
export function addVary(res, name) {
  const now = [].concat(res.getHeader?.('Vary') ?? []).join(', ').trim()
  const names = now.toLowerCase().split(',').map((n) => n.trim())
  if (names.includes('*') || names.includes(name.toLowerCase())) return
  res.setHeader('Vary', now ? `${now}, ${name}` : name)
}

// The encoding to send this response with: 'br' when the request accepts
// it, else 'gzip', else null. Null too when compression is off or the
// response is encoded already. Sets Vary, since the answer depends on
// Accept-Encoding.
export function responseEncoding(res) {
  if (!res.compressMinBytes || res.getHeader('Content-Encoding')) return null
  const accepted = String(res.req?.headers['accept-encoding'] ?? '')
  addVary(res, 'Accept-Encoding')
  if (/\bbr\b/.test(accepted)) return 'br'
  if (/\bgzip\b/.test(accepted)) return 'gzip'
  return null
}

// A compressing stream for a response sent in pieces (a streamed page).
// flushPiece() pushes out what was written so far, so each piece reaches
// the browser as it would uncompressed.
export function createResponseEncoder(encoding) {
  const encoder =
    encoding === 'br'
      ? zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY } })
      : zlib.createGzip({ level: GZIP_LEVEL })
  encoder.flushPiece = () =>
    encoding === 'br' ? encoder.flush(zlib.constants.BROTLI_OPERATION_FLUSH) : encoder.flush(zlib.constants.Z_SYNC_FLUSH)
  return encoder
}

// Bodies at least this big are compressed on libuv's thread pool, so one
// large response doesn't stall every other request on the event loop
// (1 MB of JSON takes several milliseconds). Smaller ones are compressed
// in place, where the trip to the pool would cost more than it saves.
export const OFF_THREAD_BYTES = 64 * 1024

const brotliOptions = (length) => ({
  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: length },
})
const brotliAsync = promisify(zlib.brotliCompress)
const gzipAsync = promisify(zlib.gzip)

// The encoding `text` is sent with (see responseEncoding), or null.
function encodingFor(res, text) {
  if (!res.compressMinBytes || text.length < res.compressMinBytes) return null
  return responseEncoding(res)
}

function compressSync(encoding, text) {
  return encoding === 'br' ? zlib.brotliCompressSync(text, brotliOptions(text.length)) : zlib.gzipSync(text, { level: GZIP_LEVEL })
}

function compressAsync(encoding, text) {
  return encoding === 'br' ? brotliAsync(text, brotliOptions(text.length)) : gzipAsync(text, { level: GZIP_LEVEL })
}

// Compressed copies of pages sent again and again (res.keepEncoded: a page
// from the page cache, or one that is the same for everybody), by the
// page's SHA-256 and the encoding, so each is compressed once. The least
// recently used go when they take more than ENCODED_BYTES.
const ENCODED_BYTES = 32 * 1024 * 1024
const encodedCopies = new Map()
let encodedBytes = 0

function encodedCopy(key) {
  const body = encodedCopies.get(key)
  if (body) {
    encodedCopies.delete(key)
    encodedCopies.set(key, body)
  }
  return body
}

function keepEncodedCopy(key, body) {
  if (encodedCopies.has(key) || body.length > ENCODED_BYTES / 8) return
  encodedCopies.set(key, body)
  encodedBytes += body.length
  for (const [oldest, bytes] of encodedCopies) {
    if (encodedBytes <= ENCODED_BYTES) break
    encodedCopies.delete(oldest)
    encodedBytes -= bytes.length
  }
}

// Sends `text` compressed with `encoding` through `end` (the response's
// own end, so TylixResponse.end doesn't compress it again). A big body on
// a real connection is compressed off the event loop: the response ends a
// little later, and res.compressing is true meanwhile (the server then
// counts it as sent). On a failure the text goes uncompressed.
function endCompressed(res, encoding, text, end, callbacks = []) {
  const finish = (body, used) => {
    res.compressing = false
    if (res.destroyed || res.headersSent) return
    if (used) {
      res.setHeader('Content-Encoding', used)
      res.setHeader('Content-Length', body.length)
    } else {
      res.setHeader('Content-Length', Buffer.byteLength(body))
    }
    end.call(res, res.req?.method === 'HEAD' ? undefined : body, ...callbacks)
  }
  const key = res.keepEncoded && res.pageDigest ? `${res.pageDigest}:${encoding}` : null
  const kept = key && encodedCopy(key)
  if (kept) {
    finish(kept, encoding)
    return res
  }
  if (text.length >= OFF_THREAD_BYTES && res instanceof TylixResponse) {
    res.compressing = true
    compressAsync(encoding, text).then(
      (body) => {
        if (key) keepEncodedCopy(key, body)
        finish(body, encoding)
      },
      () => finish(text, null),
    )
    return res
  }
  const body = compressSync(encoding, text)
  if (key) keepEncodedCopy(key, body)
  finish(body, encoding)
  return res
}

// Ends the response with `text`, compressed when the request accepts it
// and it is big enough, and its Content-Length.
function endText(res, text) {
  const encoding = encodingFor(res, text)
  if (encoding) return endCompressed(res, encoding, text, res.end)
  res.setHeader('Content-Length', Buffer.byteLength(text))
  res.end(text)
  return res
}

const DOWNLOAD_TYPES = {
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv; charset=utf-8',
  json: 'application/json',
  txt: 'text/plain; charset=utf-8',
  zip: 'application/zip',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  svg: 'image/svg+xml',
  html: 'text/html; charset=utf-8',
  ics: 'text/calendar; charset=utf-8',
}

// The pieces of a download from its first one on. Leaving early (the
// visitor went away) ends the source, e.g. a database cursor.
async function* piecesFrom(first, pieces) {
  try {
    for (let step = first; !step.done; step = await pieces.next()) yield typeof step.value === 'string' ? Buffer.from(step.value) : step.value
  } finally {
    await pieces.return?.()
  }
}

const helpers = {
  status(code) {
    this.statusCode = code
    return this
  },

  // Sent with a Content-Length, so Node needn't fall back to chunked
  // encoding.
  json(data) {
    const text = JSON.stringify(data)
    this.setHeader('Content-Type', 'application/json')
    if (text === undefined) {
      this.end()
      return this
    }
    return endText(this, text)
  },

  // An HTML document, compressed like res.json(). Keeps a Content-Type the
  // route set (text/html when none).
  html(text) {
    if (!this.getHeader('Content-Type')) this.setHeader('Content-Type', 'text/html')
    // TylixResponse.end compresses it and gives it its ETag.
    if (this instanceof TylixResponse) {
      this.end(String(text))
      return this
    }
    return endText(this, String(text))
  },

  send(data) {
    if (data === undefined) {
      this.end()
      return this
    }
    if (typeof data === 'string' || Buffer.isBuffer(data)) {
      this.end(data)
      return this
    }
    // Objects, numbers, booleans: send as JSON with the right Content-Type.
    return this.json(data)
  },

  // Set-Cookie can legitimately appear more than once (access + refresh
  // tokens in the same response), so this appends rather than overwrites.
  // Secure defaults to on for HTTPS requests and in production, and is
  // forced on for SameSite=None (browsers reject it otherwise). Pass
  // secure: false explicitly to opt out.
  cookie(name, value, options = {}) {
    const secureByDefault =
      Boolean(this.req && this.req.secure) || process.env.NODE_ENV === 'production' || options.sameSite === 'None'
    const serialized = serializeCookie(name, value, {
      ...options,
      secure: options.secure ?? secureByDefault,
    })
    const existing = this.getHeader('Set-Cookie')
    const cookies = existing ? (Array.isArray(existing) ? existing.slice() : [existing]) : []
    cookies.push(serialized)
    this.setHeader('Set-Cookie', cookies)
    return this
  },

  // Sends a file to download: bytes, a string, anything with an async
  // toBuffer() (a @tylix/pdf document, a @tylix/excel workbook), or a
  // stream or async iterable of bytes (xlsxStream()), sent as it comes.
  // The content type comes from the filename unless given.
  //   await res.download(createPdf(def), 'invoice.pdf')
  //   await res.download(workbook, 'orders.xlsx')
  //   await res.download(pdf, 'invoice.pdf', { inline: true })  // view in the browser
  //   await res.download(xlsxStream(rows), 'orders.xlsx')       // any number of rows
  async download(data, filename = 'download', options = {}) {
    let body = data
    if (body && typeof body.toBuffer === 'function') body = await body.toBuffer()
    if (typeof body === 'string') body = Buffer.from(body)
    else if (body instanceof ArrayBuffer) body = Buffer.from(body)
    else if (ArrayBuffer.isView(body) && !Buffer.isBuffer(body)) body = Buffer.from(body.buffer, body.byteOffset, body.byteLength)
    const pieces = !Buffer.isBuffer(body) && typeof body?.[Symbol.asyncIterator] === 'function' ? body[Symbol.asyncIterator]() : null
    if (!Buffer.isBuffer(body) && !pieces) throw new TypeError('res.download() needs bytes, a string, a stream or an object with toBuffer()')
    // The first piece before any header, so a stream that fails at once
    // gets the app's error page and not a broken file.
    const first = pieces && this.req?.method !== 'HEAD' ? await pieces.next() : null
    const name = String(filename).replace(/["\\\r\n]/g, '_')
    const ascii = name.replace(/[^\x20-\x7e]/g, '_')
    const type = options.type ?? DOWNLOAD_TYPES[name.split('.').pop().toLowerCase()] ?? 'application/octet-stream'
    this.setHeader('Content-Type', type)
    if (!pieces) this.setHeader('Content-Length', body.length)
    this.setHeader(
      'Content-Disposition',
      `${options.inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    )
    this.setHeader('X-Content-Type-Options', 'nosniff')
    if (!pieces) {
      this.end(this.req?.method === 'HEAD' ? undefined : body)
      return this
    }
    if (this.req?.method === 'HEAD') {
      await pieces.return?.()
      this.end()
      return this
    }
    try {
      await pipeline(Readable.from(piecesFrom(first, pieces), { objectMode: false }), this)
    } catch (error) {
      // The visitor cancelled the download: nothing to report. Any other
      // failure closed the connection, so the browser shows the download as
      // failed and doesn't keep half a file.
      if (error?.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error
    }
    return this
  },

  clearCookie(name, options = {}) {
    this.cookie(name, '', { ...options, maxAge: 0, expires: new Date(0) })
    return this
  },
}

const isHtml = (type) => /^text\/html\b/i.test(String(type ?? ''))

// If-None-Match against an ETag ("..." without W/): a list, or *.
function noneMatch(header, tag) {
  if (header.trim() === '*') return true
  return header.split(',').some((t) => t.trim().replace(/^W\//, '') === tag)
}

// A 200 HTML page sent in one piece gets a weak ETag from its contents
// (the first 16 hex digits of the SHA-256, before compression), the same on
// every server, so a browser that has it already gets a 304. True when the
// request's If-None-Match has it: the response is then a 304. Pages that
// must not be stored (Cache-Control: no-store, from the route or a rule)
// get none. contract/pages/README.md, "Page ETags".
function pageNotModified(res, chunk) {
  const method = res.req?.method
  if (res.statusCode !== 200 || (method !== 'GET' && method !== 'HEAD')) return false
  if (res.getHeader('ETag') || res.getHeader('Content-Encoding')) return false
  if (/\bno-store\b/i.test(String(res.ruleCache ?? res.getHeader('Cache-Control') ?? ''))) return false
  res.pageDigest = createHash('sha256').update(chunk).digest('hex')
  const tag = `"${res.pageDigest.slice(0, 16)}"`
  res.setHeader('ETag', `W/${tag}`)
  const header = res.req.headers['if-none-match']
  if (header === undefined || !noneMatch(String(header), tag)) return false
  if (res.compressMinBytes && chunk.length >= res.compressMinBytes) addVary(res, 'Accept-Encoding')
  res.statusCode = 304
  res.removeHeader('Content-Type')
  res.removeHeader('Content-Length')
  return true
}

// The response class the Tylix server creates its responses with. An HTML
// document ended in one piece (res.end(html), as pages, error pages and the
// maintenance page are sent) gets an ETag and is compressed like res.json(),
// as the Rust and Go servers do for every text/html response. A response
// written in pieces (a streamed page) has sent its headers by then and is left alone.
export class TylixResponse extends http.ServerResponse {
  end(chunk, ...rest) {
    if (
      (typeof chunk === 'string' || Buffer.isBuffer(chunk)) &&
      !this.headersSent &&
      // A static file (staticFiles.js in @tylix/cli) is compressed there,
      // or not at all.
      !this.getHeader('Content-Range') &&
      !this.getHeader('Accept-Ranges') &&
      isHtml(this.getHeader('Content-Type'))
    ) {
      if (pageNotModified(this, chunk)) return super.end(...rest.filter((arg) => typeof arg === 'function'))
      const encoding = encodingFor(this, chunk)
      if (encoding) {
        // A string's encoding argument doesn't apply to the compressed bytes.
        return endCompressed(this, encoding, chunk, super.end, rest.filter((arg) => typeof arg === 'function'))
      }
    }
    return super.end(chunk, ...rest)
  }
}
Object.assign(TylixResponse.prototype, helpers)

export function enhanceResponse(res) {
  if (res instanceof TylixResponse) return res
  for (const [name, fn] of Object.entries(helpers)) res[name] = fn.bind(res)
  return res
}
