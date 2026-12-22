import { nowSeconds } from '../core/keys.js'
import { idTokenHeader, keyForToken, signEs256Jwt } from './idToken.js'
import { oauthProvider } from './providers.js'

// Any OpenID Connect provider from its issuer URL alone (Okta, Auth0,
// Keycloak, Entra ID, Authentik, ...), and Sign in with Apple.
//
// The endpoints and keys come from the provider's discovery document and
// are kept for an hour. The profile is the ID token's, checked by
// createOAuth (see idToken.js).

const KEEP_MS = 60 * 60 * 1000
const REFETCH_KEYS_MS = 60 * 1000

function checkUrl(value, what) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new TypeError(`${what} is not a URL: ${value}`)
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new TypeError(`${what} must use https: ${value}`)
  return value
}

async function getJson(fetchImpl, url) {
  const response = await fetchImpl(url, { headers: { Accept: 'application/json', 'User-Agent': '@tylix/auth' }, redirect: 'error', signal: AbortSignal.timeout(10_000) })
  if (!response.ok) throw new Error(`${url} answered ${response.status}`)
  return response.json()
}

const documents = new Map() // issuer -> { at, value }
const keySets = new Map() // jwks URL -> { at, keys }

async function discover(issuer, fetchImpl) {
  const kept = documents.get(issuer)
  if (kept && Date.now() - kept.at < KEEP_MS) return kept.value
  const d = await getJson(fetchImpl, `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`)
  if (d.issuer !== issuer) throw new Error(`The discovery document is for ${d.issuer}, not ${issuer}`)
  const value = {
    authorizationUrl: checkUrl(d.authorization_endpoint, 'authorization_endpoint'),
    tokenUrl: checkUrl(d.token_endpoint, 'token_endpoint'),
    jwksUrl: checkUrl(d.jwks_uri, 'jwks_uri'),
    userinfoUrl: d.userinfo_endpoint ? checkUrl(d.userinfo_endpoint, 'userinfo_endpoint') : null,
    // client_secret_post unless the provider only lists basic.
    clientAuth:
      Array.isArray(d.token_endpoint_auth_methods_supported) &&
      !d.token_endpoint_auth_methods_supported.includes('client_secret_post') &&
      d.token_endpoint_auth_methods_supported.includes('client_secret_basic')
        ? 'basic'
        : 'post',
  }
  documents.set(issuer, { at: Date.now(), value })
  return value
}

/** The provider's keys, fetched again (at most once a minute) when a token names one we don't have. */
export async function keysFor(provider, idToken, fetchImpl) {
  const kept = keySets.get(provider.jwksUrl)
  const age = kept ? Date.now() - kept.at : Infinity
  if (kept && age < KEEP_MS && (age < REFETCH_KEYS_MS || keyForToken(kept.keys, idTokenHeader(idToken) ?? {}))) return kept.keys
  const { keys } = await getJson(fetchImpl, provider.jwksUrl)
  keySets.set(provider.jwksUrl, { at: Date.now(), keys })
  return keys
}

/**
 *   oidc({ issuer: 'https://example.okta.com', clientId, clientSecret, redirectUri })
 *
 * id, name     what the URL and the button say ("oidc")
 * trustEmail   take the address as verified though the provider doesn't
 *              say so. Only for a provider where people can't choose
 *              their own address, such as your company's.
 */
export function oidc({ issuer, trustEmail = false, ...options }) {
  checkUrl(issuer, 'issuer')
  if (!options.clientId || !options.redirectUri) throw new TypeError('oidc: missing clientId or redirectUri')
  return {
    id: 'oidc',
    scopes: ['openid', 'email', 'profile'],
    authorizationParams: {},
    ...options,
    oidc: true,
    issuer,
    discover: (fetchImpl) => discover(issuer, fetchImpl),
    async profile({ get, claims, provider }) {
      let from = claims
      // Some providers leave the address out of the ID token.
      if (!from.email && provider.userinfoUrl) {
        const info = await get(provider.userinfoUrl)
        if (info?.sub === claims.sub) from = { ...info, ...claims }
      }
      return {
        id: claims.sub,
        email: from.email ?? null,
        emailVerified: from.email_verified === true || (trustEmail && Boolean(from.email) && from.email_verified !== false),
        name: from.name ?? from.preferred_username ?? null,
        avatarUrl: from.picture ?? null,
      }
    },
  }
}

/**
 * Sign in with Apple. clientId is the Services ID, privateKey the .p8 file's
 * text. Apple answers with a form post, so the callback route must accept
 * POST too (see formPostRedirect).
 */
export function apple({ clientId, teamId, keyId, privateKey, redirectUri, ...options }) {
  for (const [key, value] of Object.entries({ clientId, teamId, keyId, privateKey, redirectUri })) {
    if (!value) throw new TypeError(`apple: missing ${key}`)
  }
  const issuer = 'https://appleid.apple.com'
  return oauthProvider({
    id: 'apple',
    oidc: true,
    issuer,
    authorizationUrl: `${issuer}/auth/authorize`,
    tokenUrl: `${issuer}/auth/token`,
    jwksUrl: `${issuer}/auth/keys`,
    scopes: ['name', 'email'],
    authorizationParams: { response_mode: 'form_post' },
    clientId,
    redirectUri,
    ...options,
    // Apple's client secret is a short-lived token signed with your key.
    clientSecret: () => {
      const now = nowSeconds()
      return signEs256Jwt({ iss: teamId, iat: now, exp: now + 300, aud: issuer, sub: clientId }, { privateKey, keyId })
    },
    async profile({ claims }) {
      return {
        id: claims.sub,
        email: claims.email ?? null,
        // Apple writes it as a boolean or a string.
        emailVerified: claims.email_verified === true || claims.email_verified === 'true',
        name: null,
        avatarUrl: null,
      }
    },
  })
}

/**
 * Where to send a browser that came back with a form post: the same path as
 * a GET. The state cookie is SameSite=Lax, so it isn't sent with another
 * site's POST, but it is with the GET that follows. Answer 303 with it.
 */
export function formPostRedirect(pathname, body) {
  const form = new URLSearchParams(typeof body === 'string' ? body.slice(0, 16384) : '')
  const query = new URLSearchParams()
  for (const key of ['code', 'state', 'error']) if (form.get(key)) query.set(key, form.get(key))
  return `${pathname}?${query}`
}
