// File uploads (contract/http/uploads.md):
//
//   router.post('/api/covers', upload({ maxBytes: '2mb', types: ['image/*'] }), async (req, res) => {
//     const cover = req.file('cover')
//     if (!cover) return res.status(422).json({ errors: { cover: ['Choose a picture.'] } })
//     const { url } = await cover.store('covers')
//     res.status(201).json({ url })
//   })
//
// Files go to storage/tmp/ as they arrive and are deleted when the request
// is done; store() moves one to the app's storage. Text fields are in
// req.body, so validated(schema) can come after upload().
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { parseSize } from '@tylix/router/rules'
import { getStorage } from '../storage/index.js'
import { SNIFF_BYTES, extensionOf, fileType, typeAllowed } from './fileType.js'
import { InvalidFormData, MultipartSplitter, multipartBoundary } from './multipart.js'

// Shared across packages: the server leaves the body to this middleware,
// and the CLI lists the rules, without importing anything from here.
export const UPLOAD_MARK = Symbol.for('tylix.upload')

const MB = 1024 * 1024
const DEFAULT_MAX_BYTES = 10 * MB
const DEFAULT_MAX_FILES = 10
const LEFTOVER_MS = 24 * 60 * 60 * 1000

export function uploadRules({ maxBytes = DEFAULT_MAX_BYTES, maxFiles = DEFAULT_MAX_FILES, types = [] } = {}) {
  const bytes = parseSize(maxBytes)
  if (!bytes) throw new TypeError('upload({ maxBytes }) is a size ("2mb", "512kb") or a number of bytes.')
  if (!Number.isSafeInteger(maxFiles) || maxFiles < 1) throw new TypeError('upload({ maxFiles }) is a whole number from 1.')
  const list = [types].flat().map((type) => String(type).trim().toLowerCase())
  for (const type of list) if (!/^[^/\s]+\/[^/\s]+$/.test(type)) throw new TypeError(`upload({ types }): "${type}" isn't a type like "image/png" or "image/*".`)
  return { maxBytes: bytes, maxFiles, types: list }
}

// 2097152 -> "2 MB"; at most one decimal, rounded down.
export function sizeText(bytes) {
  const [unit, name] = bytes >= MB ? [MB, 'MB'] : bytes >= 1024 ? [1024, 'KB'] : [0, 'bytes']
  if (!unit) return `${bytes} ${name}`
  const tenths = Math.floor((bytes * 10) / unit)
  return `${Math.floor(tenths / 10)}${tenths % 10 ? `.${tenths % 10}` : ''} ${name}`
}

// The client's name for a file, to show: no folders, no control characters.
export function cleanName(name) {
  const last = String(name).split(/[/\\]/).pop()
  // eslint-disable-next-line no-control-regex
  return [...last.replace(/[\u0000-\u001f\u007f]/g, '')].slice(0, 255).join('')
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status })
}

export class UploadedFile {
  constructor(fields) {
    Object.assign(this, fields)
  }

  // Moves the file to the app's storage under a random name.
  async store(folder = '') {
    const key = `${folder ? `${folder}/` : ''}${crypto.randomBytes(16).toString('hex')}${extensionOf(this.type)}`
    const { url } = await getStorage().put(key, this.path, { type: this.type, sha256: this.sha256, size: this.size, move: true })
    return { key, url, size: this.size, type: this.type }
  }
}

let swept = false
async function tempFolder() {
  const dir = path.resolve('storage', 'tmp')
  await fs.mkdir(dir, { recursive: true })
  if (!swept) {
    swept = true
    // What a crash left behind.
    for (const name of await fs.readdir(dir).catch(() => [])) {
      if (!name.startsWith('upload-')) continue
      const file = path.join(dir, name)
      const stat = await fs.stat(file).catch(() => null)
      if (stat && Date.now() - stat.mtimeMs > LEFTOVER_MS) await fs.rm(file, { force: true }).catch(() => {})
    }
  }
  return dir
}

// One file on its way to disk. Its first bytes wait for its type.
class Incoming {
  constructor(part, rules) {
    this.field = part.name
    this.name = cleanName(part.filename)
    this.claimed = part.type
    this.rules = rules
    this.hash = crypto.createHash('sha256')
    this.size = 0
    this.head = []
    this.handle = null
    this.path = null
    this.error = null
  }

  get headSize() {
    return this.head.reduce((n, chunk) => n + chunk.length, 0)
  }

  async write(chunk) {
    this.size += chunk.length
    if (this.error) return
    if (!this.handle) {
      const missing = SNIFF_BYTES - this.headSize
      this.head.push(Buffer.from(chunk.subarray(0, missing)))
      if (this.headSize < SNIFF_BYTES) return
      await this.open()
      chunk = chunk.subarray(missing)
    }
    if (this.error || !chunk.length) return
    if (this.size > this.rules.maxBytes) return this.fail(this.tooBig())
    this.hash.update(chunk)
    await this.handle.write(chunk)
  }

  tooBig() {
    return `The file must be ${sizeText(this.rules.maxBytes)} or smaller.`
  }

