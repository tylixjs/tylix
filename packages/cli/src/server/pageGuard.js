// The server's check of a page's `permissions` block, for client
// navigation (contract/pages/guards.md). When a navigation fetch
// (X-Tylix-Navigation) asks for a page with a `permissions` block, in an
// app with roles and permissions (app/permissions), the server checks the
// visitor before sending the page:
//   - not signed in: 401 { error, guard: "login", redirect: "/login?next=…" }
//   - signed in without every permission:
//       403 { error, guard: "forbidden", required: [...] }
//   - the check itself failed: 500 { error }
// so the router engine moves to the login page or shows the forbidden
// screen without a full load. A plain document load is unchanged: the
// page checks in the browser, as before.
//
// It asks the app's own GET /api/me in-process, with the visitor's
// cookies, and checks its `access` snapshot by the rules the browser uses
// (can() in runtime/permissions.js, matches() in @tylix/permissions), so
// both always agree. Rust and Go do the same.
import { createInProcessRequest } from '../frontend/session.js'

export const LOGIN_PATH = '/login'

export function isNavigationFetch(req) {
  return Boolean(req.headers?.['x-tylix-navigation'])
}

// `grant` covers `requested`: `*` is everything; a trailing `*` covers one
// or more segments, a `*` elsewhere exactly one; `a,b` is either.
export function permissionMatches(grant, requested) {
  if (typeof grant !== 'string' || typeof requested !== 'string') return false
  if (grant === requested || grant === '*') return true
  const g = grant.split('.')
  const r = requested.split('.')
  for (let i = 0; i < g.length; i++) {
    const seg = g[i]
    const last = i === g.length - 1
    if (seg === '*') {
      if (i >= r.length) return false
      if (last) return true
      if (r[i] === '') return false
      continue
    }
    if (i >= r.length) return false
    if (seg.includes(',')) {
      if (!seg.split(',').map((x) => x.trim()).includes(r[i])) return false
    } else if (seg !== r[i]) {
      return false
    }
  }
  return g.length === r.length
}

export function accessAllows(access, permission) {
  if (!access || typeof access !== 'object') return false
  if (access.superAdmin === true) return true
  for (const d of Array.isArray(access.denied) ? access.denied : []) if (permissionMatches(d, permission)) return false
  for (const p of Array.isArray(access.permissions) ? access.permissions : []) if (permissionMatches(p, permission)) return true
  return false
}

// The answer to a navigation fetch the guard stops: { status, body }.
export function guardAnswer(kind, { url = '/', required = [] } = {}) {
  if (kind === 'login') {
    return { status: 401, body: { error: 'Not authenticated.', guard: 'login', redirect: `${LOGIN_PATH}?next=${encodeURIComponent(url)}` } }
  }
  if (kind === 'forbidden') {
    return { status: 403, body: { error: "You don't have access to this page.", guard: 'forbidden', required } }
  }
  return { status: 500, body: { error: "Couldn't check your access." } }
}

// check(req, required) -> null (send the page) or { status, body }.
export function createPageGuard(router) {
  const request = createInProcessRequest(router)
  return async function check(req, required) {
    if (!required?.length) return null
    const headers = { accept: 'application/json' }
    for (const name of ['cookie', 'authorization']) if (req.headers?.[name]) headers[name] = req.headers[name]
    const me = await request({ method: 'GET', url: '/api/me', headers, ip: req.ip, secure: req.secure })
    const url = String(req.url ?? '/')
    if (me.status === 401) return guardAnswer('login', { url })
    if (me.status !== 200 || !me.data || typeof me.data !== 'object') return guardAnswer('error')
    if (required.every((p) => accessAllows(me.data.access, p))) return null
    return guardAnswer('forbidden', { required })
  }
}

// Sends a guard's answer: JSON, never cached.
export function sendGuardAnswer(res, answer) {
  res.statusCode = answer.status
  if (typeof res.status === 'function') res.status(answer.status)
  res.setHeader('Content-Type', 'application/json')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(answer.body))
}
