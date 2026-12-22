import { base64urlDecode, base64urlEncode, fromUtf8, randomToken, sha256, sha256Hex, subtle, timingSafeEqual, utf8 } from '../core/crypto.js'
import { decodeCbor } from '../core/cbor.js'
import { serializeCookie, expireCookie } from '../http/cookies.js'
import { getCookie, isSecureRequest } from '../http/request.js'
import { isProduction } from '../core/keys.js'

// Passkeys (WebAuthn): signing in with a fingerprint, a face or a device's
// PIN instead of a password. The device keeps a private key made for this
// site and signs a challenge with it, so there is nothing to phish, reuse
// or leak: the server stores only the public key.
//
// ES256 and RS256, which is what every platform's passkeys use, verified
// with Web Crypto. Attestation (which make of authenticator it is) isn't
// asked for, as for any site that accepts everyone's devices.

const ES256 = -7
const RS256 = -257
const FLAG = { present: 0x01, verified: 0x04, backedUp: 0x10, credential: 0x40, extensions: 0x80 }

// Why a response was refused: a short code for the log. People get one
// message whatever the reason.
class Refused extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}
const refuse = (code) => {
  throw new Refused(code)
}

function bytesOf(value) {
  try {
    return base64urlDecode(value)
  } catch {
    return refuse('malformed')
  }
}