  async open() {
    const head = Buffer.concat(this.head)
    this.head = []
    if (head.length > this.rules.maxBytes) return this.fail(this.tooBig())
    this.type = fileType(head, this.claimed)
    if (!typeAllowed(this.type, this.rules.types)) return this.fail("This type of file isn't allowed.")
    this.path = path.join(await tempFolder(), `upload-${crypto.randomBytes(16).toString('hex')}`)
    this.handle = await fs.open(this.path, 'wx', 0o600)
    this.hash.update(head)
    await this.handle.write(head)
  }

  async finish() {
    if (!this.error && !this.handle) await this.open()
    if (this.error) return
    this.sha256 = this.hash.digest('hex')
    await this.handle.close()
    this.handle = null
  }

  async fail(message) {
    this.error = message
    this.head = []
    await this.discard()
  }

  async discard() {
    await this.handle?.close().catch(() => {})
    this.handle = null
    if (this.path) await fs.rm(this.path, { force: true }).catch(() => {})
  }
}

// Reads the body: { files, fields, errors, dispose }. Everything written is
// deleted when it throws, or when dispose() is called.
export async function readUpload(req, rules, { maxFieldBytes = MB, bodyLimit, timeoutMs = 60_000 } = {}) {
  const limit = bodyLimit ?? rules.maxFiles * rules.maxBytes + maxFieldBytes
  if (Number(req.headers['content-length']) > limit) throw httpError(413, 'Request body too large')
  const splitter = new MultipartSplitter(multipartBoundary(req.headers['content-type']))
  const files = []
  const fields = {}
  const errors = {}
  const dispose = () => Promise.all(files.map((file) => fs.rm(file.path, { force: true }).catch(() => {})))
  const reject = (field, message) => {
    if (!Object.hasOwn(errors, field)) define(errors, field, [message])
  }
  let current = null // an Incoming, or { name, chunks } of a text field
  let count = 0
  let fieldBytes = 0
  let received = 0
  let nextWindow = MB

  // Every megabyte has timeoutMs to arrive.
  let timer
  let tooSlow
  const slow = new Promise((_, stop) => (tooSlow = () => stop(httpError(408, 'Request body took too long'))))
  slow.catch(() => {})
  const restart = () => {
    clearTimeout(timer)
    timer = setTimeout(tooSlow, timeoutMs)
  }

  // Not ended with the loop: that would close the connection before the
  // answer is sent.
  const chunks = req.iterator({ destroyOnReturn: false })
  try {
    restart()
    for (;;) {
      const { value: chunk, done } = await Promise.race([chunks.next(), slow])
      if (done) break
      received += chunk.length
      if (received > limit) throw httpError(413, 'Request body too large')
      if (received >= nextWindow) {
        nextWindow = received + MB
        restart()
      }
      for (const event of splitter.push(chunk)) {
        if (event.part) {
          if (event.part.filename === undefined) current = { name: event.part.name, chunks: [] }
          else current = new Incoming(event.part, rules)
        } else if (event.data) {
          if (current instanceof Incoming) await current.write(event.data)
          else {
            fieldBytes += event.data.length
            if (fieldBytes > maxFieldBytes) throw httpError(413, 'Request body too large')
            current.chunks.push(Buffer.from(event.data))
          }
        } else if (current instanceof Incoming) {
          // An input nobody chose a file for.
          if (current.name || current.size) {
            if (++count > rules.maxFiles) await current.fail(rules.maxFiles === 1 ? 'Only one file can be uploaded.' : `At most ${rules.maxFiles} files can be uploaded.`)
            await current.finish()
            if (current.error) reject(current.field, current.error)
            else {
              const { field, name, type, size, sha256 } = current
              files.push(new UploadedFile({ field, name, type, size, sha256, path: current.path }))
            }
          }
          current = null
        } else {
          define(fields, current.name, Buffer.concat(current.chunks).toString('utf8'))
          current = null
        }
      }
    }
    splitter.finish()
  } catch (err) {
    if (current instanceof Incoming) await current.discard()
    await dispose()
    if (err.code === 'ECONNRESET' || err.code === 'ERR_STREAM_PREMATURE_CLOSE') throw new InvalidFormData()
    throw err
  } finally {
    clearTimeout(timer)
  }
  return { files, fields, errors, dispose }
}

// Also for a field called "__proto__".
function define(target, name, value) {
  Object.defineProperty(target, name, { value, enumerable: true, configurable: true, writable: true })
}

/**
 * Route middleware that takes files: see the top of this file. Put guards
 * (requireAuth) before it, so nobody uploads before they are let in.
 */
export function upload(options) {
  const rules = uploadRules(options)
  const middleware = async (req, res, next) => {
    req.files = []
    req.file = (field) => req.files.find((file) => file.field === field) ?? null
    const source = req[UPLOAD_MARK]
    if (!source) return next()
    let result
    try {
      result = await readUpload(req, rules, source)
    } catch (err) {
      if (!err.status) throw err
      // The rest of the body may still be on the wire: the connection isn't
      // used again.
      return res.status(err.status).json({ error: err.message })
    }
    res.shouldKeepAlive = source.keepAlive
    try {
      if (Object.keys(result.errors).length) return res.status(422).json({ errors: result.errors })
      req.files = result.files
      req.body = result.fields
      return await next()
    } finally {
      await result.dispose()
    }
  }
  Object.defineProperty(middleware, UPLOAD_MARK, { value: rules })
  return middleware
}
