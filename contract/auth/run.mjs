// The auth conformance modules (`auth.core`, `auth.sessions`, `auth.mixed`;
// rfcs/0001-rust-backend.md step R3).
//
// One app (contract/auth/fixture + `tylix make:auth` + `tylix migrate`) on
// one SQLite database, served by Node (`tylix start`) and by Rust
// (crates/tylix/examples/auth_conformance.rs) at the same time:
//
//   auth.core      sign-up, email verification, login, /api/me, refresh
//                  (rotation, the grace for parallel tabs, reuse
//                  detection), logout, the login throttle
//   auth.sessions  the device list, revoking one, change-password,
//                  logout-all
//   auth.mixed     both servers on the same people: sign up on one and
//                  log in on the other, refresh a Node session on Rust and
//                  back, log out on one and be signed out on both, one
//                  login throttle
//
// Each core/sessions step states what the response must be, and every
// backend's responses must match Node's once tokens, ids and times are
// replaced by placeholders (status, headers, Set-Cookie and body).
//
//   node contract/auth/run.mjs              build, run both servers, every module
//   node contract/auth/run.mjs --keep       leave the work folder (path printed)

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const fixture = path.join(root, 'contract', 'auth', 'fixture')
const cli = path.join(root, 'packages', 'cli', 'src', 'index.js')
const args = process.argv.slice(2)
const flag = (name) => args.includes(name)

const ENV = {
  AUTH_SECRET: 'auth-conformance-secret-not-for-production-0123456789',
  DATABASE_DRIVER: 'sqlite',
  DATABASE_FILENAME: 'storage/auth.sqlite',
  STORE_DRIVER: 'database',
  MAIL_DRIVER: 'log',
  APP_URL: 'http://conformance.test',
  APP_NAME: 'Auth Conformance',
  CSP_MODE: 'enforce',
  APP_DEBUG: 'false',
  TRUST_PROXY: 'false',
  AUTO_PORT: 'false',
  LOG_LEVEL: 'error',
  WORKERS: '1',
  METRICS: 'false',
}

const { createTokenSigner, sha256Hex } = await import(pathToFileURL(path.join(root, 'packages', 'auth', 'src', 'index.js')).href)
const signer = createTokenSigner({ secret: ENV.AUTH_SECRET })

// ---- HTTP ------------------------------------------------------------------

function send(base, { method = 'GET', path: urlPath, headers = {}, body }) {
  const url = new URL(base)
  const all = { ...headers }
  let payload
  if (body !== undefined) {
    payload = typeof body === 'string' ? body : JSON.stringify(body)
    if (!('content-type' in all)) all['content-type'] = 'application/json'
    all['content-length'] = Buffer.byteLength(payload)
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ host: url.hostname, port: url.port, method, path: urlPath, headers: all, agent: false }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json
        try {
          json = text ? JSON.parse(text) : undefined
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, cookies: res.headers['set-cookie'] ?? [], text, json })
      })
      res.on('error', reject)
    })
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

