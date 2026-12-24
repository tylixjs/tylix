// Reads existing PDFs far enough to copy their pages into a new document.
// Values come back as the writer takes them (writer/objects.js): names as
// '/Name', strings as HexString, references as SourceRef.
//
// The files can come from anybody: sizes, nesting and loops are bounded by the
// size of the file, and nothing that runs (JavaScript, launch actions) is
// copied.

import { hexString, num, raw } from '../writer/objects.js'
import { inflate } from '../util/deflate.js'
import { hex, latin1 } from '../util/bytes.js'

const MAX_DEPTH = 100
const MAX_PAGES = 100_000
// Steps through the page tree and the list of named places.
const MAX_STEPS = 2_000_000

const damaged = () => new Error('it is damaged')

export class SourceRef {
  constructor(id, gen) {
    this.id = id
    this.gen = gen
  }
}

export class SourceStream {
  constructor(dict, data) {
    this.dict = dict
    this.data = data
  }
}

// null: the end of the input.
class Keyword {
  constructor(text) {
    this.text = text
  }
}

const isSpace = (c) => c === 32 || c === 10 || c === 13 || c === 9 || c === 12 || c === 0
const isDelimiter = (c) => c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37

class Parser {
  // spend(n): told what the values take to keep, for data that was packed,
  // where a few bytes can stand for millions of them.
  constructor(bytes, at = 0, spend = null) {
    this.b = bytes
    this.at = at
    this.spend = spend
  }

  skip() {
    const { b } = this
    while (this.at < b.length) {
      if (isSpace(b[this.at])) this.at++
      else if (b[this.at] === 37) while (this.at < b.length && b[this.at] !== 10 && b[this.at] !== 13) this.at++
      else break
    }
  }

  word() {
    const start = this.at
    while (this.at < this.b.length && !isSpace(this.b[this.at]) && !isDelimiter(this.b[this.at])) this.at++
    return ascii(this.b, start, this.at)
  }

  // One object; a Keyword for anything else (obj, endobj, R...).
  value(depth = 0) {
    if (depth > MAX_DEPTH) throw new Error('its objects are nested too deeply')
    this.skip()
    const { b } = this
    const c = b[this.at]
    this.spend?.(1)
    if (c === undefined) return null
    if (c === 47) {
      this.at++
      return '/' + nameText(this.word())
    }
    if (c === 40) return this.literal()
    if (c === 60) {
      if (b[this.at + 1] === 60) return this.dictionary(depth)
      const end = b.indexOf(62, this.at)
      if (end < 0) {
        this.at = b.length
        throw new Error('a string has no end')
      }
      let text = ascii(b, this.at + 1, end).replace(/[^0-9a-f]/gi, '').toLowerCase()
      if (text.length % 2) text += '0'
      this.at = end + 1
      return hexString(text)
    }
    if (c === 91) {
      this.at++
      const out = []
      for (;;) {
        this.skip()
        if (this.at >= b.length) throw new Error('an array has no end')
        if (b[this.at] === 93) {
          this.at++
          return out
        }
        this.push(out, this.value(depth + 1))
      }
    }
    if (isDelimiter(c)) {
      this.at++
      return new Keyword(String.fromCharCode(c))
    }
    const word = this.word()
    if (/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(word)) {
      const n = Number(word)
      // As it was written, when the writer would round it.
      return Math.abs(Number(num(n)) - n) < 1e-9 ? n : raw(word)
    }
    if (word === 'true') return true
    if (word === 'false') return false
    if (word === 'null') return undefined
    return new Keyword(word)
  }

  // "12 0 R" is a reference: three words, known at the third.
  push(list, value) {
    if (value instanceof Keyword) {
      if (value.text !== 'R' || list.length < 2) return
      const gen = list.pop()
      const id = list.pop()
      list.push(new SourceRef(id, gen))
    } else list.push(value === undefined ? null : value)
  }

