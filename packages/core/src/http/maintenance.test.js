import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { Router } from '../router/Router.js'
import { Server } from './Server.js'
import {
  createMaintenanceGate,
  goOffline,
  goOnline,
  maintenanceFile,
  maintenanceNext,
  readMaintenance,
  renderMaintenancePage,
  MAINTENANCE_COOKIE,
} from './maintenance.js'

const BROWSER = { 'sec-fetch-dest': 'document', accept: 'text/html' }

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-maintenance-'))
  const router = new Router()
  router.get('/api/ping', (req, res) => res.json({ pong: true }))
  router.get('/health', (req, res) => res.json({ status: 'ok' }))
  const server = new Server(router, { maintenance: dir })
  const http = server.listen(0)
  const url = `http://127.0.0.1:${http.address().port}`
  t.after(async () => {
    http.close()
    await fs.rm(dir, { recursive: true, force: true })
  })
  return { dir, url }
}

function rawGet(url, headers) {
  return new Promise((resolve, reject) => {
    http
      .get(url, { headers }, (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => (body += chunk))
        res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body }))
      })
      .on('error', reject)
  })
}

// The server looks at the file at most once a second.
const settle = () => new Promise((resolve) => setTimeout(resolve, 1100))

test('online: requests pass through', async (t) => {
  const { url } = await setup(t)
  const res = await fetch(`${url}/api/ping`)
  assert.equal(res.status, 200)
})

test('a server that starts offline answers nobody before it has looked', async (t) => {
  const { dir, url } = await setup(t)
  await goOffline(dir, {})
  const statuses = await Promise.all(Array.from({ length: 20 }, async () => (await fetch(`${url}/api/ping`)).status))
  assert.deepEqual([...new Set(statuses)], [503])
  // The same without a network in between.
  const gate = createMaintenanceGate(dir)
  assert.equal(gate.online(), false)
  const states = await Promise.all([gate.current(), gate.current(), gate.current()])
  assert.ok(states.every(Boolean))
})

test('offline: 503 JSON for API calls, a page for browsers, health checks still answer', async (t) => {
  const { dir, url } = await setup(t)
  await goOffline(dir, { message: 'Back at 10.', retryAfter: 600 })
  await settle()

  const api = await fetch(`${url}/api/ping`)
  assert.equal(api.status, 503)
  assert.equal(api.headers.get('retry-after'), '600')
  assert.equal(api.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await api.json(), { error: 'Back at 10.', maintenance: true })

  const page = await fetch(`${url}/dashboard`, { headers: BROWSER })
  assert.equal(page.status, 503)
  assert.match(page.headers.get('content-type'), /text\/html/)
  const html = await page.text()
  assert.match(html, /Down for maintenance/)
  assert.match(html, /Back at 10\./)
  assert.doesNotMatch(html, /<form/, 'no password: no form')

  // A page load passed on by a service worker (@tylix/pwa): Chrome sends
  // Sec-Fetch-Dest: empty, but the mode stays navigate. Still the page.
  // (node:http, because fetch sets Sec-Fetch-Mode itself.)
  const viaWorker = await rawGet(`${url}/dashboard`, { accept: 'text/html', 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'navigate' })
  assert.equal(viaWorker.status, 503)
  assert.match(viaWorker.type, /text\/html/)
  assert.match(viaWorker.body, /Down for maintenance/)

  const health = await fetch(`${url}/health`)
  assert.equal(health.status, 200)

  assert.equal(await goOnline(dir), true)
  assert.equal(await goOnline(dir), false)
  await settle()
  assert.equal((await fetch(`${url}/api/ping`)).status, 200)
})

