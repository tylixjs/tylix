// QR codes for the browser, for the otpauth:// address an authenticator
// app scans. Text as UTF-8 bytes, error correction level M, up to 666
// bytes (versions 1 to 20 of ISO/IEC 18004).

// Per version: error correction bytes in each block, and how many blocks.
const EC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26]
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16]
const QUIET = 4

// The bytes a version holds, error correction included.
function totalBytes(version) {
  const alignments = Math.floor(version / 7) + 2
  let bits = (16 * version + 128) * version + 64
  if (version >= 2) bits -= (25 * alignments - 10) * alignments - 55
  if (version >= 7) bits -= 36
  return Math.floor(bits / 8)
}
const dataBytes = (version) => totalBytes(version) - EC_PER_BLOCK[version] * BLOCKS[version]

// Arithmetic in GF(2^8), modulo x^8 + x^4 + x^3 + x^2 + 1.
function multiply(a, b) {
  let product = 0
  for (let bit = 7; bit >= 0; bit--) {
    product = (product << 1) ^ ((product >>> 7) * 0x11d)
    product ^= ((b >>> bit) & 1) * a
  }
  return product
}

function reedSolomon(data, degree) {
  const divisor = new Array(degree).fill(0)
  divisor[degree - 1] = 1
  let root = 1
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      divisor[j] = multiply(divisor[j], root)
      if (j + 1 < degree) divisor[j] ^= divisor[j + 1]
    }
    root = multiply(root, 2)
  }
  const remainder = new Array(degree).fill(0)
  for (const byte of data) {
    const factor = byte ^ remainder.shift()
    remainder.push(0)
    divisor.forEach((d, i) => (remainder[i] ^= multiply(d, factor)))
  }
  return remainder
}

// The text as data bytes, split into blocks and interleaved with their
// error correction.
function codewords(text, version) {
  const bytes = new TextEncoder().encode(text)
  const bits = []
  const push = (value, length) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1)
  }
  push(0b0100, 4) // bytes
  push(bytes.length, version < 10 ? 8 : 16)
  for (const byte of bytes) push(byte, 8)
  const capacity = dataBytes(version) * 8
  push(0, Math.min(4, capacity - bits.length))
  push(0, (8 - (bits.length % 8)) % 8)
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) push(pad, 8)
  const data = []
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((byte, bit) => (byte << 1) | bit, 0))

  const count = BLOCKS[version]
  const short = Math.floor(data.length / count)
  const longer = data.length % count // the last ones hold one more byte
  const blocks = []
  for (let i = 0, at = 0; i < count; i++) {
    const block = data.slice(at, (at += short + (i >= count - longer ? 1 : 0)))
    blocks.push({ data: block, ec: reedSolomon(block, EC_PER_BLOCK[version]) })
  }
  const out = []
  for (let i = 0; i <= short; i++) for (const b of blocks) if (i < b.data.length) out.push(b.data[i])
  for (let i = 0; i < EC_PER_BLOCK[version]; i++) for (const b of blocks) out.push(b.ec[i])
  return out
}

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
]

function alignmentPositions(version) {
  if (version === 1) return []
  const count = Math.floor(version / 7) + 2
  const step = Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2
  const positions = [6]
  for (let at = version * 4 + 10; positions.length < count; at -= step) positions.splice(1, 0, at)
  return positions
}

// The patterns every code of this version has. `fixed` marks the squares
// that hold no data.
function frame(version) {
  const size = version * 4 + 17
  const dark = Array.from({ length: size }, () => new Array(size).fill(false))
  const fixed = Array.from({ length: size }, () => new Array(size).fill(false))
  const set = (x, y, on) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return
    dark[y][x] = Boolean(on)
    fixed[y][x] = true
  }
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0)
    set(i, 6, i % 2 === 0)
  }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const ring = Math.max(Math.abs(dx), Math.abs(dy))
        set(cx + dx, cy + dy, ring !== 2 && ring !== 4)
      }
    }
  }
  const positions = alignmentPositions(version)
  const last = positions.length - 1
  positions.forEach((cx, i) =>
    positions.forEach((cy, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
    }),
  )
  if (version >= 7) {
    let rest = version
    for (let i = 0; i < 12; i++) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25)
    const bits = (version << 12) | rest
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      set(a, b, (bits >>> i) & 1)
      set(b, a, (bits >>> i) & 1)
    }
  }
  return { size, dark, fixed, set }
}