  dictionary(depth) {
    this.spend?.(4)
    this.at += 2
    const items = []
    for (;;) {
      this.skip()
      if (this.at >= this.b.length) throw new Error('a dictionary has no end')
      if (this.b[this.at] === 62 && this.b[this.at + 1] === 62) {
        this.at += 2
        break
      }
      this.push(items, this.value(depth + 1))
    }
    const out = Object.create(null)
    for (let i = 0; i + 1 < items.length; i += 2) if (typeof items[i] === 'string') out[items[i].slice(1)] = items[i + 1]
    return out
  }

  literal() {
    const { b } = this
    // Most have nothing in them to undo.
    let end = this.at + 1
    while (end < b.length && b[end] !== 41 && b[end] !== 40 && b[end] !== 92) end++
    if (b[end] === 41) {
      const text = b.subarray(this.at + 1, end)
      this.spend?.(text.length >> 3)
      this.at = end + 1
      return hexString(hex(text))
    }
    let out = new Uint8Array(64)
    let size = 0
    const push = (byte) => {
      if (size === out.length) {
        this.spend?.(size >> 3)
        const more = new Uint8Array(size * 2)
        more.set(out)
        out = more
      }
      out[size++] = byte
    }
    let depth = 1
    let p = this.at + 1
    for (; p < b.length; p++) {
      const c = b[p]
      if (c === 92) {
        const n = b[++p]
        if (n >= 48 && n <= 55) {
          let v = n - 48
          for (let k = 0; k < 2 && b[p + 1] >= 48 && b[p + 1] <= 55; k++) v = v * 8 + b[++p] - 48
          push(v & 255)
        } else if (n === 13) {
          if (b[p + 1] === 10) p++
        } else if (n !== 10) push(ESCAPES[n] ?? n)
        continue
      }
      if (c === 40) depth++
      else if (c === 41 && --depth === 0) break
      push(c)
    }
    this.at = p + 1
    if (depth) throw new Error('a string has no end')
    return hexString(hex(out.subarray(0, size)))
  }
}

const ESCAPES = { 110: 10, 114: 13, 116: 9, 98: 8, 102: 12 }

function ascii(b, from, to) {
  let s = ''
  for (let i = from; i < to; i += 8192) s += String.fromCharCode(...b.subarray(i, Math.min(to, i + 8192)))
  return s
}

