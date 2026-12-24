// Maintenance mode: "tylix off" takes the site offline, "tylix on" brings
// it back. While it is off every request gets a 503 (a page for browsers,
// JSON for everything else), except health checks, addresses on the allow
// list and visitors who entered the password.
//
// The state is a file, storage/framework/maintenance.json, so it reaches
// every worker process and keeps working while the database is down (the
// usual reason to go offline is a migration). The Rust server
// (tylix-http's maintenance.rs) reads the same file and answers the same
// way, byte for byte (contract/http).
//
//   {
//     "since": "2026-12-03T10:00:00.000Z",
//     "message": "Back in ten minutes." | null,
//     "retryAfter": 600 | null,          // seconds, sent as Retry-After
//     "password": "scrypt$..." | null,   // @tylix/auth's hash format
//     "token": "<64 hex>",               // the bypass cookie's value
//     "allow": ["203.0.113.7"]           // client IPs that are let through
//   }

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { hashPassword, verifyPassword } from '@tylix/auth'

export const MAINTENANCE_FILE = path.join('storage', 'framework', 'maintenance.json')
// The page's password form posts here.
export const MAINTENANCE_PATH = '/_maintenance'
export const MAINTENANCE_COOKIE = 'tylix_maintenance'
// How long a correct password lets the visitor in.
export const MAINTENANCE_COOKIE_SECONDS = 12 * 60 * 60
// Health checks and metrics keep answering, so a load balancer or
// orchestrator doesn't restart or drop the app while it is offline.
const EXEMPT_PATHS = new Set(['/health', '/ready', '/metrics'])
// The file is looked at no more than once a second per process.
const CHECK_EVERY_MS = 1000
// Password attempts per client IP and window, per process.
const MAX_ATTEMPTS = 10
const ATTEMPT_WINDOW_MS = 5 * 60 * 1000
const MAX_FORM_BYTES = 8 * 1024

export const DEFAULT_MAINTENANCE_MESSAGE = "We're making some improvements and will be back shortly."

export function maintenanceFile(baseDir = process.cwd()) {
  return path.join(baseDir, MAINTENANCE_FILE)
}