test('the password lets a visitor in with a cookie; a wrong one does not', async (t) => {
  const { dir, url } = await setup(t)
  await goOffline(dir, { password: 'open sesame' })
  await settle()

  const page = await (await fetch(`${url}/posts?page=2`, { headers: BROWSER })).text()
  assert.match(page, /<form method="post" action="\/_maintenance">/)
  assert.match(page, /name="next" value="\/posts\?page=2"/)

  const form = (password) =>
    fetch(`${url}/_maintenance`, {
      method: 'POST',
      redirect: 'manual',
      headers: { ...BROWSER, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password, next: '/posts?page=2' }),
    })

  const wrong = await form('nope')
  assert.equal(wrong.status, 401)
  assert.match(await wrong.text(), /That password isn&#39;t right\.|That password isn't right\./)

  const right = await form('open sesame')
  assert.equal(right.status, 303)
  assert.equal(right.headers.get('location'), '/posts?page=2')
  const cookie = right.headers.get('set-cookie')
  assert.match(cookie, new RegExp(`^${MAINTENANCE_COOKIE}=[0-9a-f]{64}; Path=/; Max-Age=43200; HttpOnly; SameSite=Lax$`))

  const inside = await fetch(`${url}/api/ping`, { headers: { cookie: cookie.split(';')[0] } })
  assert.equal(inside.status, 200)

  const forged = await fetch(`${url}/api/ping`, { headers: { cookie: `${MAINTENANCE_COOKIE}=${'0'.repeat(64)}` } })
  assert.equal(forged.status, 503)

  // Going offline again makes a new token: old cookies stop working.
  await goOffline(dir, { password: 'open sesame' })
  await settle()
  assert.equal((await fetch(`${url}/api/ping`, { headers: { cookie: cookie.split(';')[0] } })).status, 503)
})

test('the password works as JSON too', async (t) => {
  const { dir, url } = await setup(t)
  await goOffline(dir, { password: 'pw-123' })
  await settle()
  const res = await fetch(`${url}/_maintenance`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'pw-123' }),
  })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { ok: true })
  assert.ok(res.headers.get('set-cookie'))
})

test('without a password, posting to /_maintenance is just another blocked request', async (t) => {
  const { dir, url } = await setup(t)
  await goOffline(dir)
  await settle()
  const res = await fetch(`${url}/_maintenance`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: '' }),
  })
  assert.equal(res.status, 503)
})

test('password attempts are limited per address', async (t) => {
  const { dir, url } = await setup(t)
  await goOffline(dir, { password: 'right' })
  await settle()
  const statuses = []
  for (let i = 0; i < 11; i++) {
    const res = await fetch(`${url}/_maintenance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    })
    statuses.push(res.status)
  }
  assert.deepEqual(statuses, [...Array(10).fill(401), 429])
})

test('allowed addresses get through', async (t) => {
  const { dir, url } = await setup(t)
  await goOffline(dir, { allow: ['127.0.0.1', '::ffff:127.0.0.1', '::1'] })
  await settle()
  assert.equal((await fetch(`${url}/api/ping`)).status, 200)
})

test('the state file: written whole, password hashed, unreadable means offline', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-maintenance-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))

  assert.equal(await readMaintenance(dir), null)
  const state = await goOffline(dir, { password: 'secret', retryAfter: '60', allow: ['1.2.3.4', '1.2.3.4'] })
  assert.match(state.password, /^scrypt\$/)
  assert.equal(state.retryAfter, 60)
  assert.deepEqual(state.allow, ['1.2.3.4'])
  const raw = await fs.readFile(maintenanceFile(dir), 'utf8')
  assert.doesNotMatch(raw, /"secret"/)

  await assert.rejects(goOffline(dir, { retryAfter: 'soon' }), /--retry/)

  await fs.writeFile(maintenanceFile(dir), '{ not json')
  const broken = await readMaintenance(dir)
  assert.equal(broken.password, null)
  assert.deepEqual(broken.allow, [])
})

test('next only returns to a same-site path', () => {
  assert.equal(maintenanceNext('/posts?x=1'), '/posts?x=1')
  assert.equal(maintenanceNext('//evil.example'), '/')
  assert.equal(maintenanceNext('/\\evil.example'), '/')
  // Browsers leave these out of a URL.
  assert.equal(maintenanceNext('/\t/evil.example'), '/')
  assert.equal(maintenanceNext('/a\r\nb'), '/ab')
  assert.equal(maintenanceNext('https://evil.example'), '/')
  assert.equal(maintenanceNext('/_maintenance'), '/')
  assert.equal(maintenanceNext(null), '/')
})

test('the page escapes the message and the return path', () => {
  const html = renderMaintenancePage({ message: '<b>hi</b>', passwordForm: true, next: '/"><script>', error: 'x' })
  assert.match(html, /&lt;b&gt;hi&lt;\/b&gt;/)
  assert.match(html, /value="\/&quot;&gt;&lt;script&gt;"/)
  assert.doesNotMatch(html, /<script>/)
})
