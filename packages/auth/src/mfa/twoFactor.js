import { sha256Hex } from '../core/crypto.js'
import { isProduction } from '../core/keys.js'
import { expireCookie, serializeCookie } from '../http/cookies.js'
import { getCookie, isSecureRequest } from '../http/request.js'
import { createRateLimiter } from '../ratelimit/limiter.js'
import { generateRecoveryCodes, generateTotpSecret, totpUri, verifyRecoveryCode, verifyTotp } from './totp.js'

// Signing in with a second step: a code from an authenticator app, or a
// recovery code when the phone is gone. One row per user in
// auth_two_factor, with the secret sealed and the recovery codes hashed.
//
// A password, a link or a provider proves the first step. begin() then
// gives the browser a cookie that says so, instead of a session, and the
// session starts once check() accepts a code. Each code works once, and an
// account gets five tries per 15 minutes from wherever they come.

const TYPE = 'two-factor'
const COOKIE = 'auth.two-factor'
const TTL_SECONDS = 10 * 60
const PURPOSE = 'totp'
const TRIES = 5
const RECOVERY_CODES = 10

const parse = (text) => {
  try {
    const list = JSON.parse(text)
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

// "No such table", as each database says it.
function isMissingTable(error) {
  const e = error?.cause ?? error
  if (['42P01', 'ER_NO_SUCH_TABLE'].includes(e?.code) || e?.errno === 1146) return true
  return /no such table/i.test(String(e?.message ?? ''))
}

/**
 *   model   the TwoFactor model (create, query, updateWhere)
 *   tokens  auth.tokens
 *   sealer  auth.sealer
 *   store   a counter store (getStore())
 *   issuer  the app's name in the authenticator app
 */
export function createTwoFactor({ model, tokens, sealer, store, issuer = 'App', trustProxy = false } = {}) {
  if (!model || !tokens || !sealer || !store) throw new TypeError('createTwoFactor needs a model, tokens (auth.tokens), sealer (auth.sealer) and store.')
  const limiter = createRateLimiter({ name: TYPE, max: TRIES, window: '15m', store })
  let warned = false

  // Only a database without the table counts as "off": any other error is
  // thrown, so trouble with the database never skips the second step.
  async function find(userId) {
    try {
      return (await model.query().where('user_id', userId).first()) ?? null
    } catch (error) {
      if (!isMissingTable(error)) throw error
      if (!warned) console.warn('[auth] Two-factor sign-in is off: there is no auth_two_factor table. Run "tylix make:auth" and "tylix migrate" to add it.')
      warned = true
      return null
    }
  }
  async function active(userId) {
    const row = await find(userId)
    return row?.confirmed_at ? row : null
  }

  // A new password ends sign-ins that were waiting for their code.
  const fingerprint = async (user) => (await sha256Hex(`two-factor:${user.password ?? ''}`)).slice(0, 32)

  function cookieFor(request) {
    const secure = isProduction() || isSecureRequest(request, { trustProxy })
    return { name: secure ? `__Host-${COOKIE}` : COOKIE, options: { secure, httpOnly: true, sameSite: 'lax', path: '/' } }
  }

  async function verifySecret(row, code) {
    const secret = await sealer.unseal(row.secret, { purpose: PURPOSE })
    if (typeof secret !== 'string') return null
    const { valid, step } = await verifyTotp(code, secret, { lastUsedStep: Number(row.last_step ?? 0) })
    return valid ? step : null
  }

  /** One try with a code, counted. Resolves { ok, recovery, retryAfterSeconds, lastTry }. */
  async function attempt(userId, verify) {
    const limit = await limiter.check(userId)
    if (!limit.allowed) return { ok: false, retryAfterSeconds: limit.retryAfterSeconds }
    const result = await verify()
    if (!result) return { ok: false, retryAfterSeconds: 0, lastTry: limit.remaining === 0 }
    await limiter.reset(userId)
    return { ok: true, ...result }
  }

  return {
    async status(userId) {
      const row = await active(userId)
      return {
        enabled: Boolean(row),
        confirmedAt: row ? new Date(row.confirmed_at).toISOString() : null,
        recoveryCodesLeft: row ? parse(row.recovery_codes).length : 0,
      }
    },

    /** A new secret for the authenticator app: { secret, uri }, or null when two-factor is on already. Off until confirm(). */
    async setup(user) {
      if (await active(user.id)) return null
      const secret = generateTotpSecret()
      await model.query().where('user_id', user.id).whereNull('confirmed_at').delete()
      try {
        await model.create({ user_id: user.id, secret: await sealer.seal(secret, { purpose: PURPOSE }), last_step: 0, recovery_codes: '[]' })
      } catch (error) {
        // user_id is unique: another request was first.
        if (await active(user.id)) return null
        throw error
      }
      return { secret, uri: totpUri({ secret, issuer, account: user.email }) }
    },

    /** Turns it on with the app's first code. { ok, recoveryCodes }: show those once. */
    async confirm(userId, code) {
      return attempt(userId, async () => {
        const row = await find(userId)
        const step = row && !row.confirmed_at ? await verifySecret(row, code) : null
        if (!step) return null
        const { codes, hashes } = await generateRecoveryCodes(RECOVERY_CODES)
        const values = { confirmed_at: new Date().toISOString(), last_step: step, recovery_codes: JSON.stringify(hashes) }
        const won = (await model.updateWhere({ id: row.id, last_step: row.last_step }, values)) === 1
        return won ? { recoveryCodes: codes } : null
      })
    },

    /** Checks a code from the app, or a recovery code, and uses it up. */
    async check(userId, code) {
      return attempt(userId, async () => {
        const row = await active(userId)
        if (!row) return null
        const text = String(code ?? '').replace(/\s+/g, '')
        if (/^\d{6}$/.test(text)) {
          const step = await verifySecret(row, text)
          const won = step && (await model.updateWhere({ id: row.id, last_step: row.last_step }, { last_step: step })) === 1
          return won ? { recovery: false } : null
        }
        const hashes = parse(row.recovery_codes)
        const index = await verifyRecoveryCode(text, hashes)
        if (index === -1) return null
        const left = hashes.filter((_, i) => i !== index)
        const won = (await model.updateWhere({ id: row.id, recovery_codes: row.recovery_codes }, { recovery_codes: JSON.stringify(left) })) === 1
        return won ? { recovery: true, recoveryCodesLeft: left.length } : null
      })
    },

    /** Replaces the recovery codes; the old ones stop working. */
    async newRecoveryCodes(userId) {
      const { codes, hashes } = await generateRecoveryCodes(RECOVERY_CODES)
      await model.updateWhere({ user_id: userId }, { recovery_codes: JSON.stringify(hashes) })
      return codes
    },

    async disable(userId) {
      await model.query().where('user_id', userId).delete()
    },

    /** The cookies of a sign-in that still needs its code, or null when the user has no two-factor. */
    async begin(request, user, { method, persistent = true } = {}) {
      if (!(await active(user.id))) return null
      const { name, options } = cookieFor(request)
      const token = await tokens.sign({ uid: user.id, m: method, p: persistent, f: await fingerprint(user) }, { type: TYPE, expiresIn: TTL_SECONDS })
      return [serializeCookie(name, token, { ...options, maxAge: TTL_SECONDS })]
    },

    /** The sign-in this browser began: { userId, method, persistent, matches(user) }, or null. */
    async pending(request) {
      const token = getCookie(request, cookieFor(request).name)
      if (!token) return null
      const { valid, payload } = await tokens.verify(token, { type: TYPE })
      if (!valid) return null
      return {
        userId: payload.uid,
        method: String(payload.m ?? 'password'),
        persistent: payload.p !== false,
        matches: async (user) => payload.f === (await fingerprint(user)),
      }
    },

    clearCookies(request) {
      const { name, options } = cookieFor(request)
      return [expireCookie(name, options)]
    },
  }
}