// The cookies a response sets, as the browser would keep them: name -> value
// (an emptied cookie is removed). `jar` is updated in place.
function keep(jar, response) {
  for (const line of response.cookies) {
    const [pair, ...attrs] = line.split(';').map((s) => s.trim())
    const eq = pair.indexOf('=')
    const name = pair.slice(0, eq)
    const value = pair.slice(eq + 1)
    const pathAttr = attrs.find((a) => a.toLowerCase().startsWith('path='))?.slice(5) ?? '/'
    if (pathAttr === '/api/auth/refresh') continue // the legacy path, only ever expired
    if (value === '') delete jar[name]
    else jar[name] = value
  }
  return jar
}
const cookieHeader = (jar) => ({ cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') })

// ---- Checks ------------------------------------------------------------------

class Failed extends Error {}
function check(condition, message) {
  if (!condition) throw new Failed(message)
}
function eq(actual, expected, what) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Failed(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}
function json(r, status, body) {
  eq(r.status, status, 'status')
  eq(r.headers['content-type'], 'application/json', 'content-type')
  if (body !== undefined) eq(r.json, body, 'body')
}
function noContent(r) {
  eq(r.status, 204, 'status')
  eq(r.text, '', 'body')
}
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
function safeUser(user, { email, verified }) {
  eq(Object.keys(user), ['id', 'name', 'email', 'email_verified_at', 'created_at', 'updated_at'], 'user fields (no password)')
  check(Number.isInteger(user.id), 'user id')
  eq(user.email, email, 'email')
  check(ISO.test(user.created_at) && ISO.test(user.updated_at), 'timestamps are toISOString() text')
  check(verified ? ISO.test(user.email_verified_at) : user.email_verified_at === null, `email_verified_at ${user.email_verified_at}`)
}
// The cookies of a login or refresh: access (persistent: 15 minutes),
// refresh on /api/auth (persistent: 30 days), the legacy path expired.
function sessionCookies(r, { persistent = true, refresh = true } = {}) {
  const [access, refreshCookie, legacy] = r.cookies
  check(/^tylix_access_token=[\w-]+\.[\w-]+\.[\w-]+; /.test(access ?? ''), `access cookie ${access}`)
  check(access.endsWith(`${persistent ? '; Max-Age=900' : ''}; Path=/; HttpOnly; Secure; SameSite=Lax`), `access cookie attributes ${access}`)
  if (!refresh) return eq(r.cookies.length, 1, 'only the access cookie (parallel refresh)')
  eq(r.cookies.length, 3, 'cookies')
  check(/^tylix_refresh_token=[\w-]{22}\.[\w-]{43}; /.test(refreshCookie), `refresh cookie ${refreshCookie}`)
  if (persistent) {
    const age = Number(/Max-Age=(\d+)/.exec(refreshCookie)?.[1])
    check(age >= 2591990 && age <= 2592000, `refresh Max-Age ${age}`)
  } else check(!refreshCookie.includes('Max-Age'), 'a session cookie has no Max-Age')
  check(refreshCookie.endsWith('; Path=/api/auth; HttpOnly; Secure; SameSite=Lax; Priority=High'), `refresh cookie attributes ${refreshCookie}`)
  eq(legacy, 'tylix_refresh_token=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/api/auth/refresh; HttpOnly; Secure; SameSite=Lax', 'legacy refresh path expired')
}
const CLEARED = [
  'tylix_access_token=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; HttpOnly; Secure; SameSite=Lax',
  'tylix_refresh_token=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/api/auth; HttpOnly; Secure; SameSite=Lax',
  'tylix_refresh_token=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/api/auth/refresh; HttpOnly; Secure; SameSite=Lax',
]
const cleared = (r) => eq(r.cookies, CLEARED, 'cookies cleared')

async function verifyToken(user) {
  const eh = (await sha256Hex(`email-verify:${user.email}`)).slice(0, 32)
  return signer.sign({ uid: user.id, eh }, { type: 'email-verify', expiresIn: '24h' })
}

// ---- Normalized transcripts ------------------------------------------------

const TIME_KEYS = new Set(['created_at', 'updated_at', 'email_verified_at', 'createdAt', 'lastUsedAt', 'expiresAt'])
function normalizeValue(value, label, key) {
  if (Array.isArray(value)) return value.map((v) => normalizeValue(v, label))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalizeValue(v, label, k)]))
  if (key && TIME_KEYS.has(key) && typeof value === 'string') return '<time>'
  if (key === 'id') return typeof value === 'number' ? '<id>' : '<sid>'
  if (typeof value === 'string') return value.replaceAll(`${label}.`, 'X.').replace(/in \d+ seconds/, 'in N seconds')
  return value
}
function normalize(r, label) {
  const headers = {}
  for (const name of ['content-type', 'cache-control', 'retry-after', 'x-content-type-options', 'x-frame-options', 'content-security-policy']) {
    if (r.headers[name] !== undefined) headers[name] = name === 'retry-after' ? '<n>' : r.headers[name]
  }
  const cookies = r.cookies.map((c) =>
    c
      .replace(/^tylix_access_token=[^;]+/, (m) => (m.endsWith('=') ? m : 'tylix_access_token=<token>'))
      .replace(/^tylix_refresh_token=[^;]+/, (m) => (m.endsWith('=') ? m : 'tylix_refresh_token=<refresh>'))
      .replace(/^(tylix_refresh_token=<refresh>; Max-Age=)\d+/, '$1<age>'),
  )
  const body = r.json !== undefined ? normalizeValue(r.json, label) : r.text.replaceAll(`${label}.`, 'X.')
  return { status: r.status, headers, cookies, body }
}