const strict = new TextDecoder('utf-8', { fatal: true })
function nameText(word) {
  if (!/[#\x80-\xff]/.test(word)) return word
  const plain = word.replace(/#([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
  try {
    return strict.decode(latin1(plain))
  } catch {
    return plain
  }
}

// What is copied of a page.
export const PAGE_KEYS = ['MediaBox', 'CropBox', 'BleedBox', 'TrimBox', 'ArtBox', 'Rotate', 'UserUnit', 'Resources', 'Contents', 'Group', 'Annots']

export class PdfReader {
  static async open(bytes, name = 'The PDF') {
    const reader = new PdfReader(bytes)
    try {
      await reader.start()
      reader.pages = await reader.findPages()
    } catch (error) {
      throw new Error(`${name} can't be read: ${error.message}`)
    }
    return reader
  }

  constructor(bytes) {
    this.b = bytes
    this.offsets = new Map() // id -> { at } | { stream, index }
    this.objects = new Map()
    this.trailer = Object.create(null)
    // What the file may still ask for. An honest file stays far below these,
    // which grow with its size: they are for a small one made to be unpacked
    // into gigabytes, or whose objects overlap and are read again and again.
    const { length } = bytes
    this.left = {
      read: length * 5 + 2e6,
      unpacked: Math.max(64e6, length * 20),
      values: length * 2 + 4e6,
      objects: length / 10 + 1e6,
      steps: MAX_STEPS,
    }
  }

  // Throws when there is less left of something than this.
  spend(what, amount) {
    this.left[what] -= amount
    if (!(this.left[what] >= 0)) throw damaged()
  }

  async start() {
    const head = ascii(this.b, 0, Math.min(1024, this.b.length))
    if (!head.includes('%PDF-')) throw new Error('it is not a PDF file')
    // Offsets count from the header, which some files have text before.
    this.shift = head.indexOf('%PDF-')
    try {
      await this.readXrefs()
      if (!(await this.get(this.trailer.Root))?.Pages) throw new Error('no pages')
    } catch {
      this.scan()
    }
    if (this.trailer.Encrypt) throw new Error('it is encrypted. Save a copy without its password first')
    this.catalog = await this.get(this.trailer.Root)
    if (!this.catalog?.Pages) throw new Error('it has no pages')
  }

  async readXrefs() {
    const tail = ascii(this.b, Math.max(0, this.b.length - 2048), this.b.length)
    const found = /startxref\s+(\d+)(?![\s\S]*startxref)/.exec(tail)
    if (!found) throw new Error('no cross-reference table')
    const seen = new Set()
    const queue = [Number(found[1])]
    while (queue.length) {
      const at = queue.shift()
      if (seen.has(at) || !Number.isInteger(at)) continue
      seen.add(at)
      const trailer = await this.readXref(at + this.shift)
      for (const [key, value] of Object.entries(trailer)) this.trailer[key] ??= value
      if (trailer.XRefStm !== undefined) queue.push(trailer.XRefStm)
      if (trailer.Prev !== undefined) queue.push(trailer.Prev)
    }
  }

  async readXref(at) {
    const p = new Parser(this.b, at)
    p.skip()
    if (ascii(this.b, p.at, p.at + 4) !== 'xref') return this.readXrefStream(p.at)
    p.at += 4
    for (;;) {
      const first = p.value()
      if (first instanceof Keyword) {
        if (first.text !== 'trailer') throw new Error('a damaged cross-reference table')
        return p.value()
      }
      const count = p.value()
      if (!Number.isInteger(first) || !Number.isInteger(count)) throw new Error('a damaged cross-reference table')
      for (let i = 0; i < count; i++) {
        const offset = p.value()
        p.value()
        const kind = p.value()
        if (!(kind instanceof Keyword)) throw new Error('a damaged cross-reference table')
        if (kind.text === 'n' && offset > 0 && !this.offsets.has(first + i)) this.locate(first + i, { at: offset + this.shift })
      }
    }
  }

  // Notes where an object is.
  locate(id, entry) {
    this.spend('objects', 1)
    this.offsets.set(id, entry)
  }

  async readXrefStream(at) {
    const stream = this.objectAt(at)?.value
    if (!(stream instanceof SourceStream)) throw new Error('no cross-reference table')
    const data = await this.decode(stream)
    const widths = stream.dict.W
    if (!Array.isArray(widths) || widths.length < 3 || !widths.every((w) => Number.isInteger(w) && w >= 0 && w <= 8)) throw new Error('a damaged cross-reference table')
    const [w1, w2, w3] = widths
    if (!(w1 + w2 + w3)) throw new Error('a damaged cross-reference table')
    const index = stream.dict.Index ?? [0, stream.dict.Size]
    let p = 0
    const field = (width) => {
      let v = 0
      for (let i = 0; i < width; i++) v = v * 256 + data[p++]
      return v
    }
    for (let k = 0; k + 1 < index.length; k += 2) {
      for (let i = 0; i < index[k + 1] && p < data.length; i++) {
        const type = w1 ? field(w1) : 1
        const a = field(w2)
        const b = field(w3)
        const id = index[k] + i
        if (this.offsets.has(id)) continue
        if (type === 1) this.locate(id, { at: a + this.shift })
        else if (type === 2) this.locate(id, { stream: a, index: b })
      }
    }
    return stream.dict
  }

  // Finds the objects by looking for "12 0 obj", in a file whose table is
  // damaged.
  scan() {
    this.offsets.clear()
    this.objects.clear()
    const text = ascii(this.b, 0, this.b.length)
    const trailer = Object.create(null)
    for (const m of text.matchAll(/(?<![\d.])(\d{1,10})\s+\d{1,5}\s+obj\b/g)) this.offsets.set(Number(m[1]), { at: m.index })
    for (const m of text.matchAll(/\btrailer\b/g)) {
      try {
        Object.assign(trailer, this.read(m.index + 7, (p) => p.value()))
      } catch {
        // Not a trailer after all.
      }
    }
    this.streams = []
    this.loose = new Map() // what is in them, as far as they were needed
    for (const id of [...this.offsets.keys()]) {
      let value
      try {
        value = this.objectAt(this.offsets.get(id).at)?.value
      } catch {
        continue
      }
      const dict = value instanceof SourceStream ? value.dict : value
      if (dict?.Type === '/Catalog') trailer.Root = new SourceRef(id, 0)
      if (dict?.Type === '/XRef' && dict.Encrypt) trailer.Encrypt = dict.Encrypt
      if (dict?.Type === '/XRef' && dict.Root) trailer.Root ??= dict.Root
      if (dict?.Type === '/ObjStm') this.streams.push(id)
    }
    this.trailer = trailer
  }

  // The object written at a position: { id, value }.
  objectAt(at) {
    return this.read(at, (p) => this.parseObject(p))
  }

  // Reads from a position. Objects that overlap, in a file made to waste
  // time, are read again and again.
  read(at, parse) {
    if (this.left.read <= 0) throw damaged()
    const p = new Parser(this.b, at)
    try {
      return parse(p)
    } finally {
      this.left.read -= p.at - at
    }
  }

  parseObject(p) {
    const id = p.value()
    p.value()
    const word = p.value()
    if (!Number.isInteger(id) || !(word instanceof Keyword) || word.text !== 'obj') return null
    const value = p.value()
    if (value === null || typeof value !== 'object' || Object.getPrototypeOf(value) !== null) return { id, value }
    p.skip()
    if (ascii(this.b, p.at, p.at + 6) !== 'stream') return { id, value }
    let start = p.at + 6
    if (this.b[start] === 13) start++
    if (this.b[start] === 10) start++
    return { id, value: new SourceStream(value, this.streamData(start, value.Length)) }
  }

  streamData(start, length) {
    if (length instanceof SourceRef) {
      const entry = this.offsets.get(length.id)
      length = entry?.at === undefined ? undefined : this.objectAt(entry.at)?.value
    }
    const ends = (at) => /^\s*endstream/.test(ascii(this.b, at, Math.min(this.b.length, at + 20)))
    if (Number.isInteger(length) && length >= 0 && ends(start + length)) return this.b.subarray(start, start + length)
    // The length is wrong: up to the word itself.
    this.streamEnds ??= [...ascii(this.b, 0, this.b.length).matchAll(/endstream/g)].map((m) => m.index)
    let lo = 0
    let hi = this.streamEnds.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (this.streamEnds[mid] < start) lo = mid + 1
      else hi = mid
    }
    let end = this.streamEnds[lo]
    if (end === undefined) throw new Error('a stream has no end')
    if (this.b[end - 1] === 10) end--
    if (this.b[end - 1] === 13) end--
    return this.b.subarray(start, Math.max(start, end))
  }

  // The object behind a reference (or the value itself).
  async get(value, depth = 0) {
    if (!(value instanceof SourceRef)) return value
    if (depth > 20) return null
    const { id } = value
    if (!this.objects.has(id)) this.objects.set(id, await this.load(id))
    return this.get(this.objects.get(id), depth + 1)
  }

  async load(id) {
    const entry = this.offsets.get(id)
    if (!entry && this.streams) {
      while (!this.loose.has(id) && this.streams.length) {
        for (const [key, value] of await this.unpack(this.streams.shift())) if (!this.loose.has(key)) this.loose.set(key, value)
      }
      return this.loose.get(id) ?? null
    }
    if (!entry) return null
    if (entry.stream !== undefined) return (await this.unpack(entry.stream)).get(id) ?? null
    const found = this.objectAt(entry.at)
    if (!found || found.id !== id) throw new Error(`object ${id} isn't where the file says`)
    return found.value ?? null
  }

  // The objects packed into a stream: Map id -> value.
  async unpack(id) {
    this.packed ??= new Map()
    if (this.packed.has(id)) return this.packed.get(id)
    const out = new Map()
    this.packed.set(id, out)
    const entry = this.offsets.get(id)
    const stream = entry?.at === undefined ? null : this.objectAt(entry.at)?.value
    if (!(stream instanceof SourceStream)) return out
    const data = await this.decode(stream)
    const spend = (n) => this.spend('values', n)
    const head = new Parser(data, 0, spend)
    const first = await this.get(stream.dict.First)
    const count = await this.get(stream.dict.N)
    let read = 0
    for (let i = 0; i < count; i++) {
      const object = head.value()
      const offset = head.value()
      if (!Number.isInteger(object) || !Number.isInteger(offset)) break
      if (out.has(object)) continue
      const p = new Parser(data, first + offset, spend)
      const value = p.value()
      out.set(object, value === undefined ? null : value)
      // They overlap here too.
      read += p.at - first - offset
      if (read > data.length * 5 + 2e6) throw damaged()
    }
    return out
  }

  async decode({ dict, data }) {
    const filter = [].concat((await this.get(dict.Filter)) ?? [])
    const parms = [].concat((await this.get(dict.DecodeParms)) ?? [])
    if (!filter.length) return data
    if (filter.length > 1 || filter[0] !== '/FlateDecode') throw new Error(`it is packed with ${filter.join(', ')}, which isn't supported`)
    const out = await inflate(data, this.left.unpacked)
    this.spend('unpacked', out.length)
    const p = await this.get(parms[0])
    return p?.Predictor > 9 ? unpredict(out, p.Columns ?? 1, ((p.Colors ?? 1) * (p.BitsPerComponent ?? 8) + 7) >> 3) : out
  }

  // The pages, each with its own entries and those it inherits:
  // [{ id, dict }].
  async findPages() {
    const pages = []
    const seen = new Set()
    const walk = async (ref, inherited, depth) => {
      if (depth > MAX_DEPTH || pages.length > MAX_PAGES) throw new Error('its page tree is too deep')
      this.spend('steps', 1)
      if (ref instanceof SourceRef) {
        if (seen.has(ref.id)) return
        seen.add(ref.id)
      }
      const node = await this.get(ref)
      if (!node || typeof node !== 'object') return
      const own = { ...inherited }
      for (const key of ['Resources', 'MediaBox', 'CropBox', 'Rotate']) if (node[key] !== undefined) own[key] = node[key]
      const kids = await this.get(node.Kids)
      if (Array.isArray(kids)) for (const kid of kids) await walk(kid, own, depth + 1)
      else {
        for (const key of PAGE_KEYS) if (node[key] !== undefined) own[key] = node[key]
        pages.push({ id: ref instanceof SourceRef ? ref.id : null, dict: own })
      }
    }
    await walk(this.catalog.Pages, {}, 0)
    if (!pages.length) throw new Error('it has no pages')
    return pages
  }
}

function unpredict(data, columns, bpp) {
  const stride = columns * bpp
  if (!Number.isInteger(stride) || stride < 1 || bpp < 1) throw damaged()
  const rows = Math.floor(data.length / (stride + 1))
  const out = new Uint8Array(rows * stride)
  for (let y = 0; y < rows; y++) {
    const from = y * (stride + 1) + 1
    const row = y * stride
    const filter = data[from - 1]
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[row + x - bpp] : 0
      const b = y ? out[row - stride + x] : 0
      let add = 0
      if (filter === 1) add = a
      else if (filter === 2) add = b
      else if (filter === 3) add = (a + b) >> 1
      else if (filter === 4) {
        const c = y && x >= bpp ? out[row - stride + x - bpp] : 0
        const pa = Math.abs(b - c)
        const pb = Math.abs(a - c)
        const pc = Math.abs(a + b - 2 * c)
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      }
      out[row + x] = data[from + x] + add
    }
  }
  return out
}
