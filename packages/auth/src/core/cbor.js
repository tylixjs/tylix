// Reads the CBOR that WebAuthn uses (CTAP2's canonical form): definite
// lengths, no tags, no floats. Anything else throws, so nothing that isn't
// a passkey response gets further than this file.

const MAX_DEPTH = 6

/** Decodes the one item at `offset`: { value, end }. Maps become Map. */
export function decodeCbor(bytes, offset = 0, depth = 0) {
  if (depth > MAX_DEPTH) throw new TypeError('CBOR: too deep')
  const need = (n) => {
    if (offset + n > bytes.length) throw new TypeError('CBOR: cut short')
  }
  need(1)
  const first = bytes[offset++]
  const major = first >> 5
  const info = first & 31
  let length = info
  if (info >= 24) {
    const size = { 24: 1, 25: 2, 26: 4 }[info]
    if (!size) throw new TypeError('CBOR: unsupported length')
    need(size)
    length = 0
    for (let i = 0; i < size; i++) length = length * 256 + bytes[offset++]
  }
  switch (major) {
    case 0:
      return { value: length, end: offset }
    case 1:
      return { value: -1 - length, end: offset }
    case 2:
    case 3: {
      need(length)
      const slice = bytes.slice(offset, offset + length)
      return { value: major === 2 ? slice : new TextDecoder('utf-8', { fatal: true }).decode(slice), end: offset + length }
    }
    case 4: {
      const list = []
      for (let i = 0; i < length; i++) {
        const item = decodeCbor(bytes, offset, depth + 1)
        list.push(item.value)
        offset = item.end
      }
      return { value: list, end: offset }
    }
    case 5: {
      const map = new Map()
      for (let i = 0; i < length; i++) {
        const key = decodeCbor(bytes, offset, depth + 1)
        if (typeof key.value !== 'number' && typeof key.value !== 'string') throw new TypeError('CBOR: unsupported key')
        if (map.has(key.value)) throw new TypeError('CBOR: a key twice')
        const item = decodeCbor(bytes, key.end, depth + 1)
        map.set(key.value, item.value)
        offset = item.end
      }
      return { value: map, end: offset }
    }
    case 7:
      if (info === 20) return { value: false, end: offset }
      if (info === 21) return { value: true, end: offset }
      if (info === 22) return { value: null, end: offset }
  }
  throw new TypeError('CBOR: unsupported item')
}
