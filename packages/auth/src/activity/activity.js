import { randomToken, sha256Hex } from '../core/crypto.js'
import { isProduction } from '../core/keys.js'
import { serializeCookie } from '../http/cookies.js'
import { getClientIp, getCookie, getHeader, isSecureRequest } from '../http/request.js'

// What happened to people's accounts: sign-ins (and failed ones), password
// changes, passkeys, ended sessions, each with the IP address and browser.
// One row per event in auth_events, for "recent activity" on an account
// page and for finding out what happened after the fact.
//
// It also says when someone signs in from a browser their account hasn't
// seen before. A browser is known by a random cookie (auth.device), or by
// having the same address and browser as an earlier sign-in, so clearing
// cookies at home doesn't send an alarm.

const COOKIE = 'auth.device'
const YEAR_SECONDS = 365 * 24 * 3600
const DAY_MS = 24 * 3600 * 1000
const LOOK_BACK = 100

const parse = (text) => {
  try {
    return JSON.parse(text) ?? {}
  } catch {
    return {}
  }
}

/**
 *   model     the AuthEvent model (create, query)
 *   onEvent   (event) => {}: called for each event, for your own alerts
 *   keepDays  older events are deleted now and then (default 180)
 */
export function createActivity({ model, onEvent, keepDays = 180, trustProxy = false } = {}) {
  if (!model) throw new TypeError('createActivity needs a model.')
  let warned = false

  // Recording never breaks a sign-in: an app without the auth_events table
  // yet logs one warning.
  async function attempt(work, fallback) {
    try {
      return await work()
    } catch (error) {
      if (!warned) console.warn(`[auth] Couldn't use the auth_events table (${error.message}). Run "tylix make:auth" and "tylix migrate" to add it.`)
      warned = true
      return fallback
    }
  }

  async function record(request, type, { userId = null, ...details } = {}) {
    const event = {
      type,
      userId,
      ip: getClientIp(request, { trustProxy }),
      userAgent: (getHeader(request, 'user-agent') ?? '').slice(0, 512) || null,
      details,
    }
    await attempt(async () => {
      await model.create({ user_id: userId, type, ip: event.ip, user_agent: event.userAgent, details: JSON.stringify(details) })
      if (keepDays > 0 && Math.random() < 0.005) {
        await model.query().where('created_at', '<', new Date(Date.now() - keepDays * DAY_MS).toISOString()).delete()
      }
    })
    try {
      onEvent?.(event)
    } catch (error) {
      console.error('[auth] onEvent failed:', error)
    }
    return event
  }

  /**
   * Records a sign-in. Resolves { newDevice, event, cookies }: send the
   * cookies with the answer, and tell the user when newDevice is true
   * (never on an account's first sign-in).
   */
  async function signedIn(request, userId, method) {
    const secure = isProduction() || isSecureRequest(request, { trustProxy })
    const name = secure ? `__Host-${COOKIE}` : COOKIE
    const given = getCookie(request, name)
    const id = given && /^[\w-]{32}$/.test(given) ? given : randomToken(24)
    const device = (await sha256Hex(id)).slice(0, 32)
    const ip = getClientIp(request, { trustProxy })
    const userAgent = (getHeader(request, 'user-agent') ?? '').slice(0, 512) || null
    const earlier = await attempt(() => model.query().where('user_id', userId).where('type', 'login.succeeded').orderBy('id', 'desc').limit(LOOK_BACK).get(), [])
    const known = earlier.some((e) => parse(e.details).device === device || (e.ip === ip && (e.user_agent ?? null) === userAgent))
    const event = await record(request, 'login.succeeded', { userId, method, device })
    return {
      newDevice: earlier.length > 0 && !known,
      event,
      cookies: [serializeCookie(name, id, { secure, httpOnly: true, sameSite: 'lax', path: '/', maxAge: YEAR_SECONDS })],
    }
  }

  /** A user's newest events: [{ type, method, ip, userAgent, at }]. */
  async function list(userId, { limit = 50 } = {}) {
    const rows = await attempt(() => model.query().where('user_id', userId).orderBy('id', 'desc').limit(limit).get(), [])
    return rows.map((e) => ({
      type: e.type,
      method: parse(e.details).method ?? null,
      ip: e.ip ?? null,
      userAgent: e.user_agent ?? null,
      at: new Date(e.created_at).toISOString(),
    }))
  }

  return { record, signedIn, list }
}
