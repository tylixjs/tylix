// Sends files from disk: public/, the package folders under /_tylix/ and
// a hosted frontend's build. The same rules as the Rust and Go servers
// (contract/http, the http.static.* cases):
//
// - A strong ETag from the contents, the same on every server: the first
//   16 hex digits of the SHA-256. The first 10 are the ?v= version pages
//   link stylesheets with (assetVersion.js), so a request whose v is the
//   file's version may be kept for a year.
// - If-None-Match (a list, W/ ignored, or *) answers 304.
// - One `bytes=` range (first-last, first-, -suffix; If-Range with the
//   ETag) answers 206, an unsatisfiable one 416. Several ranges, or a
//   malformed one, get the whole file.
// - Text files from compression.minBytes to 8 MiB are compressed when the
//   request accepts it, once per version of the file, off the main thread;
//   the copy is kept. Their ETag is then weak (W/"...") and Vary is set.
//   A Range request gets the file as it is.
// - Files up to 1 MiB are kept in memory (64 MiB in all, least recently
//   used first out); bigger ones stream from disk. A file is read again
//   when its size or modification time changes.
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { promisify } from 'node:util'
import zlib from 'node:zlib'
import { addVary } from '@tylix/core'

const KEEP_FILE_MAX = 1024 * 1024
const KEEP_TOTAL_MAX = 64 * 1024 * 1024
const COMPRESS_MAX = 8 * 1024 * 1024
const IMMUTABLE = 'public, max-age=31536000, immutable'
const COMPRESSIBLE = /^(text\/|application\/(javascript|json|xml|manifest\+json)\b|image\/svg\+xml\b)/

const brotli = promisify(zlib.brotliCompress)
const gzip = promisify(zlib.gzip)
const encoders = {
  br: (bytes) =>
    brotli(bytes, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: bytes.length } }),
  gzip: (bytes) => gzip(bytes, { level: 9 }),
}

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    fs.createReadStream(filePath)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject)
  })
}

// If-None-Match against the file's ETag (weak comparison).
function noneMatch(header, tag) {
  if (header.trim() === '*') return true
  return header.split(',').some((t) => t.trim().replace(/^W\//, '') === tag)
}

// The one range of a Range header: { start, end }, 'unsatisfiable', or
// null to send the whole file.
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim())
  if (!m || (m[1] === '' && m[2] === '')) return null
  if (m[1] === '') {
    const suffix = Number(m[2])
    if (suffix === 0 || size === 0) return 'unsatisfiable'
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(m[1])
  if (start >= size) return 'unsatisfiable'
  const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1)
  return end < start ? null : { start, end }
}

function queryParam(url, name) {
  const at = String(url).indexOf('?')
  if (at === -1) return null
  return new URLSearchParams(String(url).slice(at + 1)).get(name)
}

