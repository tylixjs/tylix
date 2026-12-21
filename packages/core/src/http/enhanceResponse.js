import http from 'node:http'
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

// The encoding to send this response with: 'br' when the request accepts
// it, else 'gzip', else null. Null too when compression is off or the
// response is encoded already. Sets Vary, since the answer depends on
// Accept-Encoding.
export function responseEncoding(res) {
  if (!res.compressMinBytes || res.getHeader('Content-Encoding')) return null
  const accepted = String(res.req?.headers['accept-encoding'] ?? '')
  res.setHeader('Vary', 'Accept-Encoding')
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

function compress(res, text) {
  if (!res.compressMinBytes || text.length < res.compressMinBytes) return null
  const encoding = responseEncoding(res)
  if (encoding === 'br') {
    return {
      encoding,
      body: zlib.brotliCompressSync(text, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: text.length },
      }),
    }
  }
  if (encoding === 'gzip') return { encoding, body: zlib.gzipSync(text, { level: GZIP_LEVEL }) }
  return null
}

// Ends the response with `text`, compressed when compress() says so, and
// its Content-Length.
function endText(res, text) {
  const compressed = compress(res, text)
  if (compressed) {
    res.setHeader('Content-Encoding', compressed.encoding)
    res.setHeader('Content-Length', compressed.body.length)
    res.end(res.req?.method === 'HEAD' ? undefined : compressed.body)
    return res
  }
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

  // Sends a file to download: bytes, a string, or anything with an
  // async toBuffer() (a @tylix/pdf document, a @tylix/excel workbook).
  // The content type comes from the filename unless given.
  //   await res.download(createPdf(def), 'invoice.pdf')
  //   await res.download(workbook, 'orders.xlsx')
  //   await res.download(pdf, 'invoice.pdf', { inline: true })  // view in the browser
  async download(data, filename = 'download', options = {}) {
    let body = data
    if (body && typeof body.toBuffer === 'function') body = await body.toBuffer()
    if (typeof body === 'string') body = Buffer.from(body)
    else if (body instanceof ArrayBuffer) body = Buffer.from(body)
    else if (ArrayBuffer.isView(body) && !Buffer.isBuffer(body)) body = Buffer.from(body.buffer, body.byteOffset, body.byteLength)
    if (!Buffer.isBuffer(body)) throw new TypeError('res.download() needs bytes, a string or an object with toBuffer()')
    const name = String(filename).replace(/["\\\r\n]/g, '_')
    const ascii = name.replace(/[^\x20-\x7e]/g, '_')
    const type = options.type ?? DOWNLOAD_TYPES[name.split('.').pop().toLowerCase()] ?? 'application/octet-stream'
    this.setHeader('Content-Type', type)
    this.setHeader('Content-Length', body.length)
    this.setHeader(
      'Content-Disposition',
      `${options.inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    )
    this.setHeader('X-Content-Type-Options', 'nosniff')
    this.end(this.req?.method === 'HEAD' ? undefined : body)
    return this
  },

  clearCookie(name, options = {}) {
    this.cookie(name, '', { ...options, maxAge: 0, expires: new Date(0) })
    return this
  },
}

const isHtml = (type) => /^text\/html\b/i.test(String(type ?? ''))

// The response class the Tylix server creates its responses with. An HTML
// document ended in one piece (res.end(html), as pages, error pages and the
// maintenance page are sent) is compressed like res.json(), as the Rust
// and Go servers do for every text/html response. A response written in
// pieces (a streamed page) has sent its headers by then and is left alone.
export class TylixResponse extends http.ServerResponse {
  end(chunk, ...rest) {
    if (
      (typeof chunk === 'string' || Buffer.isBuffer(chunk)) &&
      !this.headersSent &&
      this.compressMinBytes &&
      // A static file (staticFiles.js in @tylix/cli) is compressed there,
      // or not at all.
      !this.getHeader('Content-Range') &&
      !this.getHeader('Accept-Ranges') &&
      chunk.length >= this.compressMinBytes &&
      isHtml(this.getHeader('Content-Type'))
    ) {
      const compressed = compress(this, chunk)
      if (compressed) {
        this.setHeader('Content-Encoding', compressed.encoding)
        this.setHeader('Content-Length', compressed.body.length)
        // A string's encoding argument doesn't apply to the compressed bytes.
        return super.end(compressed.body, ...rest.filter((arg) => typeof arg === 'function'))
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
