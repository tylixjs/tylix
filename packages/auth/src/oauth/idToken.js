import { base64urlDecode, base64urlEncode, fromUtf8, subtle, timingSafeEqual, utf8 } from '../core/crypto.js'
import { nowSeconds } from '../core/keys.js'

// ID tokens (OpenID Connect): a JWT signed by the provider that says who
// signed in. Checked against the provider's published keys (JWKS), for
// this app (aud), this sign-in (nonce) and now (exp).

const ALGORITHMS = {
  RS256: { kty: 'RSA', import: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, verify: 'RSASSA-PKCS1-v1_5' },
  ES256: { kty: 'EC', import: { name: 'ECDSA', namedCurve: 'P-256' }, verify: { name: 'ECDSA', hash: 'SHA-256' } },
}
const CLOCK_SKEW_SECONDS = 60

const part = (text) => JSON.parse(fromUtf8(base64urlDecode(text)))

/** The token's header, or null. */
export function idTokenHeader(token) {
  try {
    return part(String(token).split('.')[0])
  } catch {
    return null
  }
}

/** The JWKS key a token names (its kid; the only key of its kind without one), or null. */
export function keyForToken(keys, header) {
  const kty = ALGORITHMS[header?.alg]?.kty
  const usable = (Array.isArray(keys) ? keys : []).filter((k) => k?.kty === kty && (k.use === undefined || k.use === 'sig') && (k.alg === undefined || k.alg === header.alg))
  if (header.kid !== undefined) return usable.find((k) => k.kid === header.kid) ?? null
  return usable.length === 1 ? usable[0] : null
}

/** Resolves { ok: true, claims } or { ok: false, error }. */
export async function verifyIdToken(token, { keys, issuer, clientId, nonce, now = nowSeconds() }) {
  const no = (error) => ({ ok: false, error })
  const parts = typeof token === 'string' && token.length <= 16384 ? token.split('.') : []
  if (parts.length !== 3) return no('malformed')
  let header
  let claims
  let signature
  try {
    header = part(parts[0])
    claims = part(parts[1])
    signature = base64urlDecode(parts[2])
  } catch {
    return no('malformed')
  }
  // Only these two: never "none", never HS256 with a public key as secret.
  const algorithm = Object.hasOwn(ALGORITHMS, String(header?.alg)) ? ALGORITHMS[header.alg] : null
  if (!algorithm || header.crit !== undefined) return no('unsupported_algorithm')
  const jwk = keyForToken(keys, header)
  if (!jwk) return no('unknown_key')
  let valid = false
  try {
    const { kty, n, e, crv, x, y } = jwk
    const key = await subtle().importKey('jwk', kty === 'RSA' ? { kty, n, e } : { kty, crv, x, y }, algorithm.import, false, ['verify'])
    valid = await subtle().verify(algorithm.verify, key, signature, utf8(`${parts[0]}.${parts[1]}`))
  } catch {}
  if (!valid) return no('bad_signature')

  if (claims === null || typeof claims !== 'object') return no('malformed')
  if (claims.iss !== issuer) return no('wrong_issuer')
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  if (!audience.includes(clientId)) return no('wrong_audience')
  if ((audience.length > 1 || claims.azp !== undefined) && claims.azp !== clientId) return no('wrong_audience')
  if (typeof claims.exp !== 'number' || now >= claims.exp + CLOCK_SKEW_SECONDS) return no('expired')
  if (typeof claims.iat !== 'number' || claims.iat > now + CLOCK_SKEW_SECONDS) return no('not_yet_valid')
  if (typeof claims.nonce !== 'string' || !timingSafeEqual(claims.nonce, String(nonce))) return no('wrong_nonce')
  if (typeof claims.sub !== 'string' || claims.sub === '') return no('malformed')
  return { ok: true, claims }
}

/** A JWT signed with a PKCS #8 P-256 key (PEM): Apple's client secret. */
export async function signEs256Jwt(claims, { privateKey, keyId }) {
  const der = Uint8Array.from(atob(String(privateKey).replace(/\\n/g, '\n').replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')), (c) => c.charCodeAt(0))
  const key = await subtle().importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
  const body = `${base64urlEncode(JSON.stringify({ alg: 'ES256', kid: keyId }))}.${base64urlEncode(JSON.stringify(claims))}`
  const signature = await subtle().sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(body))
  return `${body}.${base64urlEncode(new Uint8Array(signature))}`
}