// ---- Scenarios -------------------------------------------------------------

function recorder(target) {
  const transcript = new Map()
  let failed = 0
  let passed = 0
  async function step(id, req, expect) {
    let response
    try {
      response = await send(target.base, req)
      await expect(response)
      passed++
    } catch (err) {
      failed++
      console.log(`  ✘ ${id} (${target.label}): ${err instanceof Failed ? err.message : err.stack}`)
    }
    if (response) transcript.set(id, normalize(response, target.label))
    return response
  }
  return { step, transcript, counts: () => ({ failed, passed }) }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// auth.core and auth.sessions, against one backend.
async function scenario(target, db) {
  const { step, transcript, counts } = recorder(target)
  const L = target.label
  const email = `${L}.ann@example.com`
  const password = 'correct horse battery'
  const register = (body) => ({ method: 'POST', path: '/api/register', body })
  const login = (body, headers = {}) => ({ method: 'POST', path: '/api/login', body, headers })

  // Sign-up
  await step('auth.core.register-invalid', register({ email: 'nope', password: 'short', name: 5 }), (r) =>
    json(r, 422, { errors: { name: ['This field must be a string.'], email: ['Enter a valid email address.'], password: ['Password must be at least 8 characters.'] } }),
  )
  await step('auth.core.register-weak', register({ name: 'Ann', email, password: 'Password1!' }), (r) =>
    json(r, 422, { errors: { password: ['This password is too common. Choose something less predictable.'] } }),
  )
  const created = await step('auth.core.register', register({ name: 'Ann', email: email.toUpperCase(), password }), (r) => {
    json(r, 201)
    safeUser(r.json.user, { email, verified: false })
    eq(r.json.message, 'Registration successful. Check your email to verify your account before logging in.', 'message')
  })
  const user = created?.json?.user
  await step('auth.core.register-taken', register({ name: 'Ann', email, password }), (r) =>
    json(r, 422, { errors: { email: ['This email is already registered.'] } }),
  )
  if (user) {
    const jobs = db.prepare("SELECT job, payload, status, attempts, created_at FROM jobs WHERE payload = ?").all(JSON.stringify({ userId: user.id }))
    try {
      eq(jobs.length, 1, 'welcome email jobs')
      eq([jobs[0].job, jobs[0].status, jobs[0].attempts], ['SendWelcomeEmail', 'pending', 0], 'job')
      check(ISO.test(jobs[0].created_at), 'job created_at')
    } catch (err) {
      console.log(`  ✘ auth.core.register-queues-welcome (${L}): ${err.message}`)
    }
  }

  // Verification
  await step('auth.core.login-unverified', login({ email, password }), (r) =>
    json(r, 403, { error: 'Please verify your email before logging in.', code: 'EMAIL_NOT_VERIFIED' }),
  )
  await step('auth.core.verify-missing', { path: '/api/auth/verify-email' }, (r) => json(r, 400, { error: 'Missing verification token.' }))
  const wrongType = user ? await signer.sign({ uid: user.id }, { type: 'access', expiresIn: '1h' }) : 'x'
  await step('auth.core.verify-wrong-type', { path: `/api/auth/verify-email?token=${wrongType}` }, (r) =>
    json(r, 400, { error: 'Invalid or expired verification link.' }),
  )
  const otherEmail = user ? await signer.sign({ uid: user.id, eh: 'not-this-address' }, { type: 'email-verify', expiresIn: '1h' }) : 'x'
  await step('auth.core.verify-other-address', { path: `/api/auth/verify-email?token=${otherEmail}` }, (r) =>
    json(r, 400, { error: 'Invalid or expired verification link.' }),
  )
  const token = user ? await verifyToken(user) : 'x'
  await step('auth.core.verify', { path: `/api/auth/verify-email?token=${token}` }, (r) => json(r, 200, { ok: true, message: 'Email verified. You can now log in.' }))
  await step('auth.core.verify-page', { path: `/api/auth/verify-email?token=${token}`, headers: { accept: 'text/html', 'sec-fetch-dest': 'document' } }, (r) => {
    eq(r.status, 200, 'status')
    eq(r.headers['content-type'], 'text/html', 'content-type')
    check(r.text.includes('<h1>Email verified</h1>'), 'the success page')
  })

  // Login
  await step('auth.core.login-invalid', login({ email: '' }), (r) =>
    json(r, 422, { errors: { email: ['Enter your email address.'], password: ['Enter your password.'] } }),
  )
  await step('auth.core.login-wrong-password', login({ email, password: 'not the password' }), (r) => json(r, 401, { error: 'Invalid email or password.' }))
  await step('auth.core.login-unknown', login({ email: `${L}.nobody@example.com`, password }), (r) => json(r, 401, { error: 'Invalid email or password.' }))
  const jar = {}
  const signedIn = await step('auth.core.login', login({ email: email.toUpperCase(), password }, { 'user-agent': 'Device A' }), (r) => {
    json(r, 200)
    safeUser(r.json.user, { email, verified: true })
    sessionCookies(r)
  })
  if (signedIn) keep(jar, signedIn)
  await step('auth.core.login-not-remembered', login({ email, password, remember: false }, { 'user-agent': 'Device B' }), (r) => {
    json(r, 200)
    sessionCookies(r, { persistent: false })
  })

  // /api/me
  await step('auth.core.me', { path: '/api/me', headers: cookieHeader(jar) }, (r) => {
    json(r, 200)
    safeUser(r.json, { email, verified: true })
  })
  await step('auth.core.me-bearer', { path: '/api/me', headers: { authorization: `Bearer ${jar.tylix_access_token}` } }, (r) => json(r, 200))
  await step('auth.core.me-anonymous', { path: '/api/me' }, (r) => json(r, 401, { error: 'Not authenticated.' }))
  await step('auth.core.me-malformed', { path: '/api/me', headers: { cookie: 'tylix_access_token=nope' } }, (r) => json(r, 401, { error: 'Malformed token' }))
  await step('auth.core.me-wrong-type', { path: '/api/me', headers: { authorization: `Bearer ${token}` } }, (r) => json(r, 401, { error: 'Wrong token type' }))

  // Refresh
  await step('auth.core.refresh-missing', { method: 'POST', path: '/api/auth/refresh' }, (r) => {
    json(r, 401, { error: 'Refresh token invalid or expired.' })
    cleared(r)
  })
  const first = jar.tylix_refresh_token
  const refreshed = await step('auth.core.refresh', { method: 'POST', path: '/api/auth/refresh', headers: cookieHeader(jar) }, (r) => {
    json(r, 200, { ok: true })
    sessionCookies(r)
  })
  if (refreshed) keep(jar, refreshed)
  await step('auth.core.refresh-parallel-tab', { method: 'POST', path: '/api/auth/refresh', headers: { cookie: `tylix_refresh_token=${first}` } }, (r) => {
    json(r, 200, { ok: true })
    sessionCookies(r, { refresh: false })
  })
  await step('auth.core.me-after-refresh', { path: '/api/me', headers: cookieHeader(jar) }, (r) => json(r, 200))
  // The grace is over: the old token is a copy, and the session ends.
  const sid = first?.split('.')[0] ?? ''
  db.prepare('UPDATE auth_sessions SET rotated_at = ? WHERE sid = ?').run(new Date(Date.now() - 60_000).toISOString(), sid)
  await step('auth.core.refresh-reused', { method: 'POST', path: '/api/auth/refresh', headers: { cookie: `tylix_refresh_token=${first}` } }, (r) => {
    json(r, 401, { error: 'Refresh token invalid or expired.' })
    cleared(r)
    eq(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions WHERE sid = ?').get(sid).n, 0, 'sessions left')
  })
  await step('auth.core.refresh-after-reuse', { method: 'POST', path: '/api/auth/refresh', headers: cookieHeader(jar) }, (r) => json(r, 401))
  await step('auth.core.me-after-reuse', { path: '/api/me', headers: cookieHeader(jar) }, (r) => json(r, 401, { error: 'Session ended' }))

  // Logout
  const again = await step('auth.core.login-again', login({ email, password }, { 'user-agent': 'Device A' }), (r) => json(r, 200))
  const session = again ? keep({}, again) : {}
  await step('auth.core.logout', { method: 'POST', path: '/api/auth/logout', headers: cookieHeader(session) }, (r) => {
    noContent(r)
    cleared(r)
  })
  await step('auth.core.me-after-logout', { path: '/api/me', headers: cookieHeader(session) }, (r) => json(r, 401, { error: 'Session ended' }))
  await step('auth.core.refresh-after-logout', { method: 'POST', path: '/api/auth/refresh', headers: cookieHeader(session) }, (r) => json(r, 401))
  await step('auth.core.logout-anonymous', { method: 'POST', path: '/api/auth/logout' }, (r) => {
    noContent(r)
    cleared(r)
  })

  // Throttle: five failures for one account from one address, then 429.
  const locked = `${L}.locked@example.com`
  for (let i = 1; i <= 5; i++) {
    await step(`auth.core.throttle-failure-${i}`, login({ email: locked, password: 'wrong password' }), (r) => json(r, 401))
  }
  await step('auth.core.throttle-blocked', login({ email: locked, password: 'wrong password' }), (r) => {
    json(r, 429)
    check(/^Too many failed attempts\. Try again in \d+ seconds\.$/.test(r.json.error), r.json.error)
    check(Number(r.headers['retry-after']) > 0, 'retry-after')
  })

  // Sessions: two devices.
  const deviceA = {}
  const deviceB = {}
  keep(deviceA, (await step('auth.sessions.login-a', login({ email, password }, { 'user-agent': 'Device A' }), (r) => json(r, 200))) ?? { cookies: [] })
  await sleep(20)
  keep(deviceB, (await step('auth.sessions.login-b', login({ email, password }, { 'user-agent': 'Device B' }), (r) => json(r, 200))) ?? { cookies: [] })
  const listed = await step('auth.sessions.list', { path: '/api/auth/sessions', headers: cookieHeader(deviceA) }, (r) => {
    json(r, 200)
    // Earlier logins' sessions are still live too; the newest come first.
    const [b, a] = r.json.sessions
    eq([b.userAgent, b.current, a.userAgent, a.current], ['Device B', false, 'Device A', true], 'the two newest sessions')
    eq(Object.keys(a), ['id', 'current', 'createdAt', 'lastUsedAt', 'expiresAt', 'ip', 'userAgent'], 'session fields')
    check(ISO.test(a.createdAt) && ISO.test(a.lastUsedAt) && ISO.test(a.expiresAt), 'session times')
  })
  const sessionB = listed?.json?.sessions?.[0]?.id
  await step('auth.sessions.revoke-unknown', { method: 'DELETE', path: '/api/auth/sessions/nope', headers: cookieHeader(deviceA) }, (r) => json(r, 404, { error: 'Session not found.' }))
  await step('auth.sessions.revoke-other', { method: 'DELETE', path: `/api/auth/sessions/${sessionB}`, headers: cookieHeader(deviceA) }, (r) => {
    noContent(r)
    eq(r.cookies, [], 'no cookies change')
  })
  await step('auth.sessions.revoked-device', { path: '/api/me', headers: cookieHeader(deviceB) }, (r) => json(r, 401, { error: 'Session ended' }))
  await step('auth.sessions.revoke-anonymous', { method: 'DELETE', path: `/api/auth/sessions/${sessionB}` }, (r) => json(r, 401, { error: 'Not authenticated.' }))

  // change-password keeps this session and ends the others.
  keep(deviceB, (await step('auth.sessions.login-b-again', login({ email, password }, { 'user-agent': 'Device B' }), (r) => json(r, 200))) ?? { cookies: [] })
  const change = (body) => ({ method: 'POST', path: '/api/auth/change-password', headers: cookieHeader(deviceA), body })
  await step('auth.sessions.change-password-invalid', change({}), (r) =>
    json(r, 422, { errors: { currentPassword: ['Enter your current password.'], password: ['Choose a password.'] } }),
  )
  await step('auth.sessions.change-password-wrong', change({ currentPassword: 'nope', password: 'another long passphrase' }), (r) =>
    json(r, 422, { errors: { currentPassword: ['Your current password is incorrect.'] } }),
  )
  await step('auth.sessions.change-password-weak', change({ currentPassword: password, password: 'abcdefgh' }), (r) =>
    json(r, 422, { errors: { password: ['Avoid repeated or sequential characters.'] } }),
  )
  await step('auth.sessions.change-password', change({ currentPassword: password, password: 'another long passphrase' }), (r) =>
    json(r, 200, { ok: true, message: 'Password changed. You have been signed out on other devices.' }),
  )
  await step('auth.sessions.after-change-this-device', { path: '/api/auth/sessions', headers: cookieHeader(deviceA) }, (r) => {
    json(r, 200)
    eq(r.json.sessions.map((s) => s.current), [true], 'only this session is left')
  })
  await step('auth.sessions.after-change-other-device', { path: '/api/me', headers: cookieHeader(deviceB) }, (r) => json(r, 401, { error: 'Session ended' }))
  await step('auth.sessions.old-password', login({ email, password }), (r) => json(r, 401))

  // logout-all
  await step('auth.sessions.logout-all', { method: 'POST', path: '/api/auth/logout-all', headers: cookieHeader(deviceA) }, (r) => {
    noContent(r)
    cleared(r)
  })
  await step('auth.sessions.after-logout-all', { path: '/api/me', headers: cookieHeader(deviceA) }, (r) => json(r, 401, { error: 'Session ended' }))
  await step('auth.sessions.none-left', login({ email, password: 'another long passphrase' }), (r) => json(r, 200))

  return { transcript, ...counts() }
}

// auth.mixed: both servers on the same people.
async function mixed(node, rust, db) {
  let failed = 0
  let passed = 0
  async function step(id, target, req, expect) {
    try {
      const r = await send(target.base, req)
      await expect(r)
      passed++
      return r
    } catch (err) {
      failed++
      console.log(`  ✘ ${id}: ${err instanceof Failed ? err.message : err.stack}`)
      return null
    }
  }
  const password = 'correct horse battery'

  // Signed up on Rust, verified and logged in on Node, and back.
  const bob = (await step('auth.mixed.register-on-rust', rust, { method: 'POST', path: '/api/register', body: { name: 'Bob', email: 'mixed.bob@example.com', password } }, (r) => json(r, 201)))?.json?.user
  if (bob) {
    const job = db.prepare('SELECT job, status, attempts FROM jobs WHERE payload = ?').get(JSON.stringify({ userId: bob.id }))
    if (job?.job === 'SendWelcomeEmail') passed++
    else {
      failed++
      console.log('  ✘ auth.mixed.rust-queues-welcome: no SendWelcomeEmail job for the Rust sign-up')
    }
  }
  const bobToken = bob ? await verifyToken(bob) : 'x'
  await step('auth.mixed.verify-on-node', node, { path: `/api/auth/verify-email?token=${bobToken}` }, (r) => json(r, 200))
  const jar = {}
  const nodeLogin = await step('auth.mixed.rust-hash-on-node', node, { method: 'POST', path: '/api/login', body: { email: 'mixed.bob@example.com', password } }, (r) => json(r, 200))
  if (nodeLogin) keep(jar, nodeLogin)
  const meNode = await step('auth.mixed.me-on-node', node, { path: '/api/me', headers: cookieHeader(jar) }, (r) => json(r, 200))
  await step('auth.mixed.node-token-on-rust', rust, { path: '/api/me', headers: cookieHeader(jar) }, (r) => json(r, 200, meNode?.json))
  const r1 = await step('auth.mixed.refresh-node-session-on-rust', rust, { method: 'POST', path: '/api/auth/refresh', headers: cookieHeader(jar) }, (r) => {
    json(r, 200, { ok: true })
    sessionCookies(r)
  })
  if (r1) keep(jar, r1)
  await step('auth.mixed.rust-token-on-node', node, { path: '/api/me', headers: cookieHeader(jar) }, (r) => json(r, 200, meNode?.json))
  const r2 = await step('auth.mixed.refresh-rust-rotation-on-node', node, { method: 'POST', path: '/api/auth/refresh', headers: cookieHeader(jar) }, (r) => json(r, 200, { ok: true }))
  if (r2) keep(jar, r2)
  await step('auth.mixed.sessions-on-rust', rust, { path: '/api/auth/sessions', headers: cookieHeader(jar) }, (r) => {
    json(r, 200)
    eq(r.json.sessions.map((s) => s.current), [true], 'one session, this one')
  })
  await step('auth.mixed.logout-on-rust', rust, { method: 'POST', path: '/api/auth/logout', headers: cookieHeader(jar) }, (r) => noContent(r))
  await step('auth.mixed.signed-out-on-node', node, { path: '/api/me', headers: cookieHeader(jar) }, (r) => json(r, 401, { error: 'Session ended' }))
  await step('auth.mixed.refresh-on-node-after-rust-logout', node, { method: 'POST', path: '/api/auth/refresh', headers: cookieHeader(jar) }, (r) => json(r, 401))

  // Signed up on Node, logged in on Rust.
  const cy = (await step('auth.mixed.register-on-node', node, { method: 'POST', path: '/api/register', body: { name: 'Cy', email: 'mixed.cy@example.com', password } }, (r) => json(r, 201)))?.json?.user
  const cyToken = cy ? await verifyToken(cy) : 'x'
  await step('auth.mixed.verify-on-rust', rust, { path: `/api/auth/verify-email?token=${cyToken}` }, (r) => json(r, 200))
  const cyJar = {}
  const rustLogin = await step('auth.mixed.node-hash-on-rust', rust, { method: 'POST', path: '/api/login', body: { email: 'mixed.cy@example.com', password } }, (r) => json(r, 200))
  if (rustLogin) keep(cyJar, rustLogin)
  await step('auth.mixed.rust-session-on-node', node, { path: '/api/me', headers: cookieHeader(cyJar) }, (r) => {
    json(r, 200)
    eq(r.json.email, 'mixed.cy@example.com', 'email')
  })
  await step('auth.mixed.change-password-on-node', node, { method: 'POST', path: '/api/auth/change-password', headers: cookieHeader(cyJar), body: { currentPassword: password, password: 'brand new passphrase' } }, (r) => json(r, 200))
  await step('auth.mixed.new-password-on-rust', rust, { method: 'POST', path: '/api/login', body: { email: 'mixed.cy@example.com', password: 'brand new passphrase' } }, (r) => json(r, 200))

  // One throttle: failures on either server count together.
  const dee = { email: 'mixed.dee@example.com', password: 'wrong password' }
  for (const [i, target] of [node, node, node, rust, rust].entries()) {
    await step(`auth.mixed.throttle-failure-${i + 1}`, target, { method: 'POST', path: '/api/login', body: dee }, (r) => json(r, 401))
  }
  await step('auth.mixed.throttle-blocked-on-node', node, { method: 'POST', path: '/api/login', body: dee }, (r) => json(r, 429))
  await step('auth.mixed.throttle-blocked-on-rust', rust, { method: 'POST', path: '/api/login', body: dee }, (r) => json(r, 429))

  return { failed, passed }
}

// ---- Servers ---------------------------------------------------------------

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
    server.on('error', reject)
  })
}

