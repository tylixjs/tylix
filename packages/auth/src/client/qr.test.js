import { test } from 'node:test'
import assert from 'node:assert/strict'
import { qrCode, qrMatrix } from './qr.js'

// Reads a code back: the format, the mask, then the bytes of the text.
function read(dark) {
  const size = dark.length
  const version = (size - 17) / 4
  const at = (x, y) => (dark[y][x] ? 1 : 0)
  let format = 0
  for (let i = 0; i <= 5; i++) format |= at(8, i) << i
  format |= (at(8, 7) << 6) | (at(8, 8) << 7) | (at(7, 8) << 8)
  for (let i = 9; i < 15; i++) format |= at(14 - i, 8) << i
  let copy = 0
  for (let i = 0; i < 8; i++) copy |= at(size - 1 - i, 8) << i
  for (let i = 8; i < 15; i++) copy |= at(8, size - 15 + i) << i
  return { version, format, copy }
}

// Level M with masks 0 to 7, from the standard's table of format bits.
const FORMATS = [0b101010000010010, 0b101000100100101, 0b101111001111100, 0b101101101001011, 0b100010111111001, 0b100000011001110, 0b100111110010111, 0b100101010100000]

test('a QR code has the size, corners and format bits of the standard', () => {
  // The longest text each version holds at level M, from its tables.
  for (const [version, longest] of [[1, 14], [2, 26], [6, 106], [7, 122], [9, 180], [10, 213], [14, 362], [20, 666]]) {
    const code = read(qrMatrix('x'.repeat(longest)))
    assert.equal(code.version, version, `${longest} bytes`)
    assert.ok(FORMATS.includes(code.format), code.format.toString(2))
    assert.equal(code.copy, code.format)
    if (longest < 666) assert.equal(read(qrMatrix('x'.repeat(longest + 1))).version, version + 1)
  }
  assert.throws(() => qrMatrix('x'.repeat(667)), /too long/)
})

test('version 7 and up say so next to two corners', () => {
  const dark = qrMatrix('x'.repeat(122))
  let bits = 0
  for (let i = 0; i < 18; i++) {
    const [a, b] = [dark.length - 11 + (i % 3), Math.floor(i / 3)]
    assert.equal(dark[b][a], dark[a][b])
    bits |= (dark[b][a] ? 1 : 0) << i
  }
  assert.equal(bits, 0b000111110010010100)
})

test('the drawing has the same squares, and a margin of four', () => {
  const text = 'otpauth://totp/Shop:ann%40example.com?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=Shop'
  const dark = qrMatrix(text)
  const { size, path } = qrCode(text)
  assert.equal(size, dark.length + 8)
  const drawn = dark.map((row) => row.map(() => false))
  for (const [, x, y, width] of path.matchAll(/M(\d+) (\d+)h(\d+)v1h-\3z/g)) for (let i = 0; i < width; i++) drawn[y - 4][x - 4 + i] = true
  assert.deepEqual(drawn, dark)
})
