// The auth conformance modules (`auth.core`, `auth.sessions`, `auth.mixed`;
// rfcs/0001-rust-backend.md step R3).
//
// One app (contract/auth/fixture + `tylix make:auth` + `tylix migrate`) on
// one SQLite database, served by Node (`tylix start`) and by every other
// backend's fixture (Rust: crates/tylix/examples/auth_conformance.rs) at
// the same time:
//
//   auth.core      sign-up, email verification, login, /api/me, refresh
//                  (rotation, the grace for parallel tabs, reuse
//                  detection), logout, the login throttle
//   auth.sessions  the device list, revoking one, change-password,
//                  logout-all
//   auth.mixed     Node and each other backend on the same people: sign up
//                  on one and log in on the other, refresh a Node session there and
//                  back, log out on one and be signed out on both, one
//                  login throttle, a reset link mailed by one and used on
//                  the other
//   auth.password  forgot / reset password and resending the verification
//                  link, through the mail the app sends (MAIL_DRIVER=log,
//                  read back from mail_logs)
//   auth.extras    legacy two-part tokens, roles and permissions on
//                  /api/me (tylix make:permissions), social sign-in up to
//                  the provider (providers list, consent redirect, state
//                  cookie, failed callbacks)
//   auth.signin    a sign-in link by email (works once, claims an account
//                  nobody verified), passkeys (a software device,
//                  authenticator.mjs), recent activity and the mails about
//                  it, an OpenID Connect provider (provider.mjs), Apple's
//                  form post; and across backends in auth.mixed
//   auth.mfa       two-factor sign-in: turning it on, the second step after
//                  a password, a link and a provider (not a passkey), codes
//                  that work once, recovery codes, five tries, turning it
//                  off; and across backends in auth.mixed
//   auth.permissions
//                  routes behind permissions (the fixture's app/routes/
//                  conformance.js): default and assigned roles,
//                  inheritance, grants in a team, expired grants, denies
//   auth.pages     pages with a `permissions` block on client navigation
//                  (contract/pages/guards.md): signed out, a bad token,
//                  allowed, forbidden, a wildcard grant
//
//   auth.read-only every server started again with TYLIX_DB_READ_ONLY=1
//                  (`tylix tinker --read-only`): it reads the same people
//                  and sessions, and a request that writes answers 500 and
//                  changes nothing
//
// Each core/sessions step states what the response must be, and every
// backend's responses must match Node's once tokens, ids and times are
// replaced by placeholders (status, headers, Set-Cookie and body).
//
//   node contract/auth/run.mjs                 build, run both servers, every module (SQLite)
//   node contract/auth/run.mjs --db postgres   on PostgreSQL (TYLIX_TEST_POSTGRES=postgres://...)
//   node contract/auth/run.mjs --db all        SQLite, then every database with a URL set
//                                              (TYLIX_TEST_MYSQL, TYLIX_TEST_MARIADB, TYLIX_TEST_POSTGRES,
//                                              TYLIX_TEST_COCKROACH)
//   node contract/auth/run.mjs --only rust     Node plus the backends named (default: every
//                                              backend in contract/lib/backends.mjs)
//   node contract/auth/run.mjs --keep          leave the work folder (path printed)
//
// Each run on a server database uses a fresh database (dropped after).

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { selectBackends } from '../lib/backends.mjs'
import { Authenticator } from './authenticator.mjs'
import { startProvider } from './provider.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const fixture = path.join(root, 'contract', 'auth', 'fixture')
const cli = path.join(root, 'packages', 'cli', 'src', 'index.js')
const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const option = (name) => {
  const i = args.indexOf(name)
  return i === -1 ? undefined : args[i + 1]
}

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
  // warn: the failed sign-in lines auth.mixed reads.
  LOG_LEVEL: 'warn',
  WORKERS: '1',
  METRICS: 'false',
  // Social sign-in: GitHub configured (the flow is checked up to the
  // provider), Google not.
  GITHUB_CLIENT_ID: 'conformance-github-client',
  GITHUB_CLIENT_SECRET: 'conformance-github-secret',
  // An OpenID Connect provider (provider.mjs; OIDC_ISSUER is set once it
  // listens), and Apple as far as its consent page.
  OIDC_CLIENT_ID: 'conformance oidc',
  OIDC_CLIENT_SECRET: 'conformance:oidc/secret',
  OIDC_NAME: 'Staff',
  APPLE_CLIENT_ID: 'test.conformance.web',
  APPLE_TEAM_ID: 'TEAM123456',
  APPLE_KEY_ID: 'KEY1234567',
  APPLE_PRIVATE_KEY: 'not-used-before-the-token-exchange',
  // mysql2 and pg read DATETIME/TIMESTAMP in the process's time zone; the
  // ORM writes UTC.
  TZ: 'UTC',
}

