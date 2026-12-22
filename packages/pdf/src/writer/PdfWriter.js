// Collects indirect objects and streams, then writes a PDF 1.7 file
// with a classic cross-reference table.

import { ByteWriter, latin1, hex } from '../util/bytes.js'
import { canCompress, deflate } from '../util/deflate.js'
import { PdfRef, serialize, hexString, pdfDate, textString, HexString } from './objects.js'
import { createEncryption } from './encrypt.js'

const COMPRESS_AT_ONCE = 8

export class PdfWriter {
  constructor({ compress = true } = {}) {
    this.objects = [] // index = id - 1: { value } | { stream: { dict, data, compress } }
    this.compress = compress && canCompress()
  }

  alloc() {
    this.objects.push(null)
    return new PdfRef(this.objects.length)
  }

  set(ref, value) {
    this.objects[ref.id - 1] = { value }
    return ref
  }

  add(value) {
    return this.set(this.alloc(), value)
  }

  // data: Uint8Array or string (latin1). filtered: data is already
  // encoded (dict carries its /Filter), so it's written as is.
  setStream(ref, dict, data, { compress = true, filtered = false } = {}) {
    const bytes = typeof data === 'string' ? latin1(data) : data
    this.objects[ref.id - 1] = { stream: { dict: { ...dict }, data: bytes, compress: compress && !filtered } }
    return ref
  }

  addStream(dict, data, options) {
    return this.setStream(this.alloc(), dict, data, options)
  }

  // Encrypts every string and stream, and adds the dictionary that says how.
  async encrypt(options) {
    const encryption = await createEncryption(options)
    const seal = async (value) => {
      if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean' || value instanceof PdfRef) return value
      if (typeof value === 'string' && value.startsWith('/')) return value
      if (typeof value === 'string' || value instanceof HexString || value instanceof Date) return hexString(hex(await encryption.bytes(stringBytes(value))))
      if (Array.isArray(value)) return Promise.all(value.map(seal))
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) return value // raw()
      const entries = await Promise.all(Object.entries(value).map(async ([k, v]) => [k, await seal(v)]))
      return Object.fromEntries(entries)
    }
    for (const obj of this.objects) {
      if (!obj) continue
      if (obj.stream) {
        obj.stream.dict = await seal(obj.stream.dict)
        obj.stream.data = await encryption.bytes(obj.stream.data)
      } else obj.value = await seal(obj.value)
    }
    const { P, ...keys } = encryption.fields
    return this.add({
      Filter: '/Standard',
      V: 5,
      R: 6,
      Length: 256,
      P,
      ...Object.fromEntries(Object.entries(keys).map(([k, bytes]) => [k, hexString(hex(bytes))])),
      EncryptMetadata: true,
      CF: { StdCF: { Type: '/CryptFilter', CFM: '/AESV3', AuthEvent: '/DocOpen', Length: 32 } },
      StmF: '/StdCF',
      StrF: '/StdCF',
    })
  }

  async build({ root, info, documentId, encrypt }) {
    // Compress streams in parallel, a few at a time (each compressor takes
    // some 300 KB, and a report can have a thousand pages); keep the raw bytes when compression
    // doesn't help (tiny streams).
    if (this.compress) {
      const streams = this.objects.map((obj) => obj?.stream).filter((s) => s?.compress && s.data.length >= 64)
      let next = 0
      const work = async () => {
        while (next < streams.length) {
          const s = streams[next++]
          const packed = await deflate(s.data)
          if (packed.length < s.data.length) {
            s.data = packed
            s.dict.Filter = '/FlateDecode'
          }
        }
      }
      await Promise.all(Array.from({ length: COMPRESS_AT_ONCE }, work))
    }

    const encryptRef = encrypt ? await this.encrypt(encrypt) : undefined

    const out = new ByteWriter()
    out.write(encrypt ? '%PDF-2.0\n' : '%PDF-1.7\n')
    out.write(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a])) // binary marker
    const offsets = []
    this.objects.forEach((obj, i) => {
      offsets[i] = out.length
      out.write(`${i + 1} 0 obj\n`)
      if (!obj) out.write('null')
      else if (obj.stream) {
        const { dict, data } = obj.stream
        dict.Length = data.length
        out.write(serialize(dict))
        out.write('\nstream\n')
        out.write(data)
        out.write('\nendstream')
      } else out.write(serialize(obj.value))
      out.write('\nendobj\n')
    })

    const xref = out.length
    out.write(`xref\n0 ${this.objects.length + 1}\n0000000000 65535 f \n`)
    for (const offset of offsets) out.write(String(offset).padStart(10, '0') + ' 00000 n \n')

    const id = hexString(fileId(this.objects.length, documentId))
    out.write(
      'trailer\n' +
        serialize({ Size: this.objects.length + 1, Root: root, Info: info, ID: [id, id], Encrypt: encryptRef }) +
        `\nstartxref\n${xref}\n%%EOF\n`,
    )
    return out.bytes()
  }
}

// The bytes a string stands for in a file: what serialize() would write,
// without the parentheses, escapes and hex.
function stringBytes(value) {
  if (value instanceof HexString) return fromHex(value.hex)
  const written = textString(value instanceof Date ? pdfDate(value) : value)
  return written.startsWith('<') ? fromHex(written.slice(1, -1)) : latin1(String(value instanceof Date ? pdfDate(value) : value))
}

function fromHex(text) {
  const out = new Uint8Array(text.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(text.substr(i * 2, 2), 16)
  return out
}

// A stable-enough document id (doesn't need to be cryptographic). With
// info.id the same id every time, so the same description gives the same
// bytes (contract/documents); without it, a fresh one per document.
function fileId(count, documentId) {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  const seed = documentId !== undefined && documentId !== null ? `id:${documentId}` : `${count}:${Date.now()}:${Math.random()}`
  for (let i = 0; i < seed.length; i++) {
    h1 = Math.imul(h1 ^ seed.charCodeAt(i), 16777619) >>> 0
    h2 = Math.imul(h2 + seed.charCodeAt(i), 2246822507) >>> 0
  }
  const bytes = new Uint8Array(16)
  for (let i = 0; i < 16; i++) bytes[i] = ((i < 8 ? h1 : h2) >>> ((i % 4) * 8)) & 0xff ^ (i * 37)
  return hex(bytes)
}
