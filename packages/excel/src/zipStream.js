// A ZIP archive written as it goes: each entry is compressed while its
// data arrives and followed by its sizes (a data descriptor), so nothing
// but the list of entries stays in memory.

import { crcUpdate } from './zip.js'

const encoder = new TextEncoder()
const MAX = 0xffffffff
const CHUNK = 64 * 1024

const tooBig = () => new Error('This workbook is over 4 GB, the most an .xlsx file can hold here. Split it into several files.')

// Text or bytes in pieces of any size -> bytes in pieces of about 64 KB.
async function* batched(source) {
  let text = ''
  for await (const piece of source) {
    if (typeof piece !== 'string') {
      if (text) yield encoder.encode(text)
      text = ''
      yield piece
      continue
    }
    text += piece
    if (text.length >= CHUNK) {
      yield encoder.encode(text)
      text = ''
    }
  }
  if (text) yield encoder.encode(text)
}

function header(size, write) {
  const bytes = new Uint8Array(size)
  write(new DataView(bytes.buffer))
  return bytes
}

/** entries: (async) iterable of { name, data: iterable of text or bytes } -> zip bytes, in pieces. */
export async function* zipStream(entries, { date = new Date(), compress = true } = {}) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  const deflate = compress && typeof CompressionStream === 'function'
  const directory = []
  let offset = 0
  for await (const { name, data } of entries) {
    const file = { name: encoder.encode(name), offset, crc: 0xffffffff, size: 0, packed: 0 }
    const local = header(30, (v) => {
      v.setUint32(0, 0x04034b50, true)
      v.setUint16(4, 20, true)
      v.setUint16(6, 0x0808, true) // UTF-8 names, sizes after the data
      v.setUint16(8, deflate ? 8 : 0, true)
      v.setUint16(10, time, true)
      v.setUint16(12, day, true)
      v.setUint16(26, file.name.length, true)
    })
    yield local
    yield file.name
    const counted = (async function* () {
      for await (const bytes of batched(data)) {
        file.crc = crcUpdate(file.crc, bytes)
        file.size += bytes.length
        if (file.size > MAX) throw tooBig()
        yield bytes
      }
    })()
    for await (const bytes of deflate ? compressed(counted) : counted) {
      file.packed += bytes.length
      yield bytes
    }
    file.crc = (file.crc ^ 0xffffffff) >>> 0
    yield header(16, (v) => {
      v.setUint32(0, 0x08074b50, true)
      v.setUint32(4, file.crc, true)
      v.setUint32(8, file.packed, true)
      v.setUint32(12, file.size, true)
    })
    offset += 46 + file.name.length + file.packed
    if (offset > MAX) throw tooBig()
    directory.push(file)
  }
  const start = offset
  for (const file of directory) {
    yield header(46, (v) => {
      v.setUint32(0, 0x02014b50, true)
      v.setUint16(4, 20, true)
      v.setUint16(6, 20, true)
      v.setUint16(8, 0x0808, true)
      v.setUint16(10, deflate ? 8 : 0, true)
      v.setUint16(12, time, true)
      v.setUint16(14, day, true)
      v.setUint32(16, file.crc, true)
      v.setUint32(20, file.packed, true)
      v.setUint32(24, file.size, true)
      v.setUint16(28, file.name.length, true)
      v.setUint32(42, file.offset, true)
    })
    yield file.name
    offset += 46 + file.name.length
  }
  yield header(22, (v) => {
    v.setUint32(0, 0x06054b50, true)
    v.setUint16(8, directory.length, true)
    v.setUint16(10, directory.length, true)
    v.setUint32(12, offset - start, true)
    v.setUint32(16, start, true)
  })
}

// Compresses while reading: the writer waits when the reader is slow.
async function* compressed(source) {
  const stream = new CompressionStream('deflate-raw')
  const writer = stream.writable.getWriter()
  let failure
  const feeding = (async () => {
    try {
      for await (const bytes of source) {
        await writer.ready
        await writer.write(bytes)
      }
      await writer.close()
    } catch (error) {
      failure = error
      await writer.abort(error).catch(() => {})
    }
  })()
  const reader = stream.readable.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      yield value
    }
  } catch (error) {
    throw failure ?? error
  } finally {
    // The reader of the file went away: stop asking for rows.
    await reader.cancel().catch(() => {})
    await feeding
  }
  if (failure) throw failure
}
