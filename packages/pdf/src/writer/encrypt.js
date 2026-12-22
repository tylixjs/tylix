// Encryption with AES-256 (PDF 2.0: security handler revision 6), through
// the platform's Web Crypto (Node, Deno, Bun, browsers over HTTPS).
//
// The file has one random key. It is stored twice: wrapped with the
// password that opens the file, and with the owner's, which also lifts
// the permissions.

import { concat, utf8 } from '../util/bytes.js'

// Bits of /P (ISO 32000-2, table 22), counted from 1.
const PERMISSIONS = {
  print: [3, 12],
  printLowRes: [3],
  modify: [4],
  copy: [5],
  annotate: [6],
  fillForms: [9],
  assemble: [11],
}

const subtle = () => {
  const s = globalThis.crypto?.subtle
  if (!s) throw new Error('Encrypting a PDF needs Web Crypto, which this page or runtime does not have (browsers offer it over HTTPS only)')
  return s
}
const random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n))
const digest = async (bits, data) => new Uint8Array(await subtle().digest(`SHA-${bits}`, data))

async function aesCbc(key, iv, data) {
  const k = await subtle().importKey('raw', key, 'AES-CBC', false, ['encrypt'])
  return new Uint8Array(await subtle().encrypt({ name: 'AES-CBC', iv }, k, data))
}

// Whole blocks without padding: Web Crypto adds a block of it, dropped here.
const aesBlocks = async (key, iv, data) => (await aesCbc(key, iv, data)).slice(0, data.length)

// Algorithm 2.B: the slow hash passwords are checked with.
async function hash(password, salt, userKey = new Uint8Array(0)) {
  let k = await digest(256, concat([password, salt, userKey]))
  for (let round = 0; ; round++) {
    const once = concat([password, k, userKey])
    const block = new Uint8Array(once.length * 64)
    for (let i = 0; i < 64; i++) block.set(once, i * once.length)
    const e = await aesBlocks(k.subarray(0, 16), k.subarray(16, 32), block)
    // The first 16 bytes as a number, modulo 3 (256 is 1 modulo 3).
    let sum = 0
    for (let i = 0; i < 16; i++) sum += e[i]
    k = await digest([256, 384, 512][sum % 3], e)
    if (round >= 63 && e[e.length - 1] <= round - 31) return k.slice(0, 32)
  }
}

const passwordBytes = (text) => utf8(String(text).normalize('NFKC')).slice(0, 127)

export function permissionBits(allow) {
  let p = 0xfffff0c0 | (1 << 9) // reserved bits, and text for screen readers
  const list = allow === undefined ? Object.keys(PERMISSIONS) : [].concat(allow)
  for (const name of list) {
    const bits = Object.hasOwn(PERMISSIONS, name) ? PERMISSIONS[name] : null
    if (!bits) throw new Error(`encrypt: unknown permission "${name}" (${Object.keys(PERMISSIONS).join(', ')})`)
    for (const bit of bits) p |= 1 << (bit - 1)
  }
  return p | 0
}

/**
 * options: { password, ownerPassword, allow }. Without a password anybody
 * can open the file, within the permissions. Returns { dict, bytes(data) }.
 */
export async function createEncryption({ password = '', ownerPassword, allow } = {}) {
  const permissions = permissionBits(allow)
  if (password === '' && allow === undefined) throw new Error('encrypt needs a password, or allow: what readers may do without one')
  const key = random(32)
  const user = passwordBytes(password ?? '')
  // Without an owner password nobody has one, rather than the user's being
  // enough to lift the permissions.
  const owner = ownerPassword == null || ownerPassword === '' ? random(32) : passwordBytes(ownerPassword)
  const zero = new Uint8Array(16)

  const userSalts = random(16)
  const U = concat([await hash(user, userSalts.subarray(0, 8)), userSalts])
  const UE = await aesBlocks(await hash(user, userSalts.subarray(8)), zero, key)
  const ownerSalts = random(16)
  const O = concat([await hash(owner, ownerSalts.subarray(0, 8), U), ownerSalts])
  const OE = await aesBlocks(await hash(owner, ownerSalts.subarray(8), U), zero, key)

  const perms = random(16)
  new DataView(perms.buffer).setInt32(0, permissions, true)
  perms.fill(0xff, 4, 8)
  perms.set(utf8('Tadb'), 8)
  const Perms = await aesBlocks(key, zero, perms)

  const cryptoKey = await subtle().importKey('raw', key, 'AES-CBC', false, ['encrypt'])
  return {
    fields: { O, U, OE, UE, Perms, P: permissions },
    async bytes(data) {
      const iv = random(16)
      return concat([iv, new Uint8Array(await subtle().encrypt({ name: 'AES-CBC', iv }, cryptoKey, data))])
    },
  }
}
