// zlib (RFC 1950) compression through the platform's CompressionStream,
// available in Node 18+, Deno, Bun and all current browsers. No
// dependencies and no node: imports, so the package runs anywhere.

import { concat } from './bytes.js'

const supported = typeof CompressionStream === 'function' && typeof DecompressionStream === 'function'

async function pipe(bytes, stream, max = Infinity) {
  const writer = stream.writable.getWriter()
  // Their failures reach the reader too; left unhandled they would crash
  // the process (damaged data in a PNG or an .xlsx).
  writer.write(bytes).catch(() => {})
  writer.close().catch(() => {})
  const chunks = []
  const reader = stream.readable.getReader()
  let size = 0
  for (;;) {
    let step
    try {
      step = await reader.read()
    } catch (err) {
      // Node's adapter throws a TypeError with no message; the reason is its cause.
      throw new Error(`The compressed data is damaged (${err?.cause?.message || err?.message || err?.code || 'unreadable'})`)
    }
    const { done, value } = step
    if (done) break
    size += value.length
    if (size > max) {
      reader.cancel().catch(() => {})
      throw new Error('The compressed data is damaged (it holds more than it should)')
    }
    chunks.push(value)
  }
  return concat(chunks)
}

export function canCompress() {
  return supported
}

export async function deflate(bytes) {
  return pipe(bytes, new CompressionStream('deflate'))
}

// max: fail rather than unpack more bytes than this.
export async function inflate(bytes, max) {
  if (!supported) throw new Error('This runtime has no DecompressionStream, which PNG images need.')
  return pipe(bytes, new DecompressionStream('deflate'), max)
}
