// The auth session store shared by every frontend binding.
//
// State is always one of:
//   { status: 'loading',       user: null }   before the first check
//   { status: 'authenticated', user: {...} }
//   { status: 'guest',         user: null, expired? }
//
// The state object is replaced (never mutated) on every change, so
// framework bindings can compare snapshots by reference (React's
// useSyncExternalStore relies on this).
//
// Tokens are httpOnly cookies set by the server. This store never sees or
// stores them: it only knows who the server says is logged in.

const CHANNEL_NAME = 'tylix:auth'
const LOGOUT_KEY = 'tylix:auth:logout-at'

function defaultStorage() {
  // Browsers only: Node's experimental localStorage warns when touched.
  if (typeof document === 'undefined') return null
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null // storage can be blocked (privacy settings, sandboxed frames)
  }
}

// storage, pageStart and events are for tests; in a browser they are
// localStorage, the time this page started loading and the window (its
// `storage` events).
export function createAuth({
  api,
  channel,
  storage = defaultStorage(),
  pageStart = globalThis.performance?.timeOrigin,
  events = storage && typeof window !== 'undefined' ? window : null,
} = {}) {
  if (typeof api !== 'function') {
    throw new Error('createAuth needs an api function.')
  }

  let state = { status: 'loading', user: null }
  const listeners = new Set()
  let initPromise = null

  // Logging out in one tab logs out the others; logging in makes them
  // re-check the session. Skipped where BroadcastChannel doesn't exist.
  const bus =
    channel !== undefined
      ? channel
      : typeof BroadcastChannel !== 'undefined'
        ? new BroadcastChannel(CHANNEL_NAME)
        : null

  function setState(next) {
    state = next
    for (const listener of [...listeners]) {
      try {
        listener(state)
      } catch (err) {
        console.error('[tylix] auth listener failed:', err)
      }
    }
  }

  function authenticated(user) {
    setState({ status: 'authenticated', user })
  }

  function guest(extra = {}) {
    setState({ status: 'guest', user: null, ...extra })
  }

  function announce(type) {
    try {
      bus?.postMessage({ type })
    } catch {
      // A closed channel must not break login or logout.
    }
  }

  // In Node (SSR, tests) an open channel would keep the process alive.
  if (bus && channel === undefined) bus.unref?.()

  if (bus) {
    bus.onmessage = (event) => {
      const type = event?.data?.type
      if (type === 'logout') {
        // Also before init(): the session the server put in this page is
        // now stale, and init() must not bring it back.
        guest()
        initPromise = Promise.resolve()
      } else if (type === 'login') recheck()
    }
  }

  // The logout time can also arrive after init(): the browser copies
  // storage between tabs a little later, so a page that started just as
  // another tab logged out (missing the channel message) can read it too
  // early. Its `storage` event logs this page out then. A logout older
  // than this page's own login is not this session's.
  let loggedInAt = 0
  events?.addEventListener?.('storage', (event) => {
    if (event?.key !== LOGOUT_KEY || !event.newValue) return
    const at = Number(event.newValue)
    if (!Number.isFinite(at) || at < loggedInAt || (typeof pageStart === 'number' && at < pageStart)) return
    if (state.status === 'guest') return
    guest()
    initPromise = Promise.resolve()
  })

  async function fetchMe() {
    const result = await api('/api/me')
    if (result.ok && result.data) authenticated(result.data)
    else guest()
    return result
  }

  // Runs the first session check once, however many components ask.
  // The server may have put the session in the page (__TYLIX_SESSION__):
  //   { user: {...} }  logged in: used as-is, no /api/me round trip
  //   { user: null }   no valid access token: start as guest right away (so
  //                    server-rendered guest pages hydrate without a flash),
  //                    but still check in the background, because a valid
  //                    refresh token may bring the session back
  // The state is set synchronously, so calling init() before hydrating
  // makes the first client render match the server's.
  //
  // A logout in another tab while this page was still loading reaches no
  // channel listener, so logout() also leaves a time in storage: an
  // injected session older than that logout is not trusted, and the server
  // is asked instead.
  function init() {
    if (!initPromise) {
      const injected = globalThis.__TYLIX_SESSION__
      if (injected && injected.user && loggedOutSincePageStart()) {
        guest()
        initPromise = fetchMe().then(() => undefined)
      } else if (injected && injected.user) {
        authenticated(injected.user)
        initPromise = Promise.resolve()
      } else if (injected) {
        guest()
        initPromise = fetchMe().then(() => undefined)
      } else {
        initPromise = fetchMe().then(() => undefined)
      }
    }
    return initPromise
  }

  function loggedOutSincePageStart() {
    if (!storage || typeof pageStart !== 'number') return false
    try {
      const at = Number(storage.getItem(LOGOUT_KEY))
      return Number.isFinite(at) && at >= pageStart
    } catch {
      return false
    }
  }

  function recheck() {
    initPromise = fetchMe().then(() => undefined)
    return initPromise
  }

  // Asks the server who is logged in. After a sign-in that didn't go
  // through login() (a passkey), other tabs hear of it as they do of one.
  async function reload() {
    const before = state.status
    await recheck()
    if (before !== 'authenticated' && state.status === 'authenticated') {
      loggedInAt = Date.now()
      announce('login')
    }
  }

  // An account with two-factor sign-in answers { twoFactor: true }: nobody
  // is logged in until loginWithCode(). remember: false ends the session with
  // the browser; left out, the server decides (it remembers).
  async function login(email, password, { remember } = {}) {
    return signedIn(await api('/api/login', { method: 'POST', body: { email, password, remember } }))
  }

  // The second step: a code from the authenticator app, or a recovery code.
  async function loginWithCode(code) {
    return signedIn(await api('/api/auth/two-factor/challenge', { method: 'POST', body: { code } }))
  }

  function signedIn(result) {
    if (result.ok && !result.data?.twoFactor) {
      loggedInAt = Date.now()
      authenticated(result.data?.user ?? null)
      initPromise = Promise.resolve()
      announce('login')
    }
    return result
  }

  // Registering does not log in: the account must verify its email first.
  function register({ name, email, password }) {
    return api('/api/register', {
      method: 'POST',
      body: { name, email, password },
    })
  }

  async function logout() {
    const result = await api('/api/auth/logout', { method: 'POST' })
    // Cleared locally even if the request failed: the user asked to leave.
    guest()
    initPromise = Promise.resolve()
    try {
      storage?.setItem(LOGOUT_KEY, String(Date.now()))
    } catch {
      // Full or blocked storage must not break logout.
    }
    announce('logout')
    return result
  }

  function forgotPassword(email) {
    return api('/api/auth/forgot-password', { method: 'POST', body: { email } })
  }

  // The reset link carries both the token and the email it was sent to;
  // the server checks them together.
  function resetPassword({ email, token, password }) {
    return api('/api/auth/reset-password', {
      method: 'POST',
      body: { email, token, password },
    })
  }

  // Called by the api client when a refresh fails. Only a user who was
  // logged in can have a session "expire"; a first visit with no session
  // (status still 'loading') is just a guest.
  function expire() {
    if (state.status === 'authenticated') guest({ expired: true })
  }

  // Bound functions (closures, not methods) so they can be passed around
  // or destructured without losing `this`.
  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    init,
    reload,
    login,
    loginWithCode,
    register,
    logout,
    forgotPassword,
    resetPassword,
    expire,
  }
}