function run(cmd, cmdArgs, opts) {
  const result = spawnSync(cmd, cmdArgs, { stdio: 'pipe', encoding: 'utf8', ...opts })
  if (result.status !== 0) throw new Error(`${cmd} ${cmdArgs.join(' ')} failed (${result.status}):\n${result.stdout}\n${result.stderr}`)
  return result.stdout
}

function prepare(dir) {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.cpSync(fixture, dir, { recursive: true })
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'dir')
  fs.mkdirSync(path.join(dir, 'storage'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.env'), Object.entries(ENV).map(([k, v]) => `${k}=${v}`).join('\n') + '\n')
  const env = { ...process.env, NODE_ENV: 'development' }
  run(process.execPath, [cli, 'make:auth'], { cwd: dir, env })
  run(process.execPath, [cli, 'migrate'], { cwd: dir, env })
}

function cargo() {
  return spawnSync('cargo', ['--version']).status === 0 ? 'cargo' : path.join(os.homedir(), '.cargo', 'bin', 'cargo')
}

function startServer(label, cmd, cmdArgs, { cwd, port }) {
  const child = spawn(cmd, cmdArgs, { cwd, env: { ...process.env, ...ENV, NODE_ENV: 'production', PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] })
  child.output = ''
  child.stdout.on('data', (d) => (child.output += d))
  child.stderr.on('data', (d) => (child.output += d))
  return { label, base: `http://127.0.0.1:${port}`, child }
}

async function waitUntilUp(target) {
  const started = Date.now()
  while (Date.now() - started < 60000) {
    if (target.child.exitCode !== null) throw new Error(`${target.label} exited with ${target.child.exitCode}:\n${target.child.output}`)
    try {
      if ((await send(target.base, { path: '/health' })).status === 200) return
    } catch {}
    await sleep(200)
  }
  throw new Error(`${target.label} did not answer /health within 60 s:\n${target.child.output}`)
}

// ---- Main ------------------------------------------------------------------

const dir = process.env.TYLIX_AUTH_DIR ?? fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-auth-'))
const targets = []
let exitCode = 0
try {
  console.log(`Auth conformance (contract/auth), app in ${dir}`)
  prepare(dir)
  run(cargo(), ['build', '-q', '--manifest-path', path.join(root, 'crates', 'Cargo.toml'), '-p', 'tylix', '--example', 'auth_conformance'])
  const node = startServer('node', process.execPath, [cli, 'start'], { cwd: dir, port: await freePort() })
  const rust = startServer('rust', path.join(root, 'crates', 'target', 'debug', 'examples', 'auth_conformance'), ['--app', dir], { cwd: dir, port: await freePort() })
  targets.push(node, rust)
  for (const t of targets) await waitUntilUp(t)
  const db = new DatabaseSync(path.join(dir, ENV.DATABASE_FILENAME))

  const results = []
  for (const t of targets) {
    const result = await scenario(t, db)
    results.push({ target: t, ...result })
    console.log(`${result.failed === 0 ? '✔' : '✘'} ${t.label}: ${result.passed}/${result.passed + result.failed} auth.core + auth.sessions steps`)
    if (result.failed > 0) exitCode = 1
  }

  const reference = results[0].transcript
  for (const r of results.slice(1)) {
    let differ = 0
    for (const [id, expected] of reference) {
      const got = r.transcript.get(id)
      if (JSON.stringify(got) !== JSON.stringify(expected)) {
        differ++
        console.log(`  ✘ ${id} (${r.target.label} vs node):\n      got  ${JSON.stringify(got)}\n      node ${JSON.stringify(expected)}`)
      }
    }
    console.log(`${differ === 0 ? '✔' : '✘'} ${r.target.label} matches node on ${reference.size - differ}/${reference.size} steps`)
    if (differ > 0) exitCode = 1
  }

  const m = await mixed(node, rust, db)
  console.log(`${m.failed === 0 ? '✔' : '✘'} auth.mixed: ${m.passed}/${m.passed + m.failed} steps`)
  if (m.failed > 0) exitCode = 1
  db.close()
} catch (err) {
  console.error(err)
  exitCode = 1
} finally {
  for (const t of targets) t.child.kill('SIGTERM')
  if (exitCode !== 0) for (const t of targets) if (t.child.output.trim()) console.log(`--- ${t.label} output ---\n${t.child.output.slice(-3000)}`)
  if (flag('--keep') || process.env.TYLIX_AUTH_DIR) console.log(`Kept ${dir}`)
  else fs.rmSync(dir, { recursive: true, force: true })
}
process.exit(exitCode)
