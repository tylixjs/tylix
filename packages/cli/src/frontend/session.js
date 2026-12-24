import { parseCookies, parseQuery, trace, tracingEnabled } from '@tylix/core'
import { trimSlashes } from '@tylix/router/rules'
import { serializeForScript } from './serverRender.js'

// Server-side session helpers for hosted frontends (React, ...).
//
// When the browser loads a page, the server already has the auth cookie,
// so it can tell the app who is logged in right away. That saves the
// /api/me round trip and the loading spinner on first paint, and lets the
// server send guests away from protected pages before any HTML is sent.
//
// Only the access-token cookie reaches page requests: the refresh-token
// cookie is scoped to /api/auth. So "no valid access token" means
// "maybe logged out", never "certainly logged out", and both features are
// written with that in mind:
//   - a user is injected only when the access token is valid; otherwise
//     nothing is injected and the client checks (and refreshes) itself
//   - a protected-page redirect goes to the login page with ?next=, and
//     the login page sends a user whose refresh still works straight back

// Runs one request through the app's router in-process: the full
// middleware chain plus requireAuth, exactly like a real request, without
// a socket. Resolves { status, data, headers } and never throws.
//   method, url  e.g. 'POST', '/api/posts?draft=1'
//   body         parsed request body (what req.body would hold)
//   headers      request headers; cookies are read from headers.cookie
export function createInProcessRequest(router) {
  return async function request({ method = 'GET', url, body = null, headers = {}, ip, secure } = {}) {
    const upper = String(method).toUpperCase()
    let match
    try {
      match = router.match(upper, url)
    } catch {
      return { status: 400, data: { error: 'Bad request' }, headers: {} }
    }
    if (!match) return { status: 404, data: { error: 'Not found' }, headers: {} }

    const fakeReq = {
      method: upper,
      url,
      headers,
      cookies: parseCookies({ headers }),
      params: match.params,
      query: parseQuery(url),
      body,
      rawBody: body == null ? '' : JSON.stringify(body),
      ip: ip ?? '127.0.0.1',
      secure: secure ?? false,
    }
    let status = 200
    let data = null
    const responseHeaders = {}
    const fakeRes = {
      statusCode: 200,
      headersSent: false,
      writableEnded: false,
      setHeader(name, value) {
        responseHeaders[String(name).toLowerCase()] = value
      },
      getHeader(name) {
        return responseHeaders[String(name).toLowerCase()]
      },
      status(code) {
        status = code
        this.statusCode = code
        return this
      },
      json(value) {
        data = value
        return this
      },
      send(value) {
        data = value ?? null
        return this
      },
      end() {},
      cookie() {},
      clearCookie() {},
    }

    try {
      const pattern = match.route?.pattern ?? url.split('?')[0]
      if (tracingEnabled()) await trace(`${upper} ${pattern}`, () => match.handler(fakeReq, fakeRes), { 'http.request.method': upper, 'http.route': pattern })
      else await match.handler(fakeReq, fakeRes)
    } catch (err) {
      console.error(`[tylix] ${upper} ${url.split('?')[0]} failed in-process:`, err)
      return { status: 500, data: { error: 'Server error' }, headers: responseHeaders }
    }
    return { status, data, headers: responseHeaders }
  }
}

// Answers a GET for one of the app's own API routes in-process, as the
// visitor of `req` (same cookies, so the same session). Used by
// server-side rendering, which needs the data a page asks for before it can
// render it, and by the session lookup below.
//
// Resolves { status, data } and never throws. Only /api/ paths are
// allowed: SSR must not be turned into a way to reach other URLs.
export function createInternalFetch(router) {
  const request = createInProcessRequest(router)
  return async function internalFetch(req, url) {
    if (typeof url !== 'string' || !url.startsWith('/api/')) {
      return { status: 400, data: { error: 'Server rendering can only load /api/ URLs.' } }
    }
    const { status, data } = await request({ method: 'GET', url, headers: req.headers, ip: req.ip, secure: req.secure })
    return { status, data }
  }
}