export function createStaticFiles() {
  // path -> { mtimeMs, size, hash, bytes, encoded: { br, gzip } }, in
  // least recently used order.
  const files = new Map()
  const reading = new Map()
  let kept = 0

  const weigh = (entry) => (entry.bytes?.length ?? 0) + (entry.encoded.br?.length ?? 0) + (entry.encoded.gzip?.length ?? 0)

  function keep(filePath, entry) {
    const old = files.get(filePath)
    if (old) kept -= weigh(old)
    files.delete(filePath)
    files.set(filePath, entry)
    kept += weigh(entry)
    // Over budget: the oldest files lose their bytes (their hash stays).
    for (const [other, e] of files) {
      if (kept <= KEEP_TOTAL_MAX || other === filePath) break
      kept -= weigh(e)
      e.bytes = null
      e.encoded = {}
    }
  }

  async function describe(filePath, stat) {
    const known = files.get(filePath)
    if (known && known.mtimeMs === stat.mtimeMs && known.size === stat.size) {
      files.delete(filePath)
      files.set(filePath, known) // most recently used
      return known
    }
    const key = `${filePath}\0${stat.mtimeMs}\0${stat.size}`
    let pending = reading.get(key)
    if (!pending) {
      pending = (async () => {
        let bytes = null
        let hash
        if (stat.size <= KEEP_FILE_MAX) {
          bytes = await fsp.readFile(filePath)
          hash = crypto.createHash('sha256').update(bytes).digest('hex')
        } else {
          hash = await hashFile(filePath)
        }
        const entry = { mtimeMs: stat.mtimeMs, size: bytes ? bytes.length : stat.size, hash, bytes, encoded: {}, encoding: {} }
        keep(filePath, entry)
        return entry
      })().finally(() => reading.delete(key))
      reading.set(key, pending)
    }
    return pending
  }

  async function encodedCopy(filePath, entry, encoding) {
    if (entry.encoded[encoding]) return entry.encoded[encoding]
    entry.encoding[encoding] ??= (async () => {
      const bytes = entry.bytes ?? (await fsp.readFile(filePath))
      const out = await encoders[encoding](bytes)
      entry.encoded[encoding] = out
      if (files.get(filePath) === entry) keep(filePath, entry)
      return out
    })().finally(() => {
      delete entry.encoding[encoding]
    })
    return entry.encoding[encoding]
  }

  // Sends the file at `filePath` (`stat` is its fs.Stats). `cacheControl`
  // is the Cache-Control for it (null: none); `versioned` lets a matching
  // ?v= make it immutable.
  async function send(req, res, filePath, stat, { contentType, cacheControl = null, versioned = false }) {
    const entry = await describe(filePath, stat)
    const size = entry.size
    const tag = `"${entry.hash.slice(0, 16)}"`
    const cache = versioned && cacheControl && queryParam(req.url, 'v') === entry.hash.slice(0, 10) ? IMMUTABLE : cacheControl
    const compressible =
      Boolean(res.compressMinBytes) && COMPRESSIBLE.test(contentType) && size >= res.compressMinBytes && size <= COMPRESS_MAX

    // A range applies to GET, and with If-Range only while the ETag holds.
    let range = null
    const rangeHeader = req.method === 'GET' ? req.headers.range : undefined
    if (rangeHeader && (req.headers['if-range'] === undefined || req.headers['if-range'] === tag)) {
      range = parseRange(rangeHeader, size)
    }
    const accepted = String(req.headers['accept-encoding'] ?? '')
    const encoding = compressible && !range ? (/\bbr\b/.test(accepted) ? 'br' : /\bgzip\b/.test(accepted) ? 'gzip' : null) : null
    const etag = encoding ? `W/${tag}` : tag

    if (range === 'unsatisfiable') {
      res.statusCode = 416
      res.setHeader('Content-Range', `bytes */${size}`)
      res.setHeader('Content-Length', 0)
      res.end()
      return
    }
    if (compressible) addVary(res, 'Accept-Encoding')
    if (cache) res.setHeader('Cache-Control', cache)
    res.setHeader('ETag', etag)

    const ifNoneMatch = req.headers['if-none-match']
    if (ifNoneMatch !== undefined && noneMatch(ifNoneMatch, tag)) {
      res.statusCode = 304
      res.end()
      return
    }

    res.setHeader('Content-Type', contentType)
    res.setHeader('Accept-Ranges', 'bytes')
    const head = req.method === 'HEAD'

    if (encoding) {
      const body = await encodedCopy(filePath, entry, encoding)
      res.statusCode = 200
      res.setHeader('Content-Encoding', encoding)
      res.setHeader('Content-Length', body.length)
      res.end(head ? undefined : body)
      return
    }

    const start = range ? range.start : 0
    const end = range ? range.end : size - 1
    res.statusCode = range ? 206 : 200
    if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`)
    res.setHeader('Content-Length', size === 0 ? 0 : end - start + 1)
    if (head || size === 0) {
      res.end()
      return
    }
    if (entry.bytes) {
      res.end(range ? entry.bytes.subarray(start, end + 1) : entry.bytes)
      return
    }
    // 256 KB reads (the default is 64 KB): a quarter of the trips to the
    // thread pool and of the socket writes.
    const stream = fs.createReadStream(filePath, { start, end, highWaterMark: 256 * 1024 })
    stream.on('error', () => res.destroy())
    res.on('close', () => stream.destroy())
    stream.pipe(res)
  }

  return { send }
}

// One per process: the cache is keyed by absolute path.
export const staticFiles = createStaticFiles()
