// Browser client for any frontend (React, Vue, Svelte, Solid, Angular,
// vanilla). Tokens stay in httpOnly cookies, out of reach of page
// JavaScript (and so of XSS); this only handles the refresh dance:
//
//   const client = createAuthClient()
//   const res = await client.fetch('/api/projects')   // refreshes once on 401, then replays
//   await client.signOut()
//
// Concurrent 401s share one refresh. Tabs hear about sign-outs from each
// other through BroadcastChannel, so `onSignOut` fires everywhere.

import { createPasskey, usePasskey } from './passkeys.js'
export { passkeysSupported } from './passkeys.js'
import { qrCode } from './qr.js'
export { qrCode }

export function createAuthClient({ baseUrl = '', basePath = '/api/auth', fetch: fetchImpl = globalThis.fetch?.bind(globalThis), onSignOut } = {}) {
  let refreshing = null
  const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('tylix-auth') : null
  // Server-side (SSR, tests) the channel must not keep the process alive.
  channel?.unref?.()
  const listeners = new Set(onSignOut ? [onSignOut] : [])
  channel?.addEventListener('message', (event) => {
    if (event.data === 'signed-out') for (const fn of listeners) fn()
  })

  const url = (path) => `${baseUrl}${basePath}${path}`
  const authPaths = new Set(['/refresh', '/logout', '/logout-all', '/passkey/options', '/passkey/login', '/magic-link', '/two-factor/challenge'].map((p) => `${basePath}${p}`))

  function refresh() {
    refreshing ??= fetchImpl(url('/refresh'), { method: 'POST', credentials: 'include' })
      .then((r) => r.ok)
      .catch(() => false)
      .finally(() => {
        refreshing = null
      })
    return refreshing
  }

  async function authFetch(input, init = {}) {
    const request = { credentials: 'include', ...init }
    const response = await fetchImpl(input, request)
    const path = (() => {
      try {
        return new URL(typeof input === 'string' ? input : input.url, globalThis.location?.href ?? 'http://localhost').pathname
      } catch {
        return ''
      }
    })()
    if (response.status !== 401 || authPaths.has(path)) return response
    // A body stream can't be sent twice.
    if (typeof ReadableStream !== 'undefined' && init.body instanceof ReadableStream) return response
    if (!(await refresh())) {
      for (const fn of listeners) fn()
      return response
    }
    return fetchImpl(input, request)
  }

  // A POST whose answer is JSON; a refusal throws the server's message.
  async function post(path, body = {}) {
    const response = await authFetch(url(path), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const answer = await response.json().catch(() => ({}))
    if (response.ok) return answer
    const message = answer.error ?? Object.values(answer.errors ?? {}).flat()[0] ?? `The server answered ${response.status}.`
    throw Object.assign(new Error(message), { status: response.status, code: answer.code, errors: answer.errors })
  }

  return {
    fetch: authFetch,
    refresh,
    async session() {
      const response = await authFetch(url('/session'))
      return response.ok ? response.json() : null
    },
    async sessions() {
      const response = await authFetch(url('/sessions'))
      return response.ok ? (await response.json()).sessions : []
    },
    async revokeSession(id) {
      return (await authFetch(url(`/sessions/${encodeURIComponent(id)}`), { method: 'DELETE' })).ok
    },
    // Passkeys, in a Tylix app (`tylix make:auth`). Rejects with the
    // browser's NotAllowedError when the person closes its dialog.
    async signInWithPasskey({ remember = true } = {}) {
      const { publicKey } = await post('/passkey/options')
      return (await post('/passkey/login', { credential: await usePasskey(publicKey), remember })).user
    },
    async addPasskey(name) {
      const { publicKey } = await post('/passkeys/options')
      return (await post('/passkeys', { credential: await createPasskey(publicKey), name })).passkey
    },
    async passkeys() {
      const response = await authFetch(url('/passkeys'))
      return response.ok ? (await response.json()).passkeys : []
    },
    async removePasskey(id) {
      return (await authFetch(url(`/passkeys/${encodeURIComponent(id)}`), { method: 'DELETE' })).ok
    },
    // Two-factor sign-in, in a Tylix app. `code` is one from the
    // authenticator app, or a recovery code.
    /** { enabled, confirmedAt, recoveryCodesLeft } */
    async twoFactor() {
      const response = await authFetch(url('/two-factor'))
      if (!response.ok) throw Object.assign(new Error(`The server answered ${response.status}.`), { status: response.status })
      return response.json()
    },
    /** { secret, uri, qr }: draw qr as an SVG path. Off until confirmTwoFactor(). */
    async startTwoFactor(password) {
      const setup = await post('/two-factor', { password })
      return { ...setup, qr: qrCode(setup.uri) }
    },
    /** Turns it on. Resolves the recovery codes, to show once. */
    async confirmTwoFactor(code) {
      return (await post('/two-factor/confirm', { code })).recoveryCodes
    },
    async newRecoveryCodes(code) {
      return (await post('/two-factor/recovery-codes', { code })).recoveryCodes
    },
    async disableTwoFactor(code) {
      await post('/two-factor/disable', { code })
    },
    /** The second step of a sign-in that answered { twoFactor: true }. */
    async finishSignIn(code) {
      return (await post('/two-factor/challenge', { code })).user
    },
    /** Mails a link that signs in. Resolves the same whether or not the address is registered. */
    async sendSignInLink(email, { returnTo } = {}) {
      await post('/magic-link', { email, returnTo })
    },
    async activity() {
      const response = await authFetch(url('/activity'))
      return response.ok ? (await response.json()).events : []
    },
    async signOut({ everywhere = false } = {}) {
      await fetchImpl(url(everywhere ? '/logout-all' : '/logout'), { method: 'POST', credentials: 'include' }).catch(() => {})
      channel?.postMessage('signed-out')
      for (const fn of listeners) fn()
    },
    onSignOut(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    close() {
      channel?.close()
      listeners.clear()
    },
  }
}
