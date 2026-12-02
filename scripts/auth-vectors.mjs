// Writes contract/auth/vectors.json: values produced by the JS auth code
// that every other backend (the Rust one first) must reproduce or accept
// byte for byte. Switching an app's backend must never sign anyone out or
// lock anyone out, and these vectors are how that is proven in each
// backend's own unit tests.
//
//   node scripts/auth-vectors.mjs          rewrite the file
//   node scripts/auth-vectors.mjs --check  fail if the JS code no longer
//                                          accepts the committed vectors
//   cargo run -q --example emit_vectors --manifest-path crates/Cargo.toml \
//     | node scripts/auth-vectors.mjs --verify-rust
//                                          the other direction: what the
//                                          Rust crate makes, JS accepts
//
// Re-generating changes random salts, ids and token ids, so only do it
// when the contract itself changes (and say so in the commit).

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { scrypt as scryptCb } from 'node:crypto'
import { promisify } from 'node:util'
import { hashPassword, verifyPassword } from '../packages/auth/src/password/hashPassword.js'
import { createTokenSigner } from '../packages/auth/src/token/jwt.js'
import { createKeyring } from '../packages/auth/src/core/keys.js'
import { base64urlEncode, deriveKeyBytes, hmacSign } from '../packages/auth/src/core/crypto.js'

const scrypt = promisify(scryptCb)
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const out = path.join(root, 'contract', 'auth', 'vectors.json')
const hex = (bytes) => Buffer.from(bytes).toString('hex')

// Fixed, obviously fake secrets (48 characters, like `openssl rand -base64 36`).
const SECRET_A = 'tylix-contract-secret-A-0123456789abcdefghijklmn'
const SECRET_B = 'tylix-contract-secret-B-0123456789abcdefghijklmn'

async function generate() {
  const hkdf = []
  for (const [secret, info, length] of [
    [SECRET_A, 'tylix-auth:kid', 9],
    [SECRET_A, 'tylix-auth:hmac:jwt:access', 32],
    [SECRET_A, 'tylix-auth:hmac:jwt:email-verify', 32],
    [SECRET_A, 'tylix-auth:hmac:refresh', 32],
    [SECRET_B, 'tylix-auth:kid', 9],
  ]) {
    hkdf.push({ secret, info, length, salt: 'tylix-auth/v2', hex: hex(await deriveKeyBytes(secret, info, length)) })
  }

  const keyringA = createKeyring(SECRET_A)
  const keyringB = createKeyring(SECRET_B)
  const kids = [
    { secret: SECRET_A, kid: await keyringA.kid(0) },
    { secret: SECRET_B, kid: await keyringB.kid(0) },
  ]

  // Passwords. Current format: scrypt$N$r$p$<salt hex>$<key hex>, where the
  // salt passed to scrypt is the hex TEXT (its ASCII bytes), not the bytes
  // it encodes. Input is NFC-normalized first.
  const composed = 'café-pässword' // é and ä as single code points
  const decomposed = composed.normalize('NFD')
  const legacySalt = 'a1b2c3d4e5f60718'
  const legacyKey = hex(await scrypt('legacy-password', legacySalt, 64)) // Node defaults: N=16384 r=8 p=1
  const passwords = [
    { password: 'correct horse battery staple', hash: await hashPassword('correct horse battery staple'), valid: true },
    { password: decomposed, hash: await hashPassword(composed), valid: true, note: 'NFD input matches an NFC hash' },
    { password: 'wrong password', hash: await hashPassword('right password'), valid: false },
    { password: 'legacy-password', hash: `${legacySalt}:${legacyKey}`, valid: true, note: 'pre-2.0 "salt:key" format, Node default scrypt params' },
  ]

  // JWTs: HS256, typ "<type>+jwt", key per type from HKDF, kid in header.
  // Tokens expire in 10 years so backends can verify them without mocking
  // the clock; `payload` is what verification must return.
  const signerA = createTokenSigner({ secret: SECRET_A })
  const rotating = createTokenSigner({ secret: [SECRET_B, SECRET_A] })
  const TEN_YEARS = 10 * 365 * 24 * 3600
  const access = await signerA.sign({ sub: '42', sid: 'sess_1', email: 'ada@example.test' }, { type: 'access', expiresIn: TEN_YEARS })
  const verify = await signerA.sign({ userId: 7 }, { type: 'email-verify', expiresIn: TEN_YEARS })
  const rotated = await rotating.sign({ sub: '43' }, { type: 'access', expiresIn: TEN_YEARS })
  const [h, p, s] = access.split('.')
  const flipped = s[0] === 'A' ? `B${s.slice(1)}` : `A${s.slice(1)}`
  const noneHeader = base64urlEncode(JSON.stringify({ alg: 'none', typ: 'access+jwt' }))
  const decode = (t) => JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString('utf8'))
  const jwts = [
    { secrets: [SECRET_A], type: 'access', token: access, valid: true, payload: decode(access) },
    { secrets: [SECRET_A], type: 'email-verify', token: verify, valid: true, payload: decode(verify) },
    { secrets: [SECRET_A], type: 'access', token: verify, valid: false, error: 'Wrong token type' },
    { secrets: [SECRET_A], type: 'access', token: `${h}.${p}.${flipped}`, valid: false, error: 'Invalid signature' },
    { secrets: [SECRET_A], type: 'access', token: `${noneHeader}.${p}.`, valid: false, error: 'Unsupported algorithm' },
    { secrets: [SECRET_A, SECRET_B], type: 'access', token: rotated, valid: true, payload: decode(rotated), note: 'signed by the newer secret during rotation' },
    { secrets: [SECRET_B], type: 'access', token: access, valid: false, error: 'Unknown signing key' },
  ]

  // Refresh tokens: the cookie holds "<sessionId>.<secret>"; the database
  // holds base64url(HMAC-SHA256(key "refresh", "<sessionId>.<secret>")).
  const refreshId = 'rs_9f2c1a'
  const refreshValue = 'Zq3x-example-refresh-secret'
  const refresh = [
    {
      secret: SECRET_A,
      cookie: `${refreshId}.${refreshValue}`,
      storedHash: base64urlEncode(await hmacSign(await keyringA.hmac('refresh', 0), `${refreshId}.${refreshValue}`)),
    },
  ]

  return {
    about: 'Generated by scripts/auth-vectors.mjs from @tylix/auth. Every backend must pass these.',
    contractVersion: 1,
    cookies: {
      access: { name: 'tylix_access_token', path: '/', httpOnly: true, sameSite: 'Lax' },
      refresh: { name: 'tylix_refresh_token', path: '/api/auth', httpOnly: true, sameSite: 'Lax' },
    },
    hkdf,
    kids,
    passwords,
    jwts,
    refresh,
  }
}

