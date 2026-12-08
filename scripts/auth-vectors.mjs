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
//   (cd go && go run ./internal/cmd/auth-vectors) \
//     | node scripts/auth-vectors.mjs --verify-go
//                                          the other direction: what the
//                                          Rust crate or the Go package
//                                          makes, JS accepts
//
// Re-generating changes random salts, ids and token ids, so only do it
// when the contract itself changes (and say so in the commit).

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHmac as nodeHmac, scrypt as scryptCb } from 'node:crypto'
import { promisify } from 'node:util'
import { hashPassword, verifyPassword } from '../packages/auth/src/password/hashPassword.js'
import { createTokenSigner } from '../packages/auth/src/token/jwt.js'
import { createKeyring } from '../packages/auth/src/core/keys.js'
import { aesGcmEncrypt, base64urlEncode, deriveKeyBytes, hmacSign, sha256Hex } from '../packages/auth/src/core/crypto.js'
import { createSealer } from '../packages/auth/src/core/seal.js'
import { signToken } from '../packages/auth/src/token/signToken.js'
import { verifyAccessToken } from '../packages/auth/src/tylix/accessTokens.js'
import { base32Decode, base32Encode, generateTotp, totpUri, verifyTotp, verifyRecoveryCode } from '../packages/auth/src/mfa/totp.js'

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


  // Sealed values: v1.<kid>.<iv>.<ciphertext>, AES-256-GCM with key
  // "seal:<purpose>" and the purpose as additional data. `value` is what
  // unseal must return (null: refused).
  const sealerA = createSealer({ secret: SECRET_A })
  const state = { next: '/dashboard?tab=1', nonce: 'n-1', provider: 'github' }
  const sealedState = await sealerA.seal(state, { purpose: 'oauth-state' })
  const sealedSecret = await sealerA.seal('JBSWY3DPEHPK3PXP', { purpose: 'totp', expiresIn: TEN_YEARS })
  const sealedDefault = await sealerA.seal([1, 'two', { three: 3 }])
  const sealedRotated = await createSealer({ secret: [SECRET_B, SECRET_A] }).seal({ id: 9 }, { purpose: 'oauth-state' })
  const sealRaw = async (body, purpose) => {
    const iv = new Uint8Array(12).fill(7)
    const ciphertext = await aesGcmEncrypt(await keyringA.aes(`seal:${purpose}`, 0), iv, JSON.stringify(body), purpose)
    return `v1.${await keyringA.kid(0)}.${base64urlEncode(iv)}.${base64urlEncode(ciphertext)}`
  }
  const expiredSeal = await sealRaw({ v: 'too late', exp: 1 }, 'oauth-state')
  const flipLast = (t) => t.slice(0, -2) + (t.at(-2) === 'A' ? 'B' : 'A') + t.at(-1)
  const seals = [
    { secrets: [SECRET_A], purpose: 'oauth-state', sealed: sealedState, value: state },
    { secrets: [SECRET_A], purpose: 'totp', sealed: sealedSecret, value: 'JBSWY3DPEHPK3PXP', note: 'with an expiry' },
    { secrets: [SECRET_A], purpose: 'default', sealed: sealedDefault, value: [1, 'two', { three: 3 }], note: 'the default purpose' },
    { secrets: [SECRET_A, SECRET_B], purpose: 'oauth-state', sealed: sealedRotated, value: { id: 9 }, note: 'sealed by the newer secret during rotation' },
    { secrets: [SECRET_A], purpose: 'totp', sealed: sealedState, value: null, note: 'sealed for another purpose' },
    { secrets: [SECRET_A], purpose: 'oauth-state', sealed: flipLast(sealedState), value: null, note: 'ciphertext altered' },
    { secrets: [SECRET_B], purpose: 'oauth-state', sealed: sealedState, value: null, note: 'unknown key id' },
    { secrets: [SECRET_A], purpose: 'oauth-state', sealed: expiredSeal, value: null, note: 'expired' },
    { secrets: [SECRET_A], purpose: 'oauth-state', sealed: `v2${sealedState.slice(2)}`, value: null, note: 'unknown version' },
    { secrets: [SECRET_A], purpose: 'oauth-state', sealed: `${sealedState}.x`, value: null, note: 'five parts' },
  ]

  // Legacy two-part tokens: "<base64url payload>.<HMAC-SHA256 with the
  // secret itself>", accepted by verifyAccessToken as access tokens only.
  const legacyOk = signToken({ userId: 7, email: 'ada@example.test' }, SECRET_A, { expiresInSeconds: TEN_YEARS })
  const [lp, ls] = legacyOk.split('.')
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  const nonCanonical = ls.slice(0, -1) + B64[B64.indexOf(ls.at(-1)) ^ 1]
  const legacyTokens = [
    { secret: SECRET_A, token: legacyOk, valid: true, payload: decodeLegacy(legacyOk) },
    { secret: SECRET_B, token: legacyOk, valid: false, error: 'Invalid signature' },
    { secret: SECRET_A, token: signToken({ userId: 7 }, SECRET_A), valid: false, error: 'Token has no expiry' },
    { secret: SECRET_A, token: signToken({ userId: 7, purpose: 'verify-email' }, SECRET_A, { expiresInSeconds: TEN_YEARS }), valid: false, error: 'Wrong token type' },
    { secret: SECRET_A, token: signToken({ userId: 7, typ: 'refresh' }, SECRET_A, { expiresInSeconds: TEN_YEARS }), valid: false, error: 'Wrong token type' },
    { secret: SECRET_A, token: signToken({ userId: 7, exp: 1 }, SECRET_A), valid: false, error: 'Token expired' },
    { secret: SECRET_A, token: signToken({ userId: 7, exp: '9999999999' }, SECRET_A), valid: false, error: 'Token expired', note: 'exp must be a number' },
    { secret: SECRET_A, token: `${lp}.${nonCanonical}`, valid: false, error: 'Malformed token', note: 'same signature bytes, non-canonical text' },
    { secret: SECRET_A, token: `${lp}=.${ls}`, valid: false, error: 'Malformed token' },
    { secret: SECRET_A, token: `${base64urlEncode('[1]')}.${base64urlEncode(createHmac(SECRET_A, base64urlEncode('[1]')))}`, valid: false, error: 'Invalid payload' },
  ]

  // TOTP (RFC 6238). The first cases are the RFC's own test vectors.
  const rfcSeeds = {
    SHA1: base32Encode(Buffer.from('12345678901234567890')),
    SHA256: base32Encode(Buffer.from('12345678901234567890123456789012')),
    SHA512: base32Encode(Buffer.from('1234567890123456789012345678901234567890123456789012345678901234')),
  }
  const totp = []
  for (const seconds of [59, 1111111109, 1111111111, 1234567890, 2000000000, 20000000000]) {
    for (const [algorithm, secret] of Object.entries(rfcSeeds)) {
      const options = { time: seconds * 1000, digits: 8, period: 30, algorithm }
      totp.push({ secret, ...options, code: await generateTotp(secret, options) })
    }
  }
  const appSecret = base32Encode(Buffer.from('tylix-totp-secret-01'))
  const NOW = 1796184845123
  for (const [secret, time] of [[appSecret, NOW], [appSecret.toLowerCase().replace(/(.{4})/g, '$1 '), NOW], [appSecret, 0], [appSecret, NOW + 29_999]]) {
    totp.push({ secret, time, digits: 6, period: 30, algorithm: 'SHA1', code: await generateTotp(secret, { time }) })
  }
  totp.push({ secret: appSecret, time: NOW, digits: 6, period: 60, algorithm: 'SHA1', code: await generateTotp(appSecret, { time: NOW, period: 60 }) })

  const step = Math.floor(NOW / 1000 / 30)
  const codeAt = (s) => generateTotp(appSecret, { time: s * 30 * 1000 })
  const now0 = await codeAt(step)
  const back1 = await codeAt(step - 1)
  const back2 = await codeAt(step - 2)
  const verifyCases = [
    { code: now0, note: 'current period' },
    { code: back1, note: 'one period back (default window 1)' },
    { code: await codeAt(step + 1), note: 'one period ahead' },
    { code: back2, note: 'two periods back' },
    { code: back1, window: 0, note: 'window 0: the current period only' },
    { code: back2, window: 2 },
    { code: `${now0.slice(0, 3)} ${now0.slice(3)}`, note: 'spaces are ignored' },
    { code: ` ${now0} `, note: 'JS \\s includes no-break space' },
    { code: now0, lastUsedStep: step, note: 'replay of the current step' },
    { code: now0, lastUsedStep: step - 1 },
    { code: back1, lastUsedStep: step - 1, note: 'replay of an earlier step' },
    { code: now0.slice(1), note: 'too short' },
    { code: `${now0}0`, note: 'too long' },
    { code: `${now0.slice(0, 5)}x` },
    { code: '٠١٢٣٤٥', note: 'non-ASCII digits are not digits' },
    { code: '', note: 'empty' },
    { code: now0, secret: 'not base32!', note: 'secret that is not base32' },
    { code: now0, secret: appSecret.toLowerCase(), note: 'lowercase secret' },
  ]
  const totpVerify = []
  for (const c of verifyCases) {
    const secret = c.secret ?? appSecret
    const options = { time: NOW, ...(c.window != null && { window: c.window }), ...(c.lastUsedStep != null && { lastUsedStep: c.lastUsedStep }) }
    const result = await verifyTotp(c.code, secret, options)
    totpVerify.push({ code: c.code, secret, time: NOW, window: c.window ?? 1, lastUsedStep: c.lastUsedStep ?? null, result: { valid: result.valid, step: result.step, replay: result.replay === true }, ...(c.note && { note: c.note }) })
  }

  const base32 = []
  for (const hexBytes of ['', '66', '666f', '666f6f', '666f6f62', '666f6f6261', '666f6f626172', 'ffffffffff00']) {
    base32.push({ hex: hexBytes, base32: base32Encode(Buffer.from(hexBytes, 'hex')) })
  }
  const base32Decoding = []
  for (const text of ['MZXW6YTBOI', 'mzxw 6ytb oi', 'MZXW6YTBOI======', 'MZXW-6YTB-OI', 'MZXW6YTBOJ', 'MZXW1', 'MZXW YTBOI', 'ÀB']) {
    let hexOut = null
    try {
      hexOut = hex(base32Decode(text))
    } catch {}
    base32Decoding.push({ text, hex: hexOut })
  }

  const totpUris = []
  for (const input of [
    { secret: appSecret, issuer: 'Acme', account: 'ada@example.test' },
    { secret: appSecret, issuer: 'Acme & Co (EU)', account: 'Ada Lovelace+1@example.test', digits: 8, period: 60, algorithm: 'SHA256' },
    { secret: appSecret, issuer: "it's ~*.-_!", account: 'zoë/ü?#=' },
  ]) {
    totpUris.push({ ...input, uri: totpUri(input) })
  }

  // Recovery codes: the database keeps sha256Hex("tylix-recovery:" +
  // the code in upper case without dashes or spaces).
  const recoveryList = ['ABCDE-FGHJK', '23456-789AB', 'MNPQR-STUVW', 'ABCSS-23456']
  const recoveryHashes = await Promise.all(recoveryList.map((c) => sha256Hex(`tylix-recovery:${c.replace('-', '')}`)))
  const recovery = []
  for (const code of ['ABCDE-FGHJK', 'abcde fghjk', '23456789ab', 'MNPQR–STUVW', 'mnpqr-stuvw ', 'ABCDE-FGHJ', 'ABCDE-FGHJKL', 'ZZZZZ-ZZZZZ', 'ẞ', 'abcß-23456']) {
    recovery.push({ code, hashes: recoveryHashes, index: await verifyRecoveryCode(code, recoveryHashes) })
  }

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
    seals,
    legacyTokens,
    totp,
    totpVerify,
    base32,
    base32Decoding,
    totpUris,
    recovery,
  }
}