const { createTokenSigner, generateTotp, sha256Hex, signToken } = await import(pathToFileURL(path.join(root, 'packages', 'auth', 'src', 'index.js')).href)
const { createAdapter } = await import(pathToFileURL(path.join(root, 'packages', 'orm', 'src', 'index.js')).href)
const { prepareBackendConfig } = await import(pathToFileURL(path.join(root, 'packages', 'cli', 'src', 'server', 'backends', 'compiled.js')).href)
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
  eq(Object.keys(user).filter((k) => k !== 'access'), ['id', 'name', 'email', 'email_verified_at', 'created_at', 'updated_at'], 'user fields (no password)')
  check(Number.isInteger(user.id), 'user id')
  eq(user.email, email, 'email')
  check(ISO.test(user.created_at) && ISO.test(user.updated_at), 'timestamps are toISOString() text')
  check(verified ? ISO.test(user.email_verified_at) : user.email_verified_at === null, `email_verified_at ${user.email_verified_at}`)
}
// The cookies of a login or refresh: access (persistent: 15 minutes),
// refresh on /api/auth (persistent: 30 days), the legacy path expired.
// A sign-in also sets the cookie that names the browser (auth.device).
function sessionCookies(r, { persistent = true, refresh = true, device = true } = {}) {
  const [access, refreshCookie, legacy] = r.cookies
  check(/^tylix_access_token=[\w-]+\.[\w-]+\.[\w-]+; /.test(access ?? ''), `access cookie ${access}`)
  check(access.endsWith(`${persistent ? '; Max-Age=900' : ''}; Path=/; HttpOnly; Secure; SameSite=Lax`), `access cookie attributes ${access}`)
  if (!refresh) return eq(r.cookies.length, 1, 'only the access cookie (parallel refresh)')
  eq(r.cookies.length, device ? 4 : 3, 'cookies')
  if (device) check(/^__Host-auth\.device=[\w-]{32}; Max-Age=31536000; Path=\/; HttpOnly; Secure; SameSite=Lax$/.test(r.cookies[3]), `device cookie ${r.cookies[3]}`)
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

const TIME_KEYS = new Set(['confirmedAt', 'created_at', 'updated_at', 'email_verified_at', 'createdAt', 'lastUsedAt', 'expiresAt', 'at'])
function normalizeValue(value, label, key) {
  if (key === 'recoveryCodes') return value.map((code) => code.replace(/[A-Z0-9]/g, 'A'))
  if (Array.isArray(value)) return value.map((v) => normalizeValue(v, label))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalizeValue(v, label, k)]))
  if (key && TIME_KEYS.has(key) && typeof value === 'string') return '<time>'
  if (key === 'challenge') return '<challenge>'
  if (key === 'secret') return '<secret>'
  if (key === 'uri') return value.replace(/secret=[^&]+/, 'secret=<secret>').replace(label, 'X')
  if (key === 'id') return typeof value === 'number' ? '<id>' : '<sid>'
  if (typeof value === 'string') return value.replaceAll(`${label}.`, 'X.').replace(/in \d+ seconds/, 'in N seconds')
  return value
}
function normalize(r, label) {
  const headers = {}
  for (const name of ['content-type', 'cache-control', 'retry-after', 'x-content-type-options', 'x-frame-options', 'content-security-policy']) {
    if (r.headers[name] !== undefined) headers[name] = name === 'retry-after' ? '<n>' : r.headers[name]
  }
  if (r.headers.location !== undefined) {
    headers.location = r.headers.location
      .replace(/([?&](state|code_challenge)=)[^&]+/g, '$1<random>')
      .replace(/([?&]nonce=)[^&]+/, '$1<random>')
      .replace(/redirect_uri=http%3A%2F%2F127\.0\.0\.1%3A\d+/, 'redirect_uri=<host>')
  }
  const cookies = r.cookies.map((c) =>
    c
      .replace(/^((?:__Host-)?auth\.(?:oauth|passkey|device|two-factor))=[^;]+/, (m, name) => (m.endsWith('=') ? m : `${name}=<sealed>`))
      .replace(/^tylix_access_token=[^;]+/, (m) => (m.endsWith('=') ? m : 'tylix_access_token=<token>'))
      .replace(/^tylix_refresh_token=[^;]+/, (m) => (m.endsWith('=') ? m : 'tylix_refresh_token=<refresh>'))
      .replace(/^(tylix_refresh_token=<refresh>; Max-Age=)\d+/, '$1<age>'),
  )
  const body = r.json !== undefined ? normalizeValue(r.json, label) : r.text.replaceAll(`${label}.`, 'X.').replace(/token=[\w.-]+/g, 'token=<token>')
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
// Tries are counted per quarter of an hour. Steps that use them up wait
// for the next one when this one is about to end.
async function roomInWindow(ms = 5000) {
  const left = 15 * 60_000 - (Date.now() % (15 * 60_000))
  if (left < ms) await sleep(left + 50)
}

// auth.core and auth.sessions, against one backend.
// The servers share one store and, from here, one client IP, so the
// per-IP route limits (forgot-password: 10 per 15 minutes, register: 20 an
// hour; keys "<app>:ratelimit:...") would add up across backends. Each
// scenario starts from zero. The login throttle (keys "<app>:rl:...") is
// per address, and addresses carry the backend's name, so it is left
// alone. The table appears on first use.
// `key` is a reserved word in MySQL: quoted per dialect, or the delete
// fails there and the limits carry over from one backend's run to the
// next. The store's table appears with its first write.
async function resetRouteLimits(db) {
  const key = ['mysql', 'mariadb'].includes(ENV.DATABASE_DRIVER) ? '`key`' : '"key"'
  await db.run(`DELETE FROM tylix_store WHERE ${key} LIKE '%ratelimit:%'`).catch((err) => {
    if (!/no such table|doesn't exist|does not exist/i.test(err.message)) throw err
  })
}

async function scenario(target, db) {
  await resetRouteLimits(db)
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
    const jobs = await db.all('SELECT job, payload, status, attempts, created_at FROM jobs WHERE payload = ?', [JSON.stringify({ userId: user.id })])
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
    sessionCookies(r, { device: false })
  })
  if (refreshed) keep(jar, refreshed)
  await step('auth.core.refresh-parallel-tab', { method: 'POST', path: '/api/auth/refresh', headers: { cookie: `tylix_refresh_token=${first}` } }, (r) => {
    json(r, 200, { ok: true })
    sessionCookies(r, { refresh: false })
  })
  await step('auth.core.me-after-refresh', { path: '/api/me', headers: cookieHeader(jar) }, (r) => json(r, 200))
  // The grace is over: the old token is a copy, and the session ends.
  const sid = first?.split('.')[0] ?? ''
  await db.run('UPDATE auth_sessions SET rotated_at = ? WHERE sid = ?', [new Date(Date.now() - 60_000).toISOString(), sid])
  await step('auth.core.refresh-reused', { method: 'POST', path: '/api/auth/refresh', headers: { cookie: `tylix_refresh_token=${first}` } }, async (r) => {
    json(r, 401, { error: 'Refresh token invalid or expired.' })
    cleared(r)
    eq(Number((await db.get('SELECT COUNT(*) AS n FROM auth_sessions WHERE sid = ?', [sid])).n), 0, 'sessions left')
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
  await roomInWindow()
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
  // MySQL and MariaDB DATETIMEs keep whole seconds: B must be a second newer.
  await sleep(['mysql', 'mariadb'].includes(ENV.DATABASE_DRIVER) ? 1100 : 20)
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

  // ---- auth.password: through the mail the app sends ----------------------
  const forgot = (body) => ({ method: 'POST', path: '/api/auth/forgot-password', body })
  const reset = (body) => ({ method: 'POST', path: '/api/auth/reset-password', body })
  const forgotAnswer = { ok: true, message: 'If that email is registered, a reset link has been sent.' }
  await step('auth.password.forgot-invalid', forgot({}), (r) => json(r, 422, { errors: { email: ['Enter your email address.'] } }))
  await step('auth.password.forgot-unknown', forgot({ email: `${L}.nobody@example.com` }), (r) => json(r, 200, forgotAnswer))
  const before = await mailCount(db, email, 'Reset your password')
  await step('auth.password.forgot', forgot({ email: email.toUpperCase() }), (r) => json(r, 200, forgotAnswer))
  const resetMail = await waitForMail(db, email, 'Reset your password', before)
  const resetToken = /reset-password\?token=([0-9a-f]{64})&email=/.exec(resetMail)?.[1] ?? ''
  try {
    check(resetMail.includes(`${ENV.APP_URL}/reset-password?token=`), `a reset link in the mail: ${resetMail.slice(0, 200)}`)
    check(resetMail.includes(`&email=${encodeURIComponent(email)}`), 'the address in the link')
  } catch (err) {
    console.log(`  ✘ auth.password.mail (${L}): ${err.message}`)
  }
  const newPassword = 'a fresh long passphrase'
  await step('auth.password.reset-invalid', reset({}), (r) =>
    json(r, 422, { errors: { email: ['Enter your email address.'], token: ['This reset link is incomplete.'], password: ['Choose a password.'] } }),
  )
  await step('auth.password.reset-bad-token', reset({ email, token: '0'.repeat(64), password: newPassword }), (r) => json(r, 400, { error: 'Invalid or expired reset link.' }))
  await step('auth.password.reset-unknown-email', reset({ email: `${L}.nobody@example.com`, token: resetToken, password: newPassword }), (r) => json(r, 400, { error: 'Invalid or expired reset link.' }))
  await step('auth.password.reset-weak', reset({ email, token: resetToken, password: 'abcdefgh' }), (r) =>
    json(r, 422, { errors: { password: ['Avoid repeated or sequential characters.'] } }),
  )
  await step('auth.password.reset', reset({ email, token: resetToken, password: newPassword }), (r) => {
    json(r, 200, { ok: true, message: 'Password updated. Please log in again.' })
    cleared(r)
  })
  await step('auth.password.reset-used', reset({ email, token: resetToken, password: newPassword }), (r) => json(r, 400, { error: 'Invalid or expired reset link.' }))
  await step('auth.password.login-after-reset', login({ email, password: newPassword }), (r) => json(r, 200))

  const dee = `${L}.dee@example.com`
  const resend = (body) => ({ method: 'POST', path: '/api/auth/resend-verification', body })
  await step('auth.password.resend-invalid', resend({ email: 'x' }), (r) => json(r, 422, { errors: { email: ['Enter a valid email address.'] } }))
  const deeUser = (await step('auth.password.register-dee', register({ name: 'Dee', email: dee, password }), (r) => json(r, 201)))?.json?.user
  const verifyMails = await mailCount(db, dee, 'Verify your email')
  await step('auth.password.resend', resend({ email: dee }), (r) =>
    json(r, 200, { ok: true, message: 'If that email needs verifying, a new link has been sent.' }),
  )
  const verifyMail = await waitForMail(db, dee, 'Verify your email', verifyMails)
  const link = /\/api\/auth\/verify-email\?token=([\w.-]+)/.exec(verifyMail)?.[1] ?? 'x'
  await step('auth.password.resent-link-verifies', { path: `/api/auth/verify-email?token=${link}` }, (r) =>
    json(r, 200, { ok: true, message: 'Email verified. You can now log in.' }),
  )

  // ---- auth.extras ------------------------------------------------------------
  // Two-part tokens of controllers made before 1.5.
  const legacy = (payload, opts, secret = ENV.AUTH_SECRET) => ({ path: '/api/me', headers: { authorization: `Bearer ${signToken(payload, secret, opts)}` } })
  const uid = user?.id ?? 0
  await step('auth.extras.legacy-token', legacy({ userId: uid }, { expiresInSeconds: 600 }), (r) => {
    json(r, 200)
    eq(r.json.email, email, 'email')
  })
  await step('auth.extras.legacy-no-expiry', legacy({ userId: uid }), (r) => json(r, 401, { error: 'Token has no expiry' }))
  await step('auth.extras.legacy-purpose', legacy({ userId: uid, purpose: 'reset' }, { expiresInSeconds: 600 }), (r) => json(r, 401, { error: 'Wrong token type' }))
  await step('auth.extras.legacy-other-secret', legacy({ userId: uid }, { expiresInSeconds: 600 }, 'not-the-app-secret-0123456789abcdefghij'), (r) =>
    json(r, 401, { error: 'Invalid signature' }),
  )

  // Roles and permissions: /api/me carries the access snapshot. (Dee, whose
  // access no server has read yet: Node keeps snapshots for 30 s.)
  await db.run("INSERT INTO model_has_roles (subject_type, subject_id, role, team, expires_at) VALUES ('user', ?, 'editor', NULL, NULL)", [String(deeUser?.id ?? 0)])
  const roleJar = keep({}, (await step('auth.extras.login-editor', login({ email: dee, password }), (r) => json(r, 200))) ?? { cookies: [] })
  await step('auth.extras.me-access', { path: '/api/me', headers: cookieHeader(roleJar) }, (r) => {
    json(r, 200)
    eq(r.json.access?.roles, ['editor', 'member'], 'roles (assigned, inherited and default)')
    check(r.json.access.permissions.includes('posts.*'), 'editor permissions')
    eq(r.json.access.superAdmin, false, 'superAdmin')
  })

  // ---- auth.permissions -------------------------------------------------------
  // Ann has the default role (member: posts.view, posts.create) and, only
  // in some teams, more. Her global access may already be cached (Node
  // keeps snapshots 30 s), so only team grants are added, before any
  // team's access is read.
  const annId = String(user?.id ?? 0)
  const grant = (permission, effect, team, expiresAt) =>
    db.run("INSERT INTO model_has_permissions (subject_type, subject_id, permission, effect, team, expires_at) VALUES ('user', ?, ?, ?, ?, ?)", [annId, permission, effect, team, expiresAt])
  const assign = (role, team, expiresAt) =>
    db.run("INSERT INTO model_has_roles (subject_type, subject_id, role, team, expires_at) VALUES ('user', ?, ?, ?, ?)", [annId, role, team, expiresAt])
  await grant('users.view', 'allow', 'acme', null)
  await grant('users.view', 'allow', 'old', '2000-01-01T00:00:00.000Z')
  await assign('admin', 'staff', '2100-01-01T00:00:00.000Z')
  await assign('admin', 'blocked', null)
  await grant('users.view', 'deny', 'blocked', null)
  const annJar = keep({}, (await step('auth.permissions.login', login({ email, password: newPassword }), (r) => json(r, 200))) ?? { cookies: [] })
  const as = (jar, method, urlPath) => ({ method, path: urlPath, headers: cookieHeader(jar) })
  const denied = (required) => (r) => json(r, 403, { error: 'You do not have permission to do that.', required })
  const allowed = (r) => json(r, 200, { ok: true })
  await step('auth.permissions.no-session', { method: 'POST', path: '/api/conformance/posts' }, (r) => json(r, 401, { error: 'Not authenticated.' }))
  await step('auth.permissions.default-role', as(annJar, 'POST', '/api/conformance/posts'), allowed)
  // Files are read once the route's guards let the request in.
  const cover = (jar, bytes) => ({
    method: 'POST',
    path: '/api/conformance/covers',
    headers: { ...(jar ? cookieHeader(jar) : {}), 'content-type': 'multipart/form-data; boundary=b', connection: 'keep-alive' },
    body: `--b\r\nContent-Disposition: form-data; name="cover"; filename="a.gif"\r\n\r\n${bytes}\r\n--b--\r\n`,
  })
  await step('auth.permissions.upload-no-session', cover(null, 'GIF89a'), (r) => {
    json(r, 401, { error: 'Not authenticated.' })
    eq(r.headers.connection, 'close', 'connection')
  })
  await step('auth.permissions.upload', cover(annJar, 'GIF89a'), (r) => json(r, 200, { files: 1 }))
  await step('auth.permissions.upload-refused', cover(annJar, 'text'), (r) => json(r, 422, { errors: { cover: ["This type of file isn't allowed."] } }))
  await step('auth.permissions.missing', as(annJar, 'DELETE', '/api/conformance/posts/1'), denied('posts.delete'))
  await step('auth.permissions.wildcard', as(roleJar, 'DELETE', '/api/conformance/posts/1'), allowed)
  await step('auth.permissions.team-only', as(annJar, 'GET', '/api/conformance/users'), denied('users.view'))
  await step('auth.permissions.team-grant', as(annJar, 'GET', '/api/conformance/teams/acme/users'), allowed)
  await step('auth.permissions.other-team', as(annJar, 'GET', '/api/conformance/teams/zeta/users'), denied('users.view'))
  await step('auth.permissions.expired', as(annJar, 'GET', '/api/conformance/teams/old/users'), denied('users.view'))
  await step('auth.permissions.team-role', as(annJar, 'GET', '/api/conformance/teams/staff/users'), allowed)
  await step('auth.permissions.deny-beats-role', as(annJar, 'GET', '/api/conformance/teams/blocked/users'), denied('users.view'))

  // ---- auth.pages -------------------------------------------------------------
  // A page's `permissions` block, checked by the server on client navigation
  // (contract/pages/guards.md): fixture/app/pages/Drafts.tyx needs
  // posts.create (Ann has it), admin/Index.tyx posts.delete (Ann hasn't,
  // the editor has posts.*). A plain document load is unchanged.
  const navigation = (jar, urlPath) => ({ path: urlPath, headers: { ...(jar ? cookieHeader(jar) : {}), accept: 'text/html', 'x-tylix-navigation': '1' } })
  const page = (r) => {
    eq(r.status, 200, 'status')
    check(String(r.headers['content-type']).startsWith('text/html'), 'an HTML page')
  }
  const guard = (status, body) => (r) => {
    json(r, status, body)
    eq(r.headers['cache-control'], 'no-store', 'cache-control')
  }
  const toLogin = (next) => guard(401, { error: 'Not authenticated.', guard: 'login', redirect: `/login?next=${encodeURIComponent(next)}` })
  await step('auth.pages.document', { path: '/admin', headers: { accept: 'text/html' } }, page)
  await step('auth.pages.no-permissions-block', navigation(null, '/'), page)
  await step('auth.pages.signed-out', navigation(null, '/admin?tab=2&q=a%20b'), toLogin('/admin?tab=2&q=a%20b'))
  await step('auth.pages.bad-token', { path: '/drafts', headers: { cookie: 'tylix_access_token=not-a-token', 'x-tylix-navigation': '1' } }, toLogin('/drafts'))
  await step('auth.pages.allowed', navigation(annJar, '/drafts'), page)
  await step('auth.pages.forbidden', navigation(annJar, '/admin'), guard(403, { error: "You don't have access to this page.", guard: 'forbidden', required: ['posts.delete'] }))
  await step('auth.pages.wildcard', navigation(roleJar, '/admin'), page)
  await step('auth.pages.unknown-page', navigation(annJar, '/nowhere'), (r) => eq(r.status, 404, 'status'))

  // Social sign-in, up to the provider.
  await step('auth.extras.providers', { path: '/api/auth/providers' }, (r) =>
    json(r, 200, { providers: [{ id: 'google', name: 'Google', enabled: false }, { id: 'github', name: 'GitHub', enabled: true }, { id: 'oidc', name: 'Staff', enabled: true }, { id: 'apple', name: 'Apple', enabled: true }] }),
  )
  const location = (r, where) => {
    eq(r.status, 302, 'status')
    eq(r.headers.location, where, 'location')
    eq(r.headers['cache-control'], 'no-store', 'cache-control')
  }
  await step('auth.extras.oauth-unconfigured', { path: '/api/auth/oauth/google' }, (r) => location(r, '/login?error=oauth_unavailable'))
  await step('auth.extras.oauth-unknown', { path: '/api/auth/oauth/nope' }, (r) => location(r, '/login?error=oauth_unknown'))
  await step('auth.extras.oauth-start', { path: '/api/auth/oauth/github?returnTo=/settings' }, (r) => {
    eq(r.status, 302, 'status')
    check(
      r.headers.location.startsWith(
        'https://github.com/login/oauth/authorize?response_type=code&client_id=conformance-github-client&redirect_uri=http%3A%2F%2Fconformance.test%2Fapi%2Fauth%2Foauth%2Fgithub%2Fcallback&scope=read%3Auser+user%3Aemail&state=',
      ),
      r.headers.location,
    )
    check(/^__Host-auth\.oauth=v1\.[\w-]+\.[\w-]+\.[\w-]+; Max-Age=600; Path=\/; HttpOnly; Secure; SameSite=Lax$/.test(r.cookies[0] ?? ''), `state cookie ${r.cookies[0]}`)
  })
  const clearsState = (r) => eq(r.cookies, ['__Host-auth.oauth=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; HttpOnly; Secure; SameSite=Lax'], 'state cookie cleared')
  await step('auth.extras.oauth-cancelled', { path: '/api/auth/oauth/github/callback?error=access_denied' }, (r) => {
    location(r, '/login?error=oauth_cancelled')
    clearsState(r)
  })
  await step('auth.extras.oauth-no-state', { path: '/api/auth/oauth/github/callback?code=abc&state=def' }, (r) => {
    location(r, '/login?error=oauth_failed')
    clearsState(r)
  })

  await signins({ step, L, db, register, login, location, clearsState })
  await secondStep({ step, L, db, register, login, location })
  return { transcript, ...counts() }
}

// ---- auth.signin -----------------------------------------------------------

let provider
const html = { accept: 'text/html,application/xhtml+xml', 'content-type': 'application/x-www-form-urlencoded' }
const linkIn = (mail) => /\/api\/auth\/magic-link\?token=([\w.-]+)/.exec(mail)?.[1] ?? 'x'
const magicToken = async (user, email, type = 'magic-link') =>
  signer.sign({ uid: user.id, eh: (await sha256Hex(`magic-link:${email}`)).slice(0, 32), r: '/' }, { type, expiresIn: '15m' })
const device = (options = {}) => new Authenticator({ origin: ENV.APP_URL, ...options })
const PASSKEY_CLEARED = '__Host-auth.passkey=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; HttpOnly; Secure; SameSite=Lax'

async function signins({ step, L, db, register, login, location, clearsState }) {
  await resetRouteLimits(db)
  const email = `${L}.eve@example.com`
  const password = 'correct horse battery'
  const signedIn = (r) => {
    json(r, 200)
    safeUser(r.json.user, { email, verified: true })
  }

  // A link by email. Eve never verified the address: the link proves it, and
  // whoever chose that password is out.
  const eve = (await step('auth.signin.register', register({ name: 'Eve', email, password }), (r) => json(r, 201)))?.json?.user ?? { id: 0 }
  const ask = (body) => ({ method: 'POST', path: '/api/auth/magic-link', body })
  const asked = { ok: true, message: 'If that email is registered, a sign-in link has been sent.' }
  const link = async (id, body) => {
    const before = await mailCount(db, email, 'Your sign-in link')
    await step(id, ask(body), (r) => json(r, 200, asked))
    return linkIn(await waitForMail(db, email, 'Your sign-in link', before))
  }
  await step('auth.signin.link-invalid', ask({}), (r) => json(r, 422, { errors: { email: ['Enter your email address.'] } }))
  await step('auth.signin.link-unknown', ask({ email: `${L}.nobody@example.com` }), (r) => json(r, 200, asked))
  const first = await link('auth.signin.link-ask', { email: email.toUpperCase(), returnTo: '/settings?tab=2' })
  const open = (token, headers = {}) => ({ path: `/api/auth/magic-link?token=${token}`, headers })
  const confirm = (token) => ({ method: 'POST', path: `/api/auth/magic-link/confirm?token=${token}`, headers: html, body: '' })
  const useIt = (token) => ({ method: 'POST', path: '/api/auth/magic-link/confirm', body: { token } })
  const badLink = (r) => json(r, 400, { error: 'Invalid or expired sign-in link.' })
  await step('auth.signin.link-open', open(first), (r) => {
    json(r, 200, { ok: true })
    eq(r.headers['cache-control'], 'no-store', 'cache-control')
  })
  await step('auth.signin.link-page', open(first, { accept: 'text/html' }), (r) => {
    eq([r.status, r.cookies], [200, []], 'a page, and nobody signed in')
    check(r.text.includes(`<form method="post" action="/api/auth/magic-link/confirm?token=${first}">`) && r.text.includes(email), r.text.slice(-600))
  })
  await step('auth.signin.link-page-bad', open('nope', { accept: 'text/html' }), (r) => {
    eq(r.status, 400, 'status')
    check(r.text.includes('This link no longer works'), 'the page says so')
  })
  await step('auth.signin.link-bad', open('nope'), badLink)
  await step('auth.signin.link-other-type', useIt(await magicToken(eve, email, 'email-verify')), badLink)
  await step('auth.signin.link-other-address', useIt(await magicToken(eve, 'old@example.com')), badLink)
  await step('auth.signin.link-confirm', confirm(first), (r) => {
    location(r, '/settings?tab=2')
    sessionCookies(r)
  })
  await step('auth.signin.link-used', useIt(first), badLink)
  await step('auth.signin.link-used-page', confirm(first), (r) => location(r, '/login?error=link_invalid'))
  await step('auth.signin.link-claims', login({ email, password }), (r) => json(r, 401))
  const away = await link('auth.signin.link-ask-away', { email, returnTo: 'https://evil.example/' })
  await step('auth.signin.link-stays-here', confirm(away), (r) => location(r, '/'))
  const jar = {}
  const viaCode = await step('auth.signin.link-code', useIt(await magicToken(eve, email)), (r) => {
    signedIn(r)
    sessionCookies(r)
  })
  if (viaCode) keep(jar, viaCode)

  // Passkeys.
  const me = () => cookieHeader(jar)
  const post = (path, headers, body) => ({ method: 'POST', path, headers, body })
  const key = device()
  await step('auth.signin.passkeys-anonymous', { path: '/api/auth/passkeys' }, (r) => json(r, 401))
  await step('auth.signin.passkey-options-anonymous', post('/api/auth/passkeys/options', {}), (r) => json(r, 401))
  // The options for a new passkey; the challenge cookie joins `jar`.
  const creation = async (id, expect = () => {}) => {
    const r = await step(id, post('/api/auth/passkeys/options', me()), (r) => {
      json(r, 200)
      expect(r.json.publicKey)
    })
    if (r) keep(jar, r)
    return r?.json?.publicKey
  }
  const add = (id, credential, expect, name) => step(id, post('/api/auth/passkeys', me(), { credential, name }), expect)
  const notAdded = (r) => {
    json(r, 400, { error: "This passkey couldn't be added. Please try again." })
    eq(r.cookies, [PASSKEY_CLEARED], 'cookies')
  }
  const options = await creation('auth.signin.passkey-options', (o) => {
    eq(o.rp, { id: 'conformance.test', name: 'Auth Conformance' }, 'rp')
    eq(o.user, { id: Buffer.from(String(eve.id)).toString('base64url'), name: email, displayName: 'Eve' }, 'user')
    eq(o.authenticatorSelection, { residentKey: 'required', requireResidentKey: true, userVerification: 'required' }, 'selection')
    eq(o.excludeCredentials, [], 'none yet')
  })
  const mails = await mailCount(db, email, 'A passkey was added to your account')
  const made = options ? key.create(options) : {}
  const added = await add('auth.signin.passkey-add', made, (r) => {
    json(r, 201)
    eq(Object.keys(r.json.passkey), ['id', 'name', 'createdAt', 'lastUsedAt'], 'fields')
    eq([r.json.passkey.name, r.json.passkey.lastUsedAt], ['Laptop', null], 'passkey')
  }, '  Laptop ')
  await step('auth.signin.passkey-mail', { path: '/api/auth/providers' }, async () => {
    const mail = await waitForMail(db, email, 'A passkey was added to your account', mails)
    check(mail.includes(`${ENV.APP_URL}/forgot-password`) && mail.includes('127.0.0.1'), `the mail: ${mail.slice(0, 300)}`)
  })
  await add('auth.signin.passkey-replayed', made, notAdded)
  const again = await creation('auth.signin.passkey-options-again', (o) => eq(o.excludeCredentials, [{ type: 'public-key', id: made.id, transports: ['hybrid', 'internal'] }], 'excluded'))
  const retold = { type: 'webauthn.create', challenge: again?.challenge, origin: ENV.APP_URL, crossOrigin: false }
  await add('auth.signin.passkey-taken', { ...made, response: { ...made.response, clientDataJSON: Buffer.from(JSON.stringify(retold)).toString('base64url') } }, (r) => json(r, 409, { error: 'This passkey is already in use.' }))
  const elsewhere = await creation('auth.signin.passkey-options-elsewhere')
  await add('auth.signin.passkey-other-origin', device({ origin: 'https://evil.example' }).create(elsewhere), notAdded)
  const unverified = await creation('auth.signin.passkey-options-unverified')
  await add('auth.signin.passkey-no-user-check', device({ verified: false }).create(unverified), notAdded)
  await creation('auth.signin.passkey-options-garbage')
  await add('auth.signin.passkey-garbage', { id: 5, response: 'x' }, notAdded)
  await step('auth.signin.passkeys', { path: '/api/auth/passkeys', headers: me() }, (r) => {
    json(r, 200)
    eq(r.json.passkeys.map((p) => p.name), ['Laptop'], 'passkeys')
  })

  // Signing in with one: a browser with nothing but the challenge.
  const challenge = async (id) => {
    const r = await step(id, post('/api/auth/passkey/options', {}), (r) => {
      json(r, 200)
      eq({ ...r.json.publicKey, challenge: '' }, { challenge: '', timeout: 300000, rpId: 'conformance.test', allowCredentials: [], userVerification: 'required' }, 'options')
    })
    return { options: r?.json?.publicKey, headers: cookieHeader(r ? keep({}, r) : {}) }
  }
  const enter = (id, headers, body, expect) => step(id, post('/api/auth/passkey/login', { 'user-agent': 'Device A', ...headers }, body), expect)
  const refused = (r) => {
    json(r, 401, { error: "This passkey isn't recognised." })
    eq(r.cookies, [PASSKEY_CLEARED], 'cookies')
  }
  const c1 = await challenge('auth.signin.passkey-login-options')
  const answer = key.get(c1.options, made.id)
  const entered = (persistent) => (r) => {
    signedIn(r)
    eq(r.cookies[0], PASSKEY_CLEARED, 'the challenge is gone')
    sessionCookies({ cookies: r.cookies.slice(1) }, { persistent })
  }
  await enter('auth.signin.passkey-login', c1.headers, { credential: answer }, entered(true))
  await enter('auth.signin.passkey-login-replayed', c1.headers, { credential: answer }, refused)
  await enter('auth.signin.passkey-login-no-challenge', {}, { credential: answer }, refused)
  const c2 = await challenge('auth.signin.passkey-login-options-2')
  await enter('auth.signin.passkey-login-not-remembered', c2.headers, { credential: key.get(c2.options, made.id), remember: false }, entered(false))
  const c3 = await challenge('auth.signin.passkey-login-options-3')
  const unknown = key.create({ rp: { id: 'conformance.test' }, user: { id: 'MQ' }, challenge: 'x' })
  await enter('auth.signin.passkey-login-unknown', c3.headers, { credential: key.get(c3.options, unknown.id) }, refused)
  const c4 = await challenge('auth.signin.passkey-login-options-4')
  key.origin = 'https://evil.example'
  await enter('auth.signin.passkey-login-other-origin', c4.headers, { credential: key.get(c4.options, made.id) }, refused)
  key.origin = ENV.APP_URL
  const c5 = await challenge('auth.signin.passkey-login-options-5')
  const swapped = key.get(c5.options, made.id)
  swapped.response.signature = answer.response.signature
  await enter('auth.signin.passkey-login-bad-signature', c5.headers, { credential: swapped }, refused)

  // Recent activity, newest first, and nobody else's.
  await step('auth.signin.activity-anonymous', { path: '/api/auth/activity' }, (r) => json(r, 401))
  await step('auth.signin.activity', { path: '/api/auth/activity', headers: me() }, (r) => {
    json(r, 200)
    eq(
      r.json.events.map((e) => (e.method ? `${e.type}:${e.method}` : e.type)),
      [
        'login.failed:passkey',
        'login.failed:passkey',
        'login.succeeded:passkey',
        'login.succeeded:passkey',
        'passkey.added',
        'login.succeeded:magic-link',
        'login.succeeded:magic-link',
        'login.failed:password',
        'login.succeeded:magic-link',
        'account.registered',
      ],
      'events',
    )
    const latest = r.json.events[0]
    eq(Object.keys(latest), ['type', 'method', 'ip', 'userAgent', 'at'], 'fields')
    check(latest.ip.endsWith('127.0.0.1') && latest.userAgent === 'Device A', `where from: ${latest.ip} ${latest.userAgent}`)
    check(ISO.test(latest.at), 'at')
  })

  // A mail for a browser the account hasn't seen; none for one it has.
  const news = () => mailCount(db, email, 'New sign-in to your account')
  const before = await news()
  await step('auth.signin.new-browser', { ...useIt(await magicToken(eve, email)), headers: { 'user-agent': 'Phone' } }, signedIn)
  await step('auth.signin.new-browser-mail', { path: '/api/auth/providers' }, async () => check((await waitForMail(db, email, 'New sign-in to your account', before)).includes('Phone'), 'a mail that names the browser'))
  // Another second, so the token (and its hash) is a new one.
  await sleep(1100)
  const seen = await news()
  await step('auth.signin.known-browser', { ...useIt(await magicToken(eve, email)), headers: { 'user-agent': 'Updated', cookie: `__Host-auth.device=${jar['__Host-auth.device']}` } }, signedIn)
  await step('auth.signin.known-browser-no-mail', { path: '/api/auth/providers' }, async () => {
    await sleep(300)
    eq(await news(), seen, 'mails')
  })

  // Removing one, and a password reset that removes them all.
  const mine = added?.json?.passkey?.id
  const remove = (id, headers) => ({ method: 'DELETE', path: `/api/auth/passkeys/${id}`, headers })
  const dee = keep({}, (await step('auth.signin.login-dee', login({ email: `${L}.dee@example.com`, password }), (r) => json(r, 200))) ?? { cookies: [] })
  await step('auth.signin.passkey-remove-other', remove(mine, cookieHeader(dee)), (r) => json(r, 404, { error: 'Passkey not found.' }))
  await step('auth.signin.passkey-remove', remove(mine, me()), noContent)
  await step('auth.signin.passkey-remove-again', remove(mine, me()), (r) => json(r, 404))
  const c6 = await challenge('auth.signin.passkey-login-options-6')
  await enter('auth.signin.passkey-login-removed', c6.headers, { credential: key.get(c6.options, made.id) }, refused)
  const rsa = device({ alg: 'RS256' })
  const last = await creation('auth.signin.passkey-options-rsa')
  await add('auth.signin.passkey-add-rsa', rsa.create(last), (r) => {
    json(r, 201)
    eq(r.json.passkey.name, 'Passkey', 'the default name')
  })
  const resets = await mailCount(db, email, 'Reset your password')
  const changes = await mailCount(db, email, 'Your password was changed')
  await step('auth.signin.reset-ask', post('/api/auth/forgot-password', {}, { email }), (r) => json(r, 200))
  const token = /token=([0-9a-f]{64})/.exec(await waitForMail(db, email, 'Reset your password', resets))?.[1]
  await step('auth.signin.reset', post('/api/auth/reset-password', {}, { email, token, password: 'a fresh long passphrase' }), async (r) => {
    json(r, 200)
    eq(Number((await db.get('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?', [eve.id])).n), 0, 'passkeys left')
    check((await waitForMail(db, email, 'Your password was changed', changes)).includes('forgot-password'), 'a mail about it')
  })

  // An OpenID Connect provider.
  const signIn = async (id, claims, expect, extra) => {
    const started = await step(`${id}-start`, { path: '/api/auth/oauth/oidc' }, (r) => {
      eq(r.status, 302, 'status')
      check(r.headers.location.startsWith(`${ENV.OIDC_ISSUER}/authorize?response_type=code&client_id=conformance+oidc&`), r.headers.location)
      check(r.headers.location.includes('&scope=openid+email+profile&') && /&nonce=[\w-]{32}/.test(r.headers.location), r.headers.location)
    })
    const back = started ? provider.answer(started.headers.location, claims, extra) : ''
    return step(id, { path: `/api/auth/oauth/oidc/callback?${back}`, headers: cookieHeader(started ? keep({}, started) : {}) }, expect)
  }
  const fay = { sub: `fay-${L}`, email: `${L}.fay@example.com`, email_verified: true, name: 'Fay' }
  const inside = (r) => {
    location(r, '/dashboard')
    sessionCookies({ cookies: r.cookies.slice(1) })
  }
  const outside = (code) => (r) => {
    location(r, `/login?error=${code}`)
    clearsState(r)
  }
  const arrived = await signIn('auth.signin.oidc', fay, inside)
  await step('auth.signin.oidc-me', { path: '/api/me', headers: cookieHeader(arrived ? keep({}, arrived) : {}) }, (r) => {
    json(r, 200)
    safeUser(r.json, { email: fay.email, verified: true })
    eq(r.json.name, 'Fay', 'name')
  })
  await signIn('auth.signin.oidc-again', { ...fay, email: `${L}.moved@example.com` }, inside)
  await step('auth.signin.oidc-one-account', { path: '/api/auth/providers' }, async () => {
    eq(Number((await db.get('SELECT COUNT(*) AS n FROM users WHERE email = ?', [`${L}.moved@example.com`])).n), 0, 'the same account')
  })
  await signIn('auth.signin.oidc-userinfo', { sub: `gus-${L}` }, inside, { userinfo: { email: `${L}.gus@example.com`, email_verified: true, preferred_username: 'gus' } })
  await signIn('auth.signin.oidc-unverified', { sub: `x-${L}`, email, email_verified: false }, outside('oauth_email_unverified'))
  await signIn('auth.signin.oidc-unsaid', { sub: `x-${L}`, email }, outside('oauth_email_unverified'))
  await signIn('auth.signin.oidc-other-nonce', { ...fay, nonce: 'another' }, outside('oauth_failed'))
  await signIn('auth.signin.oidc-other-audience', { ...fay, aud: 'another' }, outside('oauth_failed'))
  await signIn('auth.signin.oidc-expired', { ...fay, exp: 1000 }, outside('oauth_failed'))
  await signIn('auth.signin.oidc-forged', fay, outside('oauth_failed'), { forged: true })

  // Apple, up to its consent page, and its answer: a form from its site.
  await step('auth.signin.apple-start', { path: '/api/auth/oauth/apple' }, (r) => {
    eq(r.status, 302, 'status')
    check(r.headers.location.startsWith('https://appleid.apple.com/auth/authorize?response_type=code&client_id=test.conformance.web&') && r.headers.location.endsWith('&response_mode=form_post'), r.headers.location)
  })
  const fromApple = { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://appleid.apple.com', 'sec-fetch-site': 'cross-site' }
  await step('auth.signin.apple-form', { method: 'POST', path: '/api/auth/oauth/apple/callback', headers: fromApple, body: 'state=a%2Bb+c&code=x.y%26z&user=%7B%7D' }, (r) => {
    eq([r.status, r.headers.location], [303, '/api/auth/oauth/apple/callback?code=x.y%26z&state=a%2Bb+c'], 'on to the callback')
  })
  await step('auth.signin.other-form', { method: 'POST', path: '/api/auth/magic-link/confirm', headers: fromApple, body: '' }, (r) => eq(r.status, 403, 'status'))
}

async function mailCount(db, to, subject) {
  return Number((await db.get('SELECT COUNT(*) AS n FROM mail_logs WHERE recipient = ? AND subject = ?', [to, subject]))?.n ?? 0)
}

// The newest mail to `to` once there are more than `before` (reset and
// resend mails are sent after the response, as in Node).
async function waitForMail(db, to, subject, before) {
  for (let i = 0; i < 100; i++) {
    if ((await mailCount(db, to, subject)) > before) {
      return (await db.get('SELECT body FROM mail_logs WHERE recipient = ? AND subject = ? ORDER BY id DESC LIMIT 1', [to, subject])).body
    }
    await sleep(50)
  }
  return ''
}

// ---- auth.mfa --------------------------------------------------------------

const TWO_FACTOR_CLEARED = '__Host-auth.two-factor=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; HttpOnly; Secure; SameSite=Lax'
// The app's code `steps` half minutes from now (the server takes -1 to 1).
const totp = (secret, steps = 0) => generateTotp(secret ?? 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', { time: Date.now() + steps * 30_000 })
// Every code may be used again, and the five tries are back.
async function resetTwoFactor(db, userId) {
  await db.run('UPDATE auth_two_factor SET last_step = 0 WHERE user_id = ?', [userId])
  const key = ['mysql', 'mariadb'].includes(ENV.DATABASE_DRIVER) ? '`key`' : '"key"'
  await db.run(`DELETE FROM tylix_store WHERE ${key} LIKE '%rl:two-factor:%'`)
}
const wrongCode = (r) => json(r, 422, { errors: { code: ['This code is wrong or was used already.'] } })
const needsCode = (r) => {
  json(r, 200, { twoFactor: true })
  waiting(r)
}
// The only cookie: it proves the first step, and is no session.
function waiting(r, before = 0) {
  eq(r.cookies.length, before + 1, 'cookies')
  check(/^__Host-auth\.two-factor=[\w-]+\.[\w-]+\.[\w-]+; Max-Age=600; Path=\/; HttpOnly; Secure; SameSite=Lax$/.test(r.cookies[before]), `cookie ${r.cookies[before]}`)
}

async function secondStep({ step, L, db, register, login, location }) {
  await resetRouteLimits(db)
  const email = `${L}.mia@example.com`
  const password = 'correct horse battery'
  const post = (path, headers, body = {}) => ({ method: 'POST', path: `/api/auth/two-factor${path}`, headers: { 'user-agent': 'Device A', ...headers }, body })
  const jarOf = (r) => cookieHeader(keep({}, r ?? { cookies: [] }))
  const mia = (await step('auth.mfa.register', register({ name: 'Mia', email, password }), (r) => json(r, 201)))?.json?.user ?? { id: 0 }
  await db.run('UPDATE users SET email_verified_at = created_at WHERE id = ?', [mia.id])
  const enter = (id, expect, body = {}) => step(id, login({ email, password, ...body }, { 'user-agent': 'Device A' }), expect)
  const signedIn = (r) => {
    json(r, 200)
    safeUser(r.json.user, { email, verified: true })
  }
  const me = jarOf(await enter('auth.mfa.login-without', signedIn))
  const status = (id, expected) => step(id, { path: '/api/auth/two-factor', headers: me }, (r) => {
    json(r, 200)
    eq([r.json.enabled, r.json.recoveryCodesLeft], expected, 'status')
    eq(Object.keys(r.json), ['enabled', 'confirmedAt', 'recoveryCodesLeft'], 'fields')
    check(expected[0] ? ISO.test(r.json.confirmedAt) : r.json.confirmedAt === null, `confirmedAt ${r.json.confirmedAt}`)
  })

  // Turning it on.
  await step('auth.mfa.status-anonymous', { path: '/api/auth/two-factor' }, (r) => json(r, 401))
  await step('auth.mfa.setup-anonymous', post('', {}, { password }), (r) => json(r, 401))
  await status('auth.mfa.status-off', [false, 0])
  await step('auth.mfa.confirm-nothing', post('/confirm', me, { code: '123456' }), wrongCode)
  const badPassword = (r) => json(r, 422, { errors: { password: ['Your current password is incorrect.'] } })
  await step('auth.mfa.setup-wrong-password', post('', me, { password: 'not the password' }), badPassword)
  await step('auth.mfa.setup-no-password', post('', me), badPassword)
  const old = (await step('auth.mfa.setup', post('', me, { password }), (r) => json(r, 200)))?.json?.secret
  const secret = (await step('auth.mfa.setup-again', post('', me, { password }), (r) => {
    json(r, 200)
    check(/^[A-Z2-7]{32}$/.test(r.json.secret) && r.json.secret !== old, `secret ${r.json.secret}`)
    eq(r.json.uri, `otpauth://totp/Auth%20Conformance:${encodeURIComponent(email)}?secret=${r.json.secret}&issuer=Auth+Conformance&algorithm=SHA1&digits=6&period=30`, 'uri')
    eq(r.headers['cache-control'], 'no-store', 'cache-control')
  }))?.json?.secret
  await step('auth.mfa.secret-sealed', { path: '/api/auth/providers' }, async () => {
    const rows = await db.all('SELECT * FROM auth_two_factor WHERE user_id = ?', [mia.id])
    eq(rows.length, 1, 'rows')
    check(rows[0].secret.startsWith('v1.') && !JSON.stringify(rows).includes(secret), 'the secret is stored sealed')
  })
  await enter('auth.mfa.login-not-confirmed', signedIn)
  await step('auth.mfa.confirm-old-secret', post('/confirm', me, { code: await totp(old) }), wrongCode)
  let codes = (await step('auth.mfa.confirm', post('/confirm', me, { code: await totp(secret, -1) }), (r) => {
    json(r, 200)
    eq([r.json.ok, r.json.recoveryCodes.length], [true, 10], 'recovery codes')
    check(r.json.recoveryCodes.every((c) => /^[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}$/.test(c)), r.json.recoveryCodes.join())
  }))?.json?.recoveryCodes ?? []
  await step('auth.mfa.on-mail', { path: '/api/auth/providers' }, () => waitForMail(db, email, 'Two-factor sign-in is on', 0))
  await step('auth.mfa.setup-on-already', post('', me, { password }), (r) => json(r, 409, { error: 'Two-factor sign-in is already on.' }))
  await status('auth.mfa.status-on', [true, 10])

  // A password alone is no longer enough.
  const expired = (r) => {
    json(r, 400, { error: 'This sign-in has expired. Log in again.', code: 'TWO_FACTOR_EXPIRED' })
    eq(r.cookies, [TWO_FACTOR_CLEARED], 'cookies')
  }
  const inside = (persistent = true) => (r) => {
    signedIn(r)
    eq(r.cookies[0], TWO_FACTOR_CLEARED, 'the first step is used up')
    sessionCookies({ cookies: r.cookies.slice(1) }, { persistent })
  }
  const half = jarOf(await enter('auth.mfa.login', needsCode))
  await step('auth.mfa.no-session-yet', { path: '/api/me', headers: half }, (r) => json(r, 401))
  await step('auth.mfa.no-refresh-yet', { method: 'POST', path: '/api/auth/refresh', headers: half }, (r) => json(r, 401))
  await step('auth.mfa.challenge-no-first-step', post('/challenge', {}, { code: await totp(secret) }), expired)
  const forged = await signer.sign({ uid: mia.id, m: 'password', p: true }, { type: 'magic-link', expiresIn: '10m' })
  await step('auth.mfa.challenge-other-token', post('/challenge', { cookie: `__Host-auth.two-factor=${forged}` }, { code: await totp(secret) }), expired)
  await step('auth.mfa.challenge-wrong', post('/challenge', half, { code: 'nope' }), wrongCode)
  await step('auth.mfa.challenge-no-code', post('/challenge', half), wrongCode)
  await step('auth.mfa.challenge-used-at-confirm', post('/challenge', half, { code: await totp(secret, -1) }), wrongCode)
  const code = await totp(secret)
  const session = await step('auth.mfa.challenge', post('/challenge', half, { code: `${code.slice(0, 3)} ${code.slice(3)}` }), inside())
  await step('auth.mfa.signed-in', { path: '/api/me', headers: jarOf(session) }, (r) => json(r, 200))
  await step('auth.mfa.challenge-replayed', post('/challenge', half, { code }), wrongCode)
  const brief = jarOf(await enter('auth.mfa.login-not-remembered', needsCode, { remember: false }))
  await step('auth.mfa.challenge-not-remembered', post('/challenge', brief, { code: await totp(secret, 1) }), inside(false))
  await resetTwoFactor(db, mia.id)

  // A changed password ends the sign-ins that were waiting.
  const { password: hash } = (await db.get('SELECT password FROM users WHERE id = ?', [mia.id])) ?? {}
  await db.run('UPDATE users SET password = ? WHERE id = ?', ['changed', mia.id])
  await step('auth.mfa.challenge-password-changed', post('/challenge', half, { code: await totp(secret) }), expired)
  await db.run('UPDATE users SET password = ? WHERE id = ?', [hash, mia.id])

  // A link and a provider prove one step too; a passkey is both.
  const byLink = await step('auth.mfa.link', { method: 'POST', path: `/api/auth/magic-link/confirm?token=${await signer.sign({ uid: mia.id, eh: (await sha256Hex(`magic-link:${email}`)).slice(0, 32), r: '/settings?tab=2' }, { type: 'magic-link', expiresIn: '15m' })}`, headers: html, body: '' }, (r) => {
    location(r, '/login?two_factor=1&next=%2Fsettings%3Ftab%3D2')
    waiting(r)
  })
  await step('auth.mfa.link-challenge', post('/challenge', jarOf(byLink), { code: await totp(secret) }), inside())
  await step('auth.mfa.link-code', { method: 'POST', path: '/api/auth/magic-link/confirm', body: { token: await magicToken(mia, email) } }, needsCode)
  const consent = await step('auth.mfa.oidc-start', { path: '/api/auth/oauth/oidc?returnTo=/posts' }, (r) => eq(r.status, 302, 'status'))
  const back = consent ? provider.answer(consent.headers.location, { sub: `${L}-mia`, email, email_verified: true, name: 'Mia' }) : ''
  await step('auth.mfa.oidc', { path: `/api/auth/oauth/oidc/callback?${back}`, headers: jarOf(consent) }, (r) => {
    location(r, '/login?two_factor=1&next=%2Fposts')
    waiting(r, 1)
  })
  const key = device()
  const jar = keep({}, session ?? { cookies: [] })
  const creation = await step('auth.mfa.passkey-options', { method: 'POST', path: '/api/auth/passkeys/options', headers: cookieHeader(jar) }, (r) => json(r, 200))
  if (creation) keep(jar, creation)
  const credential = creation ? key.create(creation.json.publicKey) : {}
  await step('auth.mfa.passkey-add', { method: 'POST', path: '/api/auth/passkeys', headers: cookieHeader(jar), body: { credential } }, (r) => json(r, 201))
  const asked = await step('auth.mfa.passkey-challenge', { method: 'POST', path: '/api/auth/passkey/options' }, (r) => json(r, 200))
  await step('auth.mfa.passkey-login', { method: 'POST', path: '/api/auth/passkey/login', headers: { 'user-agent': 'Device A', ...jarOf(asked) }, body: { credential: asked ? key.get(asked.json.publicKey) : {} } }, signedIn)

  // Recovery codes.
  const typed = (codes[2] ?? '').toLowerCase().replace('-', ' ')
  await step('auth.mfa.recovery', post('/challenge', half, { code: typed }), inside())
  await step('auth.mfa.recovery-mail', { path: '/api/auth/providers' }, async () => check((await waitForMail(db, email, 'A recovery code was used', 0)).includes('9 left.'), 'how many are left'))
  await step('auth.mfa.recovery-once', post('/challenge', half, { code: typed }), wrongCode)
  await status('auth.mfa.status-one-used', [true, 9])
  await step('auth.mfa.new-codes-wrong', post('/recovery-codes', me, { code: '000' }), wrongCode)
  const lost = codes[5]
  codes = (await step('auth.mfa.new-codes', post('/recovery-codes', me, { code: await totp(secret, 1) }), (r) => {
    json(r, 200)
    eq(r.json.recoveryCodes.length, 10, 'recovery codes')
  }))?.json?.recoveryCodes ?? []
  await step('auth.mfa.old-codes-stop', post('/challenge', half, { code: lost }), wrongCode)

  // Five tries, counted for the account.
  await resetTwoFactor(db, mia.id)
  await roomInWindow()
  for (let i = 1; i <= 5; i++) await step(`auth.mfa.guess-${i}`, post(i % 2 ? '/challenge' : '/disable', i % 2 ? half : me, { code: 'AAAAA-AAAAA' }), wrongCode)
  await step('auth.mfa.guess-blocked', post('/challenge', half, { code: await totp(secret) }), (r) => {
    eq(r.status, 429, 'status')
    check(/^Too many wrong codes\. Try again in \d+ seconds\.$/.test(r.json.error) && Number(r.headers['retry-after']) > 0, r.text)
  })
  await step('auth.mfa.guess-mail', { path: '/api/auth/providers' }, () => waitForMail(db, email, 'Wrong codes for your account', 0))
  await resetTwoFactor(db, mia.id)

  // Off again.
  await step('auth.mfa.disable', post('/disable', me, { code: codes[0] }), (r) => json(r, 200, { ok: true }))
  await status('auth.mfa.status-off-again', [false, 0])
  await enter('auth.mfa.login-off-again', signedIn)
  await step('auth.mfa.challenge-off', post('/challenge', half, { code: codes[1] }), wrongCode)
  await step('auth.mfa.activity', { path: '/api/auth/activity', headers: me }, (r) => {
    json(r, 200)
    const events = r.json.events.map((e) => (e.method ? `${e.type}:${e.method}` : e.type))
    eq(events.filter((e) => e.startsWith('two-factor')), ['two-factor.disabled', 'two-factor.recovery-codes', 'two-factor.recovery-used', 'two-factor.enabled'], 'events')
    eq([events[0], events.filter((e) => e === 'login.succeeded:password').length], ['login.failed:two-factor', 6], 'sign-ins')
  })
  // An app that hasn't migrated yet signs people in as before.
  await db.run('ALTER TABLE auth_two_factor RENAME TO auth_two_factor_away')
  await enter('auth.mfa.login-no-table', signedIn)
  await status('auth.mfa.status-no-table', [false, 0])
  await db.run('ALTER TABLE auth_two_factor_away RENAME TO auth_two_factor')
}

// auth.mixed: Node and one other backend on the same people. Every address
// carries the backend's name, so several backends share one database.
async function mixed(node, other, db) {
  await resetRouteLimits(db)
  const o = other.label
  const addr = (who) => `mixed.${who}.${o}@example.com`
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

  // Signed up on the other backend, verified and logged in on Node, and back.
  const bob = (await step(`auth.mixed.register-on-${o}`, other, { method: 'POST', path: '/api/register', body: { name: 'Bob', email: addr('bob'), password } }, (r) => json(r, 201)))?.json?.user
  if (bob) {
    const job = await db.get('SELECT job, status, attempts FROM jobs WHERE payload = ?', [JSON.stringify({ userId: bob.id })])
    if (job?.job === 'SendWelcomeEmail') passed++
    else {
      failed++
      console.log(`  ✘ auth.mixed.${o}-queues-welcome: no SendWelcomeEmail job for the ${o} sign-up`)
    }
  }
  const bobToken = bob ? await verifyToken(bob) : 'x'
  await step('auth.mixed.verify-on-node', node, { path: `/api/auth/verify-email?token=${bobToken}` }, (r) => json(r, 200))
  const jar = {}
  const nodeLogin = await step(`auth.mixed.${o}-hash-on-node`, node, { method: 'POST', path: '/api/login', body: { email: addr('bob'), password } }, (r) => json(r, 200))
  if (nodeLogin) keep(jar, nodeLogin)
  const meNode = await step('auth.mixed.me-on-node', node, { path: '/api/me', headers: cookieHeader(jar) }, (r) => json(r, 200))
  await step(`auth.mixed.node-token-on-${o}`, other, { path: '/api/me', headers: cookieHeader(jar) }, (r) => json(r, 200, meNode?.json))
  const r1 = await step(`auth.mixed.refresh-node-session-on-${o}`, other, { method: 'POST', path: '/api/auth/refresh', headers: cookieHeader(jar) }, (r) => {
    json(r, 200, { ok: true })
    sessionCookies(r, { device: false })
  })
  if (r1) keep(jar, r1)
  await step(`auth.mixed.${o}-token-on-node`, node, { path: '/api/me', headers: cookieHeader(jar) }, (r) => json(r, 200, meNode?.json))
  const r2 = await step(`auth.mixed.refresh-${o}-rotation-on-node`, node, { method: 'POST', path: '/api/auth/refresh', headers: cookieHeader(jar) }, (r) => json(r, 200, { ok: true }))
  if (r2) keep(jar, r2)
  await step(`auth.mixed.sessions-on-${o}`, other, { path: '/api/auth/sessions', headers: cookieHeader(jar) }, (r) => {
    json(r, 200)
    eq(r.json.sessions.map((s) => s.current), [true], 'one session, this one')
  })
  await step(`auth.mixed.logout-on-${o}`, other, { method: 'POST', path: '/api/auth/logout', headers: cookieHeader(jar) }, (r) => noContent(r))
  await step('auth.mixed.signed-out-on-node', node, { path: '/api/me', headers: cookieHeader(jar) }, (r) => json(r, 401, { error: 'Session ended' }))
  await step(`auth.mixed.refresh-on-node-after-${o}-logout`, node, { method: 'POST', path: '/api/auth/refresh', headers: cookieHeader(jar) }, (r) => json(r, 401))

  // Signed up on Node, logged in on the other backend.
  const cy = (await step('auth.mixed.register-on-node', node, { method: 'POST', path: '/api/register', body: { name: 'Cy', email: addr('cy'), password } }, (r) => json(r, 201)))?.json?.user
  const cyToken = cy ? await verifyToken(cy) : 'x'
  await step(`auth.mixed.verify-on-${o}`, other, { path: `/api/auth/verify-email?token=${cyToken}` }, (r) => json(r, 200))
  const cyJar = {}
  const otherLogin = await step(`auth.mixed.node-hash-on-${o}`, other, { method: 'POST', path: '/api/login', body: { email: addr('cy'), password } }, (r) => json(r, 200))
  if (otherLogin) keep(cyJar, otherLogin)
  await step(`auth.mixed.${o}-session-on-node`, node, { path: '/api/me', headers: cookieHeader(cyJar) }, (r) => {
    json(r, 200)
    eq(r.json.email, addr('cy'), 'email')
  })
  await step('auth.mixed.change-password-on-node', node, { method: 'POST', path: '/api/auth/change-password', headers: cookieHeader(cyJar), body: { currentPassword: password, password: 'brand new passphrase' } }, (r) => json(r, 200))
  await step(`auth.mixed.new-password-on-${o}`, other, { method: 'POST', path: '/api/login', body: { email: addr('cy'), password: 'brand new passphrase' } }, (r) => json(r, 200))

  // A reset link mailed by Node, used on the other backend.
  const cyBefore = await mailCount(db, addr('cy'), 'Reset your password')
  await step('auth.mixed.forgot-on-node', node, { method: 'POST', path: '/api/auth/forgot-password', body: { email: addr('cy') } }, (r) => json(r, 200))
  const cyMail = await waitForMail(db, addr('cy'), 'Reset your password', cyBefore)
  const cyReset = /token=([0-9a-f]{64})/.exec(cyMail)?.[1] ?? ''
  await step(`auth.mixed.reset-on-${o}`, other, { method: 'POST', path: '/api/auth/reset-password', body: { email: addr('cy'), token: cyReset, password: 'reset on the other side' } }, (r) => json(r, 200))
  await step('auth.mixed.reset-password-on-node', node, { method: 'POST', path: '/api/login', body: { email: addr('cy'), password: 'reset on the other side' } }, (r) => json(r, 200))

  // A sign-in started on one server finishes on the other: its sealed
  // state cookie opens there (the callback gets as far as the token
  // exchange with GitHub, which fails for this made-up code).
  for (const [first, second] of [[node, other], [other, node]]) {
    const started = await step(`auth.mixed.oauth-start-on-${first.label}`, first, { path: '/api/auth/oauth/github' }, (r) => eq(r.status, 302, 'status'))
    const state = started ? new URL(started.headers.location).searchParams.get('state') : ''
    const cookie = started?.cookies?.[0]?.split(';')[0] ?? ''
    const mark = second.child.output.length
    await step(`auth.mixed.oauth-callback-on-${second.label}`, second, { path: `/api/auth/oauth/github/callback?code=made-up&state=${state}`, headers: { cookie } }, async (r) => {
      eq(r.headers.location, '/login?error=oauth_failed', 'location')
      await sleep(100)
      const log = second.child.output.slice(mark)
      check(log.includes('token_exchange_failed') && !log.includes('state_mismatch'), `the state opened on ${second.label}: ${log.slice(0, 300)}`)
    })
  }

  // A passkey, a sign-in link and an OpenID Connect sign-in begun on one
  // server, finished on the other.
  for (const [here, there] of [[node, other], [other, node]]) {
    const at = `${here.label}-to-${there.label}`
    const me = addr('bob')
    const post = (path, headers, body) => ({ method: 'POST', path, headers, body })
    const ask = await mailCount(db, me, 'Your sign-in link')
    await step(`auth.mixed.link-asked-${at}`, here, post('/api/auth/magic-link', {}, { email: me }), (r) => json(r, 200))
    const token = linkIn(await waitForMail(db, me, 'Your sign-in link', ask))
    const linked = await step(`auth.mixed.link-used-${at}`, there, post('/api/auth/magic-link/confirm', {}, { token }), (r) => json(r, 200))
    await step(`auth.mixed.link-once-${at}`, here, post('/api/auth/magic-link/confirm', {}, { token }), (r) => json(r, 400))
    const bobJar = keep({}, linked ?? { cookies: [] })

    const key = device({ counts: true })
    const made = await step(`auth.mixed.passkey-options-${at}`, here, post('/api/auth/passkeys/options', cookieHeader(bobJar)), (r) => json(r, 200))
    if (made) keep(bobJar, made)
    const credential = made ? key.create(made.json.publicKey) : {}
    await step(`auth.mixed.passkey-added-${at}`, there, post('/api/auth/passkeys', cookieHeader(bobJar), { credential }), (r) => json(r, 201))
    const asked = await step(`auth.mixed.passkey-challenge-${at}`, here, post('/api/auth/passkey/options', {}), (r) => json(r, 200))
    const challenge = cookieHeader(asked ? keep({}, asked) : {})
    const answer = asked ? key.get(asked.json.publicKey) : {}
    await step(`auth.mixed.passkey-login-${at}`, there, post('/api/auth/passkey/login', challenge, { credential: answer }), (r) => json(r, 200))
    await step(`auth.mixed.passkey-once-${at}`, here, post('/api/auth/passkey/login', challenge, { credential: answer }), (r) => json(r, 401))
    // A copied key: its counter stands still.
    const next = await step(`auth.mixed.passkey-challenge-2-${at}`, here, post('/api/auth/passkey/options', {}), (r) => json(r, 200))
    key.credentials.get(credential.id).count = 0
    await step(`auth.mixed.passkey-copy-${at}`, here, post('/api/auth/passkey/login', cookieHeader(next ? keep({}, next) : {}), { credential: next ? key.get(next.json.publicKey) : {} }), (r) => json(r, 401))

    const started = await step(`auth.mixed.oidc-start-${at}`, here, { path: '/api/auth/oauth/oidc' }, (r) => eq(r.status, 302, 'status'))
    const back = started ? provider.answer(started.headers.location, { sub: `ida-${o}`, email: addr('ida'), email_verified: true, name: 'Ida' }) : ''
    await step(`auth.mixed.oidc-callback-${at}`, there, { path: `/api/auth/oauth/oidc/callback?${back}`, headers: cookieHeader(started ? keep({}, started) : {}) }, (r) => eq(r.headers.location, '/dashboard', 'location'))
  }

  // Two-factor sign-in begun on one server and finished on the other.
  for (const [here, there] of [[node, other], [other, node]]) {
    const at = `begun-on-${here.label}`
    const post = (path, headers, body) => ({ method: 'POST', path, headers, body })
    const cat = { email: `cat-${here.label}-${there.label}@example.com`, password: 'correct horse battery' }
    const made = await step(`auth.mixed.mfa-register-${at}`, here, { method: 'POST', path: '/api/register', body: { name: 'Cat', ...cat } }, (r) => json(r, 201))
    await db.run('UPDATE users SET email_verified_at = created_at WHERE id = ?', [made?.json?.user?.id ?? 0])
    const jar = (r) => cookieHeader(keep({}, r ?? { cookies: [] }))
    const me = jar(await step(`auth.mixed.mfa-login-${at}`, here, post('/api/login', {}, cat), (r) => json(r, 200)))
    const secret = (await step(`auth.mixed.mfa-setup-${at}`, here, post('/api/auth/two-factor', me, { password: cat.password }), (r) => json(r, 200)))?.json?.secret
    const codes = (await step(`auth.mixed.mfa-confirm-${at}`, there, post('/api/auth/two-factor/confirm', me, { code: await totp(secret, -1) }), (r) => json(r, 200)))?.json?.recoveryCodes ?? []
    const half = jar(await step(`auth.mixed.mfa-first-step-${at}`, here, post('/api/login', {}, cat), needsCode))
    await roomInWindow()
    const code = await totp(secret)
    await step(`auth.mixed.mfa-second-step-${at}`, there, post('/api/auth/two-factor/challenge', half, { code }), (r) => json(r, 200))
    await step(`auth.mixed.mfa-code-once-${at}`, here, post('/api/auth/two-factor/challenge', half, { code }), wrongCode)
    await step(`auth.mixed.mfa-recovery-${at}`, here, post('/api/auth/two-factor/challenge', half, { code: codes[0] ?? '' }), (r) => json(r, 200))
    await step(`auth.mixed.mfa-recovery-once-${at}`, there, post('/api/auth/two-factor/challenge', half, { code: codes[0] ?? '' }), wrongCode)
    // One count of wrong codes: the last success cleared it, one more since.
    for (const [n, target] of [here, there, here, there].entries()) {
      await step(`auth.mixed.mfa-guess-${n}-${at}`, target, post('/api/auth/two-factor/challenge', half, { code: 'nope' }), wrongCode)
    }
    await step(`auth.mixed.mfa-blocked-${at}`, there, post('/api/auth/two-factor/challenge', half, { code: codes[1] ?? '' }), (r) => eq(r.status, 429, 'status'))
  }

  // One throttle: failures on either server count together.
  await roomInWindow()
  const dee = { email: addr('dee'), password: 'wrong password' }
  for (const [i, target] of [node, node, node, other, other].entries()) {
    await step(`auth.mixed.throttle-failure-${i + 1}`, target, { method: 'POST', path: '/api/login', body: dee }, (r) => json(r, 401))
  }
  await step('auth.mixed.throttle-blocked-on-node', node, { method: 'POST', path: '/api/login', body: dee }, (r) => json(r, 429))
  await step(`auth.mixed.throttle-blocked-on-${o}`, other, { method: 'POST', path: '/api/login', body: dee }, (r) => json(r, 429))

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

async function prepare(dir) {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.cpSync(fixture, dir, { recursive: true })
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'dir')
  fs.mkdirSync(path.join(dir, 'storage'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.env'), Object.entries(ENV).map(([k, v]) => `${k}=${v}`).join('\n') + '\n')
  const env = { ...process.env, ...ENV, NODE_ENV: 'development' }
  run(process.execPath, [cli, 'make:auth'], { cwd: dir, env })
  run(process.execPath, [cli, 'make:permissions'], { cwd: dir, env })
  run(process.execPath, [cli, 'migrate'], { cwd: dir, env })
  run(process.execPath, [cli, 'permission:sync'], { cwd: dir, env })
  // The page bundle (with permissionsEnforced) every backend serves pages from.
  run(process.execPath, [cli, 'build'], { cwd: dir, env: { ...env, NODE_ENV: 'production' } })
  // tylix.config and app/permissions for the binary, as `tylix dev` writes them.
  await prepareBackendConfig(dir)
}

// ---- Databases -------------------------------------------------------------

const DATABASES = { sqlite: null, mysql: 'TYLIX_TEST_MYSQL', mariadb: 'TYLIX_TEST_MARIADB', postgres: 'TYLIX_TEST_POSTGRES', cockroach: 'TYLIX_TEST_COCKROACH' }
// The database an admin connection opens to create and drop the test one.
const ADMIN_DATABASE = { postgres: 'postgres', cockroach: 'defaultdb', mysql: 'mysql', mariadb: 'mysql' }

function connection(url) {
  const u = new URL(url)
  return { host: u.hostname, port: Number(u.port), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password) }
}

// A fresh database for one run; returns a function that drops it.
async function freshDatabase(driver) {
  if (driver === 'sqlite') {
    Object.assign(ENV, { DATABASE_DRIVER: 'sqlite', DATABASE_FILENAME: 'storage/auth.sqlite' })
    for (const key of ['DATABASE_HOST', 'DATABASE_PORT', 'DATABASE_USER', 'DATABASE_PASSWORD', 'DATABASE_NAME']) delete ENV[key]
    return async () => {}
  }
  const url = process.env[DATABASES[driver]]
  if (!url) throw new Error(`--db ${driver} needs ${DATABASES[driver]} (a ${driver}:// URL with a user that can create databases).`)
  const conn = connection(url)
  const name = `tylix_auth_${process.pid}_${Date.now().toString(36)}`
  const admin = createAdapter({ driver, ...conn, database: ADMIN_DATABASE[driver] })
  await admin.connect()
  await admin.run(`CREATE DATABASE ${name}`)
  await admin.close()
  delete ENV.DATABASE_FILENAME
  Object.assign(ENV, { DATABASE_DRIVER: driver, DATABASE_HOST: conn.host, DATABASE_PORT: String(conn.port), DATABASE_USER: conn.user, DATABASE_PASSWORD: conn.password, DATABASE_NAME: name })
  return async () => {
    const again = createAdapter({ driver, ...conn, database: ADMIN_DATABASE[driver] })
    await again.connect()
    if (driver === 'postgres') await again.run(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
    else if (driver === 'cockroach') await again.run(`DROP DATABASE IF EXISTS ${name} CASCADE`)
    else await again.run(`DROP DATABASE IF EXISTS ${name}`)
    await again.close()
  }
}

// The app's database, for checks: get/all/run with ? placeholders and
// times as ISO text, on every driver.
async function openDb(dir) {
  const config =
    ENV.DATABASE_DRIVER === 'sqlite'
      ? { driver: 'sqlite', filename: path.join(dir, ENV.DATABASE_FILENAME) }
      : { driver: ENV.DATABASE_DRIVER, host: ENV.DATABASE_HOST, port: Number(ENV.DATABASE_PORT), user: ENV.DATABASE_USER, password: ENV.DATABASE_PASSWORD, database: ENV.DATABASE_NAME }
  const adapter = createAdapter(config)
  await adapter.connect()
  const plain = (row) => (row ? Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v])) : row)
  return {
    get: async (sql, params = []) => plain(await adapter.get(sql, params)),
    all: async (sql, params = []) => (await adapter.all(sql, params)).map(plain),
    run: (sql, params = []) => adapter.run(sql, params),
    close: () => adapter.close(),
  }
}

function startServer(label, cmd, cmdArgs, { cwd, port, env = {} }) {
  const child = spawn(cmd, cmdArgs, { cwd, env: { ...process.env, ...ENV, NODE_ENV: 'production', PORT: String(port), ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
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

// ---- auth.read-only ----------------------------------------------------------

// `target` was started with TYLIX_DB_READ_ONLY=1; `writer` is a normal server
// on the same database, where the person signs up and logs in.
async function readOnly(target, writer, db) {
  const result = { passed: 0, failed: 0 }
  const step = async (id, fn) => {
    try {
      await fn()
      result.passed++
    } catch (err) {
      result.failed++
      console.log(`  ✘ auth.read-only.${id} (${target.label}): ${err instanceof Failed ? err.message : err.stack}`)
    }
  }
  const email = `reader-${target.label}@example.com`
  const password = 'correct horse battery staple'
  const signup = await send(writer.base, { method: 'POST', path: '/api/register', body: { name: 'Reader', email, password } })
  check(signup.status < 300, `sign-up on ${writer.label}: ${signup.status} ${signup.text}`)
  await db.run('UPDATE users SET email_verified_at = created_at WHERE email = ?', [email])
  const login = await send(writer.base, { method: 'POST', path: '/api/login', body: { email, password } })
  check(login.status === 200, `login on ${writer.label}: ${login.status} ${login.text}`)
  const headers = cookieHeader(keep({}, login))
  const rows = async () => ({
    users: Number((await db.get('SELECT COUNT(*) AS n FROM users')).n),
    sessions: Number((await db.get('SELECT COUNT(*) AS n FROM auth_sessions')).n),
    store: Number((await db.get('SELECT COUNT(*) AS n FROM tylix_store')).n),
  })
  const before = await rows()
  const refused = (r) => {
    eq(r.status, 500, 'status')
    check(!/read.?only/i.test(r.text), `the answer says why: ${r.text}`)
  }

  await step('reads', async () => {
    const r = await send(target.base, { path: '/api/me', headers })
    json(r, 200)
    eq(r.json, (await send(writer.base, { path: '/api/me', headers })).json, 'body')
  })
  await step('register-refused', async () => refused(await send(target.base, { method: 'POST', path: '/api/register', body: { name: 'No', email: `no-${target.label}@example.com`, password } })))
  await step('login-refused', async () => refused(await send(target.base, { method: 'POST', path: '/api/login', body: { email, password } })))
  await step('nothing-changed', async () => eq(await rows(), before, 'rows'))
  return result
}

// ---- Main ------------------------------------------------------------------

async function runOn(driver) {
  const dir = process.env.TYLIX_AUTH_DIR ?? fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-auth-'))
  const targets = []
  let ok = true
  let drop = async () => {}
  let db = null
  try {
    console.log(`Auth conformance (contract/auth) on ${driver}, app in ${dir}`)
    drop = await freshDatabase(driver)
    provider = await startProvider({ clientId: ENV.OIDC_CLIENT_ID, clientSecret: ENV.OIDC_CLIENT_SECRET })
    ENV.OIDC_ISSUER = provider.issuer
    await prepare(dir)
    const node = startServer('node', process.execPath, [cli, 'start'], { cwd: dir, port: await freePort() })
    targets.push(node)
    for (const backend of backends) {
      targets.push(startServer(backend.name, backend.fixture('auth'), ['--app', dir], { cwd: dir, port: await freePort() }))
    }
    for (const t of targets) await waitUntilUp(t)
    db = await openDb(dir)

    const results = []
    for (const t of targets) {
      const result = await scenario(t, db)
      results.push({ target: t, ...result })
      console.log(`${result.failed === 0 ? '✔' : '✘'} ${t.label}: ${result.passed}/${result.passed + result.failed} auth.core + auth.sessions + auth.password + auth.extras + auth.permissions + auth.pages + auth.signin + auth.mfa steps`)
      if (result.failed > 0) ok = false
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
      if (differ > 0) ok = false
    }

    for (const other of targets.slice(1)) {
      const m = await mixed(node, other, db)
      console.log(`${m.failed === 0 ? '✔' : '✘'} auth.mixed (node + ${other.label}): ${m.passed}/${m.passed + m.failed} steps`)
      if (m.failed > 0) ok = false
    }

    // The same servers again, on a read-only connection.
    const env = { TYLIX_DB_READ_ONLY: '1' }
    const readers = [startServer('node', process.execPath, [cli, 'start'], { cwd: dir, port: await freePort(), env })]
    for (const backend of backends) readers.push(startServer(backend.name, backend.fixture('auth'), ['--app', dir], { cwd: dir, port: await freePort(), env }))
    targets.push(...readers)
    for (const t of readers) await waitUntilUp(t)
    for (const t of readers) {
      const r = await readOnly(t, node, db)
      console.log(`${r.failed === 0 ? '✔' : '✘'} auth.read-only (${t.label}): ${r.passed}/${r.passed + r.failed} steps`)
      if (r.failed > 0) ok = false
    }
  } catch (err) {
    console.error(err)
    ok = false
  } finally {
    await db?.close().catch(() => {})
    await provider?.close()
    for (const t of targets) t.child.kill('SIGTERM')
    await sleep(300)
    await drop().catch((err) => console.error(`Could not drop the ${driver} database: ${err.message}`))
    if (!ok) for (const t of targets) if (t.child.output.trim()) console.log(`--- ${t.label} output ---\n${t.child.output.slice(-3000)}`)
    if (flag('--keep') || process.env.TYLIX_AUTH_DIR) console.log(`Kept ${dir}`)
    else fs.rmSync(dir, { recursive: true, force: true })
  }
  return ok
}

const backends = selectBackends(option('--only'), { module: 'auth' })
const wanted = option('--db') ?? 'sqlite'
const drivers = wanted === 'all' ? Object.keys(DATABASES).filter((d) => !DATABASES[d] || process.env[DATABASES[d]]) : wanted.split(',')
let exitCode = 0
for (const driver of drivers) {
  if (!(driver in DATABASES)) {
    console.error(`Unknown --db ${driver}: use ${Object.keys(DATABASES).join(', ')} or all.`)
    process.exit(2)
  }
  if (!(await runOn(driver))) exitCode = 1
}
process.exit(exitCode)