async function check() {
  const v = JSON.parse(await fs.readFile(out, 'utf8'))
  const problems = []
  for (const c of v.passwords) {
    if ((await verifyPassword(c.password, c.hash)) !== c.valid) problems.push(`password ${JSON.stringify(c.password)}`)
  }
  for (const c of v.jwts) {
    const r = await createTokenSigner({ secret: c.secrets }).verify(c.token, { type: c.type })
    if (r.valid !== c.valid || (!c.valid && r.error !== c.error)) problems.push(`jwt (${c.error ?? c.note ?? c.type}): got ${r.valid} ${r.error ?? ''}`)
  }
  for (const c of v.hkdf) {
    if (hex(await deriveKeyBytes(c.secret, c.info, c.length)) !== c.hex) problems.push(`hkdf ${c.info}`)
  }
  for (const c of v.refresh) {
    const k = createKeyring(c.secret)
    if (base64urlEncode(await hmacSign(await k.hmac('refresh', 0), c.cookie)) !== c.storedHash) problems.push('refresh hash')
  }
  if (problems.length) {
    console.error(`✘ The JS auth code no longer matches contract/auth/vectors.json:\n  ${problems.join('\n  ')}`)
    process.exit(1)
  }
  console.log(`✔ contract/auth/vectors.json: ${v.passwords.length + v.jwts.length + v.hkdf.length + v.refresh.length} checks pass`)
}

// Hashes, tokens and refresh hashes made by crates/tylix-auth, read from
// stdin, must be accepted by the JS code.
async function verifyRust() {
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  const v = JSON.parse(input)
  const problems = []
  for (const c of v.passwords) {
    if (!(await verifyPassword(c.password, c.hash))) problems.push(`password ${JSON.stringify(c.password)} (${c.note ?? c.hash})`)
  }
  for (const c of v.tokens) {
    const r = await createTokenSigner({ secret: c.secrets }).verify(c.token, { type: c.type })
    if (!r.valid) problems.push(`${c.type} token: ${r.error}`)
    else if (c.sub && r.payload.sub !== c.sub) problems.push(`${c.type} token: sub ${r.payload.sub}`)
  }
  const k = createKeyring(v.refresh.secret)
  if (base64urlEncode(await hmacSign(await k.hmac('refresh', 0), v.refresh.cookie)) !== v.refresh.storedHash) problems.push('refresh hash')
  if (problems.length) {
    console.error(`✘ The JS auth code refuses what crates/tylix-auth made:\n  ${problems.join('\n  ')}`)
    process.exit(1)
  }
  console.log(`✔ JS accepts ${v.passwords.length} password hashes, ${v.tokens.length} tokens and a refresh hash made in Rust`)
}

if (process.argv.includes('--verify-rust')) {
  await verifyRust()
} else if (process.argv.includes('--check')) {
  await check()
} else {
  await fs.mkdir(path.dirname(out), { recursive: true })
  await fs.writeFile(out, JSON.stringify(await generate(), null, 2) + '\n')
  console.log(`✔ Wrote ${path.relative(root, out)}`)
  await check()
}