function drawFormat({ size, set }, mask) {
  const data = mask // level M is 00
  let rest = data
  for (let i = 0; i < 10; i++) rest = (rest << 1) ^ ((rest >>> 9) * 0x537)
  const bits = ((data << 10) | rest) ^ 0x5412
  const bit = (i) => (bits >>> i) & 1
  for (let i = 0; i <= 5; i++) set(8, i, bit(i))
  set(8, 7, bit(6))
  set(8, 8, bit(7))
  set(7, 8, bit(8))
  for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i))
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i))
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i))
  set(8, size - 8, true)
}

function drawData({ size, dark, fixed }, bytes) {
  let i = 0
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let step = 0; step < size; step++) {
      for (const x of [right, right - 1]) {
        const y = (right + 1) & 2 ? step : size - 1 - step
        if (fixed[y][x] || i >= bytes.length * 8) continue
        dark[y][x] = Boolean((bytes[i >>> 3] >>> (7 - (i & 7))) & 1)
        i++
      }
    }
  }
}

// How hard a code is to read: long runs, blocks, shapes like the corner
// squares, and too much of one colour.
function penalty(dark) {
  const size = dark.length
  let score = 0
  const lines = [...dark, ...dark.map((_, x) => dark.map((row) => row[x]))].map((line) => line.map((d) => (d ? 1 : 0)).join(''))
  for (const line of lines) {
    for (const run of line.match(/0{5,}|1{5,}/g) ?? []) score += run.length - 2
    for (let at = 0; at <= size - 11; at++) if (['10111010000', '00001011101'].includes(line.slice(at, at + 11))) score += 40
  }
  let total = 0
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (dark[y][x]) total++
      if (y && x && dark[y][x] === dark[y - 1][x] && dark[y][x] === dark[y][x - 1] && dark[y][x] === dark[y - 1][x - 1]) score += 3
    }
  }
  return score + Math.floor(Math.abs((total * 20) / (size * size) - 10)) * 10
}

/** The squares of a QR code: rows of booleans, true for dark. */
export function qrMatrix(text) {
  const length = new TextEncoder().encode(text).length
  let version = 1
  while (version <= 20 && dataBytes(version) < length + (version < 10 ? 2 : 3)) version++
  if (version > 20) throw new RangeError('This text is too long for a QR code.')
  const bytes = codewords(text, version)
  let best
  for (let mask = 0; mask < MASKS.length; mask++) {
    const code = frame(version)
    drawFormat(code, mask)
    drawData(code, bytes)
    code.dark.forEach((row, y) => row.forEach((_, x) => (row[x] = code.fixed[y][x] ? row[x] : row[x] !== MASKS[mask](x, y))))
    const score = penalty(code.dark)
    if (!best || score < best.score) best = { score, dark: code.dark }
  }
  return best.dark
}

/**
 * A QR code to draw in a page:
 *
 *   <svg viewBox={`0 0 ${qr.size} ${qr.size}`}><path d={qr.path} /></svg>
 *
 * Black on white: many scanners can't read light on dark.
 */
export function qrCode(text) {
  const dark = qrMatrix(text)
  let path = ''
  dark.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (!row[x]) continue
      const from = x
      while (row[x + 1]) x++
      path += `M${from + QUIET} ${y + QUIET}h${x - from + 1}v1h${from - x - 1}z`
    }
  })
  return { size: dark.length + QUIET * 2, path }
}