/** A COSE public key as stored -> what Web Crypto verifies with. */
async function importCoseKey(cose) {
  let key
  try {
    const { value, end } = decodeCbor(cose)
    if (!(value instanceof Map) || end !== cose.length) refuse('unsupported_key')
    key = value
  } catch {
    refuse('unsupported_key')
  }
  const alg = key.get(3)
  const isBytes = (v, length) => v instanceof Uint8Array && (length === undefined || v.length === length)
  try {
    if (key.get(1) === 2 && alg === ES256 && key.get(-1) === 1 && isBytes(key.get(-2), 32) && isBytes(key.get(-3), 32)) {
      const jwk = { kty: 'EC', crv: 'P-256', x: base64urlEncode(key.get(-2)), y: base64urlEncode(key.get(-3)) }
      return { alg, key: await subtle().importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']) }
    }
    // 2048 to 8192 bits.
    if (key.get(1) === 3 && alg === RS256 && isBytes(key.get(-1)) && key.get(-1).length >= 256 && key.get(-1).length <= 1024 && isBytes(key.get(-2))) {
      const jwk = { kty: 'RSA', n: base64urlEncode(key.get(-1)), e: base64urlEncode(key.get(-2)) }
      return { alg, key: await subtle().importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']) }
    }
  } catch {
    // Not a point on the curve, for example.
  }
  return refuse('unsupported_key')
}

// ECDSA signatures arrive as ASN.1 (SEQUENCE of two INTEGERs); Web Crypto
// wants the two numbers side by side, 32 bytes each.
function ecdsaRaw(der) {
  const integer = (at) => {
    const length = der[at + 1]
    if (der[at] !== 0x02 || !(length > 0) || length > 33 || at + 2 + length > der.length) refuse('bad_signature')
    let bytes = der.slice(at + 2, at + 2 + length)
    if (bytes[0] & 0x80 || (length > 1 && bytes[0] === 0 && !(bytes[1] & 0x80))) refuse('bad_signature')
    if (bytes[0] === 0) bytes = bytes.slice(1)
    if (bytes.length > 32) refuse('bad_signature')
    return { bytes, end: at + 2 + length }
  }
  if (der[0] !== 0x30 || der[1] !== der.length - 2) refuse('bad_signature')
  const r = integer(2)
  const s = integer(r.end)
  if (s.end !== der.length) refuse('bad_signature')
  const raw = new Uint8Array(64)
  raw.set(r.bytes, 32 - r.bytes.length)
  raw.set(s.bytes, 64 - s.bytes.length)
  return raw
}

function checkClientData(encoded, type, { challenge, origins }) {
  const bytes = bytesOf(encoded)
  let data
  try {
    data = JSON.parse(fromUtf8(bytes))
  } catch {
    refuse('malformed')
  }
  if (data === null || typeof data !== 'object' || data.type !== type) refuse('wrong_type')
  if (typeof data.challenge !== 'string' || !timingSafeEqual(data.challenge, challenge)) refuse('challenge_mismatch')
  // crossOrigin: the page that asked was in another site's frame.
  if (!origins.includes(data.origin) || data.crossOrigin === true) refuse('origin_mismatch')
  return bytes
}

async function checkAuthenticatorData(data, { rpId, requireUserVerification = true }) {
  if (data.length < 37) refuse('malformed')
  if (!timingSafeEqual(data.slice(0, 32), await sha256(rpId))) refuse('rp_mismatch')
  const flags = data[32]
  if (!(flags & FLAG.present)) refuse('user_not_present')
  if (requireUserVerification && !(flags & FLAG.verified)) refuse('user_not_verified')
  const signCount = data[33] * 0x1000000 + (data[34] << 16) + (data[35] << 8) + data[36]
  return { flags, signCount }
}

const KNOWN_TRANSPORTS = ['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb']

async function checked(work) {
  try {
    return { ok: true, ...(await work()) }
  } catch (error) {
    if (error instanceof Refused) return { ok: false, error: error.code }
    throw error
  }
}

/**
 * Checks what navigator.credentials.create() answered (its toJSON()).
 * Resolves { ok: true, credential } or { ok: false, error }.
 */
export function verifyPasskeyRegistration(response, expected) {
  return checked(async () => {
    const r = response?.response
    if (response?.type !== 'public-key' || typeof response.id !== 'string' || !r) refuse('malformed')
    checkClientData(r.clientDataJSON, 'webauthn.create', expected)
    let attestation
    try {
      const bytes = bytesOf(r.attestationObject)
      const { value, end } = decodeCbor(bytes)
      if (end !== bytes.length) refuse('malformed')
      attestation = value
    } catch {
      refuse('malformed')
    }
    const data = attestation instanceof Map ? attestation.get('authData') : null
    if (!(data instanceof Uint8Array)) refuse('malformed')
    const { flags, signCount } = await checkAuthenticatorData(data, expected)
    // aaguid (16), the credential id's length (2), the id, the public key.
    if (!(flags & FLAG.credential) || data.length < 55) refuse('malformed')
    const idLength = data[53] * 256 + data[54]
    if (idLength === 0 || idLength > 1023 || 55 + idLength >= data.length) refuse('malformed')
    const id = base64urlEncode(data.slice(55, 55 + idLength))
    if (id !== response.id) refuse('malformed')
    let end
    try {
      end = decodeCbor(data, 55 + idLength).end
    } catch {
      refuse('malformed')
    }
    if (end !== data.length && !(flags & FLAG.extensions)) refuse('malformed')
    const publicKey = data.slice(55 + idLength, end)
    await importCoseKey(publicKey)
    const transports = Array.isArray(r.transports) ? KNOWN_TRANSPORTS.filter((t) => r.transports.includes(t)) : []
    return { credential: { id, publicKey: base64urlEncode(publicKey), signCount, transports, backedUp: Boolean(flags & FLAG.backedUp) } }
  })
}

/**
 * Checks what navigator.credentials.get() answered against the stored
 * credential. Resolves { ok: true, signCount, backedUp } (store the new
 * signCount) or { ok: false, error }.
 */
export function verifyPasskeyLogin(response, { publicKey, signCount = 0, ...expected }) {
  return checked(async () => {
    const r = response?.response
    if (response?.type !== 'public-key' || !r) refuse('malformed')
    const clientData = checkClientData(r.clientDataJSON, 'webauthn.get', expected)
    const data = bytesOf(r.authenticatorData)
    const result = await checkAuthenticatorData(data, expected)
    const { alg, key } = await importCoseKey(bytesOf(publicKey))
    const signature = bytesOf(r.signature)
    const hash = await sha256(clientData)
    const signed = new Uint8Array(data.length + hash.length)
    signed.set(data)
    signed.set(hash, data.length)
    const valid =
      alg === ES256
        ? await subtle().verify({ name: 'ECDSA', hash: 'SHA-256' }, key, ecdsaRaw(signature), signed)
        : await subtle().verify('RSASSA-PKCS1-v1_5', key, signature, signed)
    if (!valid) refuse('bad_signature')
    // Devices that count their signatures never repeat a number; two that
    // do share one key, so one is a copy. Synced passkeys always say 0.
    if ((result.signCount > 0 || signCount > 0) && result.signCount <= signCount) refuse('counter')
    return { signCount: result.signCount, backedUp: Boolean(result.flags & FLAG.backedUp) }
  })
}

const COOKIE = 'auth.passkey'
const TTL_SECONDS = 300

/**
 * The two passkey flows. Each has a start (options for the browser and a
 * sealed cookie with the challenge) and a finish.
 *
 *   sealer    auth.sealer
 *   rpId      the site's host name ("example.com"). Passkeys work on it and
 *             its subdomains, and stop working if it changes.
 *   rpName    what the device shows
 *   origins   where the pages are served (["https://example.com"])
 *   store     a counter store: makes each challenge work once
 */
export function createPasskeys({ sealer, rpId, rpName = rpId, origins, store, trustProxy = false } = {}) {
  if (!sealer) throw new TypeError('createPasskeys needs a sealer (use auth.sealer).')
  if (!rpId || !origins?.length) throw new TypeError('createPasskeys needs rpId and origins.')

  const cookieFor = (request) => {
    const secure = isProduction() || (request ? isSecureRequest(request, { trustProxy }) : false)
    return { name: secure ? `__Host-${COOKIE}` : COOKIE, options: { secure, httpOnly: true, sameSite: 'lax', path: '/' } }
  }

  async function remember(request, kind, userId) {
    const challenge = randomToken(32)
    const { name, options } = cookieFor(request)
    const sealed = await sealer.seal({ c: challenge, k: kind, u: userId ?? null }, { purpose: 'passkey', expiresIn: TTL_SECONDS })
    return { challenge, cookies: [serializeCookie(name, sealed, { ...options, maxAge: TTL_SECONDS })] }
  }

  // The challenge this browser was given, once.
  async function recall(request, kind, userId) {
    const { name, options } = cookieFor(request)
    const cookies = [expireCookie(name, options)]
    const stored = await sealer.unseal(getCookie(request, name), { purpose: 'passkey' })
    if (!stored || stored.k !== kind || String(stored.u ?? '') !== String(userId ?? '')) return { challenge: null, cookies }
    if (store) {
      const uses = await store.increment(`passkey:${await sha256Hex(stored.c)}`, { ttlMs: TTL_SECONDS * 1000 })
      if (uses > 1) return { challenge: null, cookies }
    }
    return { challenge: stored.c, cookies }
  }

  const list = (credentials) =>
    credentials.map(({ id, transports }) => ({ type: 'public-key', id, ...(transports?.length ? { transports } : {}) }))

  return {
    /** For a signed-in user: options for navigator.credentials.create(). */
    async startRegistration(request, user, { exclude = [] } = {}) {
      const { challenge, cookies } = await remember(request, 'create', user.id)
      const options = {
        rp: { id: rpId, name: rpName },
        user: { id: base64urlEncode(utf8(String(user.id))), name: user.email, displayName: user.name || user.email },
        challenge,
        pubKeyCredParams: [
          { type: 'public-key', alg: ES256 },
          { type: 'public-key', alg: RS256 },
        ],
        timeout: TTL_SECONDS * 1000,
        excludeCredentials: list(exclude),
        authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
        attestation: 'none',
      }
      return { options, cookies }
    },

    /** Resolves { ok, credential?, error?, cookies }. */
    async finishRegistration(request, user, response) {
      const { challenge, cookies } = await recall(request, 'create', user.id)
      if (!challenge) return { ok: false, error: 'expired', cookies }
      return { ...(await verifyPasskeyRegistration(response, { challenge, rpId, origins })), cookies }
    },

    /** Options for navigator.credentials.get(): the device offers the accounts it has. */
    async startLogin(request) {
      const { challenge, cookies } = await remember(request, 'get')
      return { options: { challenge, timeout: TTL_SECONDS * 1000, rpId, allowCredentials: [], userVerification: 'required' }, cookies }
    },

    /**
     * `find(credentialId)` resolves the stored credential ({ publicKey,
     * signCount }) or null. Resolves { ok, credential?, signCount?, error?, cookies }.
     */
    async finishLogin(request, response, find) {
      const { challenge, cookies } = await recall(request, 'get')
      if (!challenge) return { ok: false, error: 'expired', cookies }
      const credential = typeof response?.id === 'string' && response.id.length <= 1400 ? await find(response.id) : null
      if (!credential) return { ok: false, error: 'unknown_credential', cookies }
      const result = await verifyPasskeyLogin(response, { challenge, rpId, origins, publicKey: credential.publicKey, signCount: credential.signCount })
      return { ...result, credential, cookies }
    },
  }
}