// The current state, or null when the site is online.
export async function readMaintenance(baseDir = process.cwd()) {
  let text
  try {
    text = await fsp.readFile(maintenanceFile(baseDir), 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
  return parseState(text)
}

// A file that can't be read as JSON still means "offline", without a
// password or allow list: failing closed is the safe side of a half-written
// or hand-edited file. "tylix on" removes it.
function parseState(text) {
  let data = null
  try {
    data = JSON.parse(text)
  } catch {
    data = null
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) data = {}
  const retry = Number(data.retryAfter)
  return {
    since: typeof data.since === 'string' ? data.since : null,
    message: typeof data.message === 'string' && data.message.trim() !== '' ? data.message : null,
    retryAfter: Number.isInteger(retry) && retry > 0 ? retry : null,
    password: typeof data.password === 'string' && data.password !== '' ? data.password : null,
    token: typeof data.token === 'string' && /^[0-9a-f]{32,128}$/.test(data.token) ? data.token : null,
    allow: Array.isArray(data.allow) ? data.allow.filter((ip) => typeof ip === 'string' && ip !== '') : [],
  }
}

// Takes the site offline (or changes the settings of a site that already
// is). A new bypass token is made every time, so cookies from an earlier
// maintenance window stop working.
export async function goOffline(baseDir = process.cwd(), { password = null, message = null, retryAfter = null, allow = [] } = {}) {
  const retry = retryAfter == null || retryAfter === '' ? null : Number(retryAfter)
  if (retry !== null && (!Number.isInteger(retry) || retry <= 0)) {
    throw new Error(`--retry must be a whole number of seconds above 0, got "${retryAfter}".`)
  }
  const state = {
    since: new Date().toISOString(),
    message: message && String(message).trim() !== '' ? String(message).trim() : null,
    retryAfter: retry,
    password: password ? await hashPassword(String(password)) : null,
    token: randomBytes(32).toString('hex'),
    allow: [...new Set(allow.map((ip) => String(ip).trim()).filter(Boolean))],
  }
  const file = maintenanceFile(baseDir)
  await fsp.mkdir(path.dirname(file), { recursive: true })
  // Written next to the real file, then renamed over it: a server reading
  // at the same moment sees the old file or the new one, never half of one.
  const temp = `${file}.${process.pid}.tmp`
  await fsp.writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  await fsp.rename(temp, file)
  return state
}

// Brings the site back. Resolves to false when it was already online.
export async function goOnline(baseDir = process.cwd()) {
  try {
    await fsp.unlink(maintenanceFile(baseDir))
    return true
  } catch (err) {
    if (err.code === 'ENOENT') return false
    throw err
  }
}

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

// A plain same-site path to return to after the password, else "/".
export function maintenanceNext(value) {
  // Browsers leave tabs and line ends out of a URL: "/\t/x" is "//x" to them.
  const next = String(value ?? '/').replace(/[\t\r\n]/g, '')
  return next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\') && !next.startsWith(MAINTENANCE_PATH) ? next : '/'
}

const ICON =
  '<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.5-.5-.5-2.5z"/></svg>'

// The page's own script: every few seconds it asks for the page the visitor
// wanted (HEAD, so nothing is downloaded) and goes there as soon as the
// answer isn't a 503, so an open tab comes back by itself after
// "tylix on". It also shows the line saying so, which is hidden without
// JavaScript (or with a Content-Security-Policy that blocks inline scripts).
// One line, kept byte for byte in tylix-http's maintenance_text.rs.
export const MAINTENANCE_LIVE_SCRIPT =
  '(function(){var s=document.currentScript,next=(s&&s.getAttribute("data-next"))||"/",live=document.getElementById("live");if(live)live.hidden=false;function later(){setTimeout(check,5000)}function check(){fetch(next,{method:"HEAD",cache:"no-store",credentials:"same-origin"}).then(function(r){if(r.status!==503)location.replace(next);else later()},later)}later()})();'

// The page a browser gets while the site is offline. Self-contained (no
// stylesheet, script, font or image from the app, which are all offline
// too). With a password set, it has a form to enter it.
//
// tylix-http's maintenance.rs renders the same bytes: change both.
export function renderMaintenancePage({ message = null, passwordForm = false, next = '/', error = null } = {}) {
  const form = passwordForm
    ? `<form method="post" action="${MAINTENANCE_PATH}">
      <input type="hidden" name="next" value="${esc(next)}">
      <label for="password">Have the password?</label>
      <div class="row">
        <input id="password" name="password" type="password" autocomplete="current-password" required${error ? ' autofocus aria-invalid="true" aria-describedby="error"' : ''}>
        <button type="submit">Enter</button>
      </div>
${error ? `      <p class="error" id="error" role="alert">${esc(error)}</p>\n` : ''}    </form>
`
    : ''
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Down for maintenance</title>
<style>
  * { box-sizing: border-box; }
  :root { --bg:#f3f2f6; --card:#ffffff; --border:#dedbe6; --text:#17151c; --muted:#6b6878; --brand:#0034ca; --tone:#b06c08; --tone-soft:rgba(176,108,8,.12); --error:#cd3c3c; color-scheme: light dark; }
  @media (prefers-color-scheme: dark) { :root { --bg:#17161c; --card:#211f27; --border:#34313d; --text:#ecebf1; --muted:#9592a3; --brand:#3563ff; --tone:#ffc46b; --tone-soft:rgba(255,196,107,.12); --error:#ff7b7b; } }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; padding:24px; background:var(--bg); color:var(--text); font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Inter, sans-serif; -webkit-font-smoothing:antialiased; }
  .card { width:100%; max-width:440px; text-align:center; padding:36px 32px 32px; background:var(--card); border:1px solid var(--border); border-radius:20px; box-shadow:0 12px 32px -16px rgba(0,0,0,.25); }
  .icon { width:60px; height:60px; margin:0 auto 18px; border-radius:50%; display:grid; place-items:center; color:var(--tone); background:var(--tone-soft); }
  .code { font-size:12px; font-weight:700; letter-spacing:.1em; color:var(--tone); margin:0 0 6px; }
  h1 { margin:0 0 8px; font-size:22px; letter-spacing:-.01em; }
  p.msg { margin:0; color:var(--muted); font-size:14px; line-height:1.6; }
  form { margin:24px 0 0; padding:20px 0 0; border-top:1px solid var(--border); text-align:left; }
  label { display:block; margin:0 0 8px; font-size:13px; font-weight:600; }
  .row { display:flex; gap:8px; }
  input[type=password] { flex:1; min-width:0; padding:9px 12px; font:inherit; font-size:14px; color:var(--text); background:var(--bg); border:1px solid var(--border); border-radius:9px; }
  input[type=password]:focus { outline:2px solid var(--brand); outline-offset:1px; }
  button { padding:9px 18px; font:inherit; font-size:14px; font-weight:600; color:#fff; background:var(--brand); border:0; border-radius:9px; cursor:pointer; }
  .error { margin:10px 0 0; font-size:13px; color:var(--error); }
  .live { margin:14px 0 0; font-size:12px; color:var(--muted); }
</style>
</head>
<body>
  <main class="card">
    <div class="icon">${ICON}</div>
    <p class="code">503</p>
    <h1>Down for maintenance</h1>
    <p class="msg">${esc(message ?? DEFAULT_MAINTENANCE_MESSAGE)}</p>
    <p class="live" id="live" hidden>This page reloads by itself when the site is back.</p>
    ${form}</main>
  <script data-next="${esc(next)}">${MAINTENANCE_LIVE_SCRIPT}</script>
</body>
</html>
`
}

function cookieValue(header, name) {
  for (const part of String(header ?? '').split(';')) {
    const at = part.indexOf('=')
    if (at === -1) continue
    if (part.slice(0, at).trim() === name) return part.slice(at + 1).trim()
  }
  return null
}

// "::ffff:203.0.113.7" (an IPv4 client on a dual-stack socket) is
// 203.0.113.7, so "--allow 203.0.113.7" matches it.
export function plainIp(ip) {
  const value = String(ip ?? '')
  return value.toLowerCase().startsWith('::ffff:') && value.includes('.') ? value.slice(7) : value
}

function sameToken(given, expected) {
  if (!given || !expected || given.length !== expected.length) return false
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected))
}

function readSmallBody(req, maxBytes) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let tooBig = false
    req.on('data', (chunk) => {
      if (tooBig) return
      size += chunk.length
      if (size > maxBytes) {
        tooBig = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(tooBig ? null : Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => resolve(null))
  })
}

// The password and return path from a form post or a JSON body.
function parseForm(raw, contentType) {
  const type = String(contentType ?? '').split(';')[0].trim().toLowerCase()
  if (type === 'application/json') {
    try {
      const data = JSON.parse(raw)
      return { password: typeof data?.password === 'string' ? data.password : '', next: data?.next, json: true }
    } catch {
      return { password: '', next: '/', json: true }
    }
  }
  const params = new URLSearchParams(raw)
  return { password: params.get('password') ?? '', next: params.get('next'), json: false }
}

// Decides, per request, whether maintenance mode answers it. One per server.
//
//   const gate = createMaintenanceGate(baseDir)
//   if (await gate.intercept(req, res, { wantsHtml })) return   // answered
export function createMaintenanceGate(baseDir = process.cwd()) {
  const file = maintenanceFile(baseDir)
  let checkedAt = 0
  let seen = null // `${mtimeMs}:${size}` of the file last read
  let state = null
  let checking = null // the look at the file that is going on
  const attempts = new Map() // ip -> { count, resetAt }

  // Until the first look is done nobody knows whether the site is offline,
  // so everybody waits for it. Later ones go by what was there a second ago.
  async function current() {
    if (Date.now() - checkedAt < CHECK_EVERY_MS) return state
    if (checking) return checkedAt ? state : checking
    checking = check()
    try {
      return await checking
    } finally {
      checkedAt = Date.now()
      checking = null
    }
  }

  async function check() {
    let stat
    try {
      stat = await fsp.stat(file)
    } catch {
      seen = null
      state = null
      return null
    }
    const key = `${stat.mtimeMs}:${stat.size}`
    if (key !== seen) {
      seen = key
      try {
        state = parseState(await fsp.readFile(file, 'utf8'))
      } catch {
        state = parseState('')
      }
    }
    return state
  }

  function limited(ip) {
    const now = Date.now()
    if (attempts.size > 10_000) {
      for (const [key, entry] of attempts) if (entry.resetAt <= now) attempts.delete(key)
    }
    let entry = attempts.get(ip)
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + ATTEMPT_WINDOW_MS }
      attempts.set(ip, entry)
    }
    entry.count++
    return entry.count > MAX_ATTEMPTS
  }

  function sendPage(res, status, page, retryAfter) {
    res.statusCode = status
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    if (retryAfter) res.setHeader('Retry-After', String(retryAfter))
    res.end(page)
  }

  function sendJson(res, status, body, retryAfter) {
    res.setHeader('Cache-Control', 'no-store')
    if (retryAfter) res.setHeader('Retry-After', String(retryAfter))
    res.status(status).json(body)
  }

  // A form post (the page's own form) is answered with the page or a
  // redirect; a JSON post with JSON.
  async function login(req, res, down) {
    const raw = await readSmallBody(req, MAX_FORM_BYTES)
    const form = parseForm(raw ?? '', req.headers['content-type'])
    const next = maintenanceNext(form.next)
    const html = !form.json
    const answer = (status, error) =>
      html
        ? sendPage(res, status, renderMaintenancePage({ message: down.message, passwordForm: true, next, error }), down.retryAfter)
        : sendJson(res, status, { error, maintenance: true }, down.retryAfter)

    if (limited(req.ip ?? 'unknown')) return answer(429, 'Too many attempts. Try again in a few minutes.')
    if (!(await verifyPassword(form.password, down.password))) return answer(401, "That password isn't right.")

    const cookie = [
      `${MAINTENANCE_COOKIE}=${down.token}`,
      'Path=/',
      `Max-Age=${MAINTENANCE_COOKIE_SECONDS}`,
      'HttpOnly',
      'SameSite=Lax',
      ...(req.secure ? ['Secure'] : []),
    ].join('; ')
    res.setHeader('Set-Cookie', cookie)
    res.setHeader('Cache-Control', 'no-store')
    if (html) {
      res.statusCode = 303
      res.setHeader('Location', next)
      res.end()
      return
    }
    sendJson(res, 200, { ok: true })
  }

  return {
    file,
    current,
    // True when the request was answered here (the site is offline and
    // this visitor isn't let through).
    // True when the site is known to be online: nothing to wait for. False
    // when it is offline, or when it is time to look at the file again.
    online() {
      return state === null && Date.now() - checkedAt < CHECK_EVERY_MS
    },
    async intercept(req, res, { wantsHtml = false } = {}) {
      const down = await current()
      if (!down) return false
      const url = String(req.url ?? '/')
      const queryAt = url.indexOf('?')
      const pathname = queryAt === -1 ? url : url.slice(0, queryAt)
      if (EXEMPT_PATHS.has(pathname)) return false
      if (down.allow.some((ip) => plainIp(ip) === plainIp(req.ip))) return false
      if (down.token && sameToken(cookieValue(req.headers.cookie, MAINTENANCE_COOKIE), down.token)) return false

      if (pathname === MAINTENANCE_PATH && req.method === 'POST' && down.password && down.token) {
        await login(req, res, down)
        return true
      }

      const message = down.message ?? DEFAULT_MAINTENANCE_MESSAGE
      if (wantsHtml) {
        sendPage(res, 503, renderMaintenancePage({ message: down.message, passwordForm: Boolean(down.password && down.token), next: maintenanceNext(url) }), down.retryAfter)
      } else {
        sendJson(res, 503, { error: message, maintenance: true }, down.retryAfter)
      }
      return true
    },
  }
}

// For "tylix off": whether the folder looks like the app (a stray "tylix
// off" in another folder would take nothing offline).
export function looksLikeApp(baseDir = process.cwd()) {
  return ['tylix.config.ts', 'tylix.config.js', 'tylix.config.mjs', 'package.json'].some((name) => fs.existsSync(path.join(baseDir, name)))
}
