import { sha256Hex } from '../core/crypto.js'
import { safeRedirectPath } from '../http/origin.js'

// Signing in with a link sent by email. The link is a signed token bound
// to the account and its address, works for 15 minutes and once: the
// store remembers the hash of a used one.
//
// Mail programs open links to check them, so opening the link must not
// sign in. Show a page with a button that posts to the server, and call
// use() there.

const TYPE = 'magic-link'
const TTL_SECONDS = 15 * 60

const fingerprint = async (email) => (await sha256Hex(`magic-link:${String(email).trim().toLowerCase()}`)).slice(0, 32)

/** tokens: auth.tokens; store: a counter store (getStore()). */
export function createMagicLinks({ tokens, store, expiresIn = TTL_SECONDS } = {}) {
  if (!tokens || !store) throw new TypeError('createMagicLinks needs tokens (auth.tokens) and store.')
  const keyOf = async (token) => `magic-link:${await sha256Hex(token)}`

  return {
    async issue(user, { returnTo = '/' } = {}) {
      return tokens.sign({ uid: user.id, eh: await fingerprint(user.email), r: safeRedirectPath(returnTo) }, { type: TYPE, expiresIn })
    },

    /** { userId, returnTo, matches(user) } for a link that still works, else null. */
    async read(token) {
      if (typeof token !== 'string' || token.length > 4096) return null
      const { valid, payload } = await tokens.verify(token, { type: TYPE })
      if (!valid || Number((await store.get(await keyOf(token))) ?? 0) > 0) return null
      return { userId: payload.uid, returnTo: safeRedirectPath(payload.r), matches: async (user) => payload.eh === (await fingerprint(user.email)) }
    },

    /** true for the one request that uses the link up. */
    async use(token) {
      return (await store.increment(await keyOf(token), { ttlMs: (expiresIn + 60) * 1000 })) === 1
    },
  }
}