// Runs the app's own GET /api/me route in-process, so the injected user is
// exactly what the client would have fetched (same controller, same
// toSafeObject filtering). Resolves null for anything but a 200.
export function createSessionResolver(router) {
  const internalFetch = createInternalFetch(router)
  return async function resolveSession(req) {
    if (!router.match('GET', '/api/me')) return null // auth is not enabled

    const cookies = parseCookies(req)
    if (!cookies.tylix_access_token && !req.headers?.authorization) return null

    const { status, data } = await internalFetch(req, '/api/me')
    return status === 200 && data && typeof data === 'object' ? { user: data } : null
  }
}

// Patterns from frontend.protected in tylix.config:
//   "/dashboard"     exactly that path
//   "/dashboard/*"   one segment below it (not /dashboard itself)
//   "/dashboard/**"  /dashboard and everything below it
//   "/posts/:id"     a ":name" segment is any one segment (page paths)
export function isProtectedPath(patterns, pathname) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false
  const path = trimSlashes(pathname)
  return patterns.some((pattern) => {
    if (typeof pattern !== 'string' || !pattern.startsWith('/')) return false
    if (pattern.endsWith('/**')) {
      const base = pattern.slice(0, -3) || '/'
      return base === '/' || path === base || path.startsWith(base + '/')
    }
    if (pattern.endsWith('/*')) {
      const base = pattern.slice(0, -2)
      const rest = path.startsWith(base + '/') ? path.slice(base.length + 1) : null
      return Boolean(rest) && !rest.includes('/')
    }
    return segmentsMatch(pattern.replace(/\/+$/, '') || '/', path)
  })
}

// "/posts/:id/edit" against "/posts/7/edit": a ":name" segment matches any
// one non-empty segment, the rest must be equal.
function segmentsMatch(pattern, path) {
  if (!pattern.includes('/:')) return path === pattern
  const want = pattern.split('/')
  const have = path.split('/')
  return want.length === have.length && want.every((segment, i) => (segment.length > 1 && segment.startsWith(':') ? have[i] !== '' : segment === have[i]))
}

// Where a guest asking for `url` is sent. `next` brings them back after
// logging in; the login page only accepts same-site paths from it.
export function loginRedirectLocation(loginPath, url) {
  return `${loginPath}?next=${encodeURIComponent(url)}`
}

// serializeForScript lives with the server render (the render worker
// loads that file alone).
export { serializeForScript }

// The globals the document gets right after <head> (contract/frontend/
// README.md, "The globals"): one JSON block, and a script that is the same
// for every document and copies the block to window.__TYLIX_<NAME>__, so a
// Content-Security-Policy allows it by its hash instead of 'unsafe-inline'.
// Each global is [NAME, its JSON text]; the values are JSON with <, >, &,
// U+2028 and U+2029 escaped (serializeForScript), so none can end the block.
export const GLOBALS_SCRIPT =
  '(function(){var e=document.getElementById("tylix-globals");if(!e)return;var d=JSON.parse(e.textContent);for(var k in d)window["__TYLIX_"+k+"__"]=d[k]})()'

export function globalsTags(globals) {
  const json = globals.map(([name, value]) => `"${name}":${value}`).join(',')
  return `<script type="application/json" id="tylix-globals">{${json}}</script><script>${GLOBALS_SCRIPT}</script>`
}

// channels.port from tylix.config, else CHANNELS_PORT, else 6001: which
// port the channel server ("tylix channels:work") listens on, so
// channel()/useChannel connect without configuration.
export function channelsPortGlobal(port) {
  return ['CHANNELS_PORT', serializeForScript(port ?? (Number(process.env.CHANNELS_PORT) || 6001))]
}

// The session, before any module script runs (an inline script in <head>
// always runs before type="module" scripts).
export function sessionGlobal(session) {
  return ['SESSION', serializeForScript(session)]
}

// An error status the server decided for this navigation (abort(403), a
// crash, maintenance): { status, code, title, message, requestId, path }.
// @tylix/client's httpError() reads it, and the app renders its page from
// pages/errors/ (the same names as app/pages/errors/ in .tyx apps).
export function httpErrorGlobal(error) {
  return ['ERROR', serializeForScript(error)]
}

// Marks the page as server-rendered (so the client hydrates instead of
// rendering from scratch) and puts the data the render loaded in it, for
// useApi to pick up during hydration instead of fetching it again.
export function serverRenderGlobals(data) {
  return [
    ['SSR', 'true'],
    ['DATA', serializeForScript(data ?? {})],
  ]
}