function decodeLegacy(token) {
  return JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'))
}

function createHmac(secret, text) {
  return nodeHmac('sha256', secret).update(text).digest()
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

async function check() {
  const v = JSON.parse(await fs.readFile(out, 'utf8'))
  const problems = []
  let checks = 0
  const expect = (ok, label) => {
    checks++
    if (!ok) problems.push(label)
  }
  for (const c of v.passwords) {
    expect((await verifyPassword(c.password, c.hash)) === c.valid, `password ${JSON.stringify(c.password)}`)
  }
  for (const c of v.jwts) {
    const r = await createTokenSigner({ secret: c.secrets }).verify(c.token, { type: c.type })
    expect(r.valid === c.valid && (c.valid || r.error === c.error), `jwt (${c.error ?? c.note ?? c.type}): got ${r.valid} ${r.error ?? ''}`)
  }
  for (const c of v.hkdf) {
    expect(hex(await deriveKeyBytes(c.secret, c.info, c.length)) === c.hex, `hkdf ${c.info}`)
  }
  for (const c of v.refresh) {
    const k = createKeyring(c.secret)
    expect(base64urlEncode(await hmacSign(await k.hmac('refresh', 0), c.cookie)) === c.storedHash, 'refresh hash')
  }
  for (const c of v.seals ?? []) {
    const got = await createSealer({ secret: c.secrets }).unseal(c.sealed, { purpose: c.purpose })
    expect(same(got, c.value), `seal (${c.note ?? c.purpose}): got ${JSON.stringify(got)}`)
  }
  for (const c of v.legacyTokens ?? []) {
    const r = await verifyAccessToken(c.token, c.secret)
    expect(r.valid === c.valid && (c.valid ? same(r.payload, c.payload) : r.error === c.error), `legacy token (${c.note ?? c.error ?? 'valid'}): got ${r.valid} ${r.error ?? ''}`)
  }
  for (const c of v.totp ?? []) {
    const code = await generateTotp(c.secret, { time: c.time, digits: c.digits, period: c.period, algorithm: c.algorithm })
    expect(code === c.code, `totp ${c.algorithm} at ${c.time}: got ${code}`)
  }
  for (const c of v.totpVerify ?? []) {
    const r = await verifyTotp(c.code, c.secret, { time: c.time, window: c.window, lastUsedStep: c.lastUsedStep })
    expect(same({ valid: r.valid, step: r.step, replay: r.replay === true }, c.result), `totp verify (${c.note ?? c.code})`)
  }
  for (const c of v.base32 ?? []) {
    expect(base32Encode(Buffer.from(c.hex, 'hex')) === c.base32, `base32 ${c.hex}`)
  }
  for (const c of v.base32Decoding ?? []) {
    let got = null
    try {
      got = hex(base32Decode(c.text))
    } catch {}
    expect(got === c.hex, `base32 decode ${JSON.stringify(c.text)}`)
  }
  for (const c of v.totpUris ?? []) {
    expect(totpUri(c) === c.uri, `totp uri ${c.issuer}`)
  }
  for (const c of v.recovery ?? []) {
    expect((await verifyRecoveryCode(c.code, c.hashes)) === c.index, `recovery code ${JSON.stringify(c.code)}`)
  }
  // The RFC 6238 appendix B values, so a mistake in the generator itself
  // can't hide behind vectors that only agree with themselves.
  const rfc = { '59': '94287082', '1111111109': '07081804', '1111111111': '14050471', '1234567890': '89005924', '2000000000': '69279037', '20000000000': '65353130' }
  for (const c of (v.totp ?? []).filter((t) => t.algorithm === 'SHA1' && t.digits === 8)) {
    expect(rfc[c.time / 1000] === c.code, `RFC 6238 SHA1 at ${c.time / 1000}`)
  }
  if (problems.length) {
    console.error(`✘ The JS auth code no longer matches contract/auth/vectors.json:\n  ${problems.join('\n  ')}`)
    process.exit(1)
  }
  console.log(`✔ contract/auth/vectors.json: ${checks} checks pass`)
}

// What another backend's auth code made (a JSON document on stdin, see
// crates/tylix-auth/examples/emit_vectors.rs and go/internal/cmd/auth-vectors)
// must be accepted by the JS code. Sections other than passwords, tokens
// and refresh are optional, so a backend can add them as it gains them.
async function verifyEmitted(who) {
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  const v = JSON.parse(input)
  const problems = []
  const counts = []
  for (const c of v.passwords) {
    if (!(await verifyPassword(c.password, c.hash))) problems.push(`password ${JSON.stringify(c.password)} (${c.note ?? c.hash})`)
  }
  counts.push(`${v.passwords.length} password hashes`)
  for (const c of v.tokens) {
    const r = await createTokenSigner({ secret: c.secrets }).verify(c.token, { type: c.type })
    if (!r.valid) problems.push(`${c.type} token: ${r.error}`)
    else if (c.sub && r.payload.sub !== c.sub) problems.push(`${c.type} token: sub ${r.payload.sub}`)
  }
  counts.push(`${v.tokens.length} tokens`)
  const k = createKeyring(v.refresh.secret)
  if (base64urlEncode(await hmacSign(await k.hmac('refresh', 0), v.refresh.cookie)) !== v.refresh.storedHash) problems.push('refresh hash')
  counts.push('a refresh hash')
  if (v.seals) {
    for (const c of v.seals) {
      const got = await createSealer({ secret: c.secrets }).unseal(c.sealed, { purpose: c.purpose })
      if (!same(got, c.value)) problems.push(`sealed value (${c.purpose}): got ${JSON.stringify(got)}`)
    }
    counts.push(`${v.seals.length} sealed values`)
  }
  if (v.legacyTokens) {
    for (const c of v.legacyTokens) {
      const r = await verifyAccessToken(c.token, c.secret)
      if (!r.valid) problems.push(`legacy token: ${r.error}`)
      else if (!same(r.payload.userId, c.userId)) problems.push(`legacy token: userId ${r.payload.userId}`)
    }
    counts.push(`${v.legacyTokens.length} legacy token${v.legacyTokens.length === 1 ? '' : 's'}`)
  }
  if (v.totp) {
    for (const c of v.totp) {
      const code = await generateTotp(c.secret, { time: c.time, digits: c.digits, period: c.period, algorithm: c.algorithm })
      if (code !== c.code) problems.push(`TOTP ${c.algorithm} at ${c.time}: JS makes ${code}, ${who} made ${c.code}`)
    }
    counts.push(`${v.totp.length} TOTP codes`)
  }
  if (v.totpUris) {
    for (const c of v.totpUris) {
      if (totpUri(c) !== c.uri) problems.push(`otpauth URI: JS makes ${totpUri(c)}, ${who} made ${c.uri}`)
    }
    counts.push(`${v.totpUris.length} otpauth URIs`)
  }
  if (v.recovery) {
    const { codes, hashes } = v.recovery
    for (const [index, code] of codes.entries()) {
      if (!/^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{5}-[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{5}$/.test(code)) problems.push(`recovery code ${code}: wrong shape`)
      if ((await verifyRecoveryCode(code, hashes)) !== index) problems.push(`recovery code ${code}: not found at ${index}`)
    }
    counts.push(`${codes.length} recovery codes`)
  }
  if (problems.length) {
    console.error(`✘ The JS auth code refuses what the ${who} auth code made:\n  ${problems.join('\n  ')}`)
    process.exit(1)
  }
  console.log(`✔ JS accepts ${counts.join(', ')} made in ${who}`)
}

if (process.argv.includes('--verify-rust')) {
  await verifyEmitted('Rust')
} else if (process.argv.includes('--verify-go')) {
  await verifyEmitted('Go')
} else if (process.argv.includes('--check')) {
  await check()
} else {
  await fs.mkdir(path.dirname(out), { recursive: true })
  await fs.writeFile(out, JSON.stringify(await generate(), null, 2) + '\n')
  console.log(`✔ Wrote ${path.relative(root, out)}`)
  await check()
}
