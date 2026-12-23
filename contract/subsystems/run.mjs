// The subsystem conformance modules (rfcs/0001-rust-backend.md, step R5):
// cache, queue, mail and channels, with a Node server and another
// backend's (and their workers and channel servers) on one database and
// one store.
//
//   cache.*     a value cached by either backend is read, counted,
//               forgotten and cleared by the other; remember() computes once
//   queue.*     jobs dispatched by either backend run on the worker that
//               has them (Node's and the other backend's workers share one queue); retries,
//               permanent failures, jobs reclaimed from a stopped worker,
//               pruning of finished jobs, and the rows they leave match
//   mail.*      both send the same view through SMTP (a fake server here):
//               the messages and their mail_logs rows match
//   channels.*  broadcast() from either backend reaches the clients of
//               both channel servers; a client message relayed by one
//               server reaches the other's clients
//
//   node contract/subsystems/run.mjs                  store: database (SQLite)
//   node contract/subsystems/run.mjs --store all      also redis (TYLIX_TEST_REDIS)
//   node contract/subsystems/run.mjs --db all         also MySQL, MariaDB and
//                                                     Postgres (TYLIX_TEST_MYSQL,
//                                                     TYLIX_TEST_MARIADB,
//                                                     TYLIX_TEST_POSTGRES)
//   node contract/subsystems/run.mjs --only rust      Node plus the backends named
//                                                     (default: every backend in
//                                                     contract/lib/backends.mjs), one
//                                                     fresh app per backend
//   node contract/subsystems/run.mjs --keep           leave the work folder

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { selectBackends } from '../lib/backends.mjs'
import { collector, collectorEnv } from '../lib/collector.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const fixture = path.join(root, 'contract', 'subsystems', 'fixture')
const cli = path.join(root, 'packages', 'cli', 'src', 'index.js')
const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const option = (name) => {
  const i = args.indexOf(name)
  return i === -1 ? undefined : args[i + 1]
}
const require = createRequire(path.join(root, 'package.json'))
const WebSocket = require('ws')
const { createAdapter } = await import(pathToFileURL(path.join(root, 'packages', 'orm', 'src', 'index.js')).href)

const ENV = {
  AUTH_SECRET: 'subsystems-conformance-secret-not-for-production-0123',
  DATABASE_DRIVER: 'sqlite',
  DATABASE_FILENAME: 'storage/app.sqlite',
  STORE_DRIVER: 'database',
  APP_NAME: 'Subsystems Conformance',
  MAIL_DRIVER: 'smtp',
  MAIL_HOST: '127.0.0.1',
  MAIL_FROM: 'Conformance App <app@conformance.test>',
  CSP_MODE: 'off',
  APP_DEBUG: 'false',
  AUTO_PORT: 'false',
  LOG_LEVEL: 'warn',
  WORKERS: '1',
  METRICS: 'true',
  TZ: 'UTC',
}

// ---- Helpers ---------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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

function post(base, urlPath, body, headers = {}) {
  const url = new URL(base)
  const payload = JSON.stringify(body ?? {})
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: url.hostname, port: url.port, method: 'POST', path: urlPath, agent: false, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...headers } },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json
          try {
            json = JSON.parse(text)
          } catch {}
          resolve({ status: res.statusCode, json, text })
        })
      },
    )
    req.on('error', reject)
    req.end(payload)
  })
}

class Failed extends Error {}
function check(condition, message) {
  if (!condition) throw new Failed(message)
}
function eq(actual, expected, what) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Failed(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

async function waitFor(what, fn, timeoutMs = 15000) {
  const started = Date.now()
  let last
  while (Date.now() - started < timeoutMs) {
    try {
      last = await fn()
      if (last) return last
    } catch (err) {
      last = err
    }
    await sleep(100)
  }
  throw new Failed(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`)
}

// ---- A fake SMTP server: keeps every message --------------------------------

function smtpServer() {
  const messages = []
  const server = net.createServer((socket) => {
    let mail = null
    let data = null
    let buffer = ''
    const say = (line) => socket.write(`${line}\r\n`)
    say('220 conformance.test ESMTP')
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      while (true) {
        if (data !== null) {
          const end = buffer.indexOf('\r\n.\r\n')
          if (end === -1) return
          data += buffer.slice(0, end)
          buffer = buffer.slice(end + 5)
          messages.push({ ...mail, raw: data.replace(/^\.\./gm, '.') })
          mail = null
          data = null
          say('250 2.0.0 queued')
          continue
        }
        const nl = buffer.indexOf('\r\n')
        if (nl === -1) return
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 2)
        const verb = line.split(' ')[0].toUpperCase()
        if (verb === 'EHLO' || verb === 'HELO') say('250-conformance.test\r\n250 8BITMIME')
        else if (verb === 'MAIL') {
          mail = { from: /<(.*)>/.exec(line)?.[1] ?? '', to: [] }
          say('250 OK')
        } else if (verb === 'RCPT') {
          mail?.to.push(/<(.*)>/.exec(line)?.[1] ?? '')
          say('250 OK')
        } else if (verb === 'DATA') {
          data = ''
          say('354 go ahead')
        } else if (verb === 'QUIT') {
          say('221 bye')
          socket.end()
        } else say('250 OK')
      }
    })
    socket.on('error', () => {})
  })
  return { server, messages }
}

// A raw message as comparable parts: headers (no Date, Message-ID or
// boundaries) and every decoded text part.
function parseMime(raw) {
  const [head, ...rest] = raw.split('\r\n\r\n')
  const body = rest.join('\r\n\r\n')
  const headers = {}
  for (const line of head.replace(/\r\n /g, ' ').split('\r\n')) {
    const i = line.indexOf(':')
    const name = line.slice(0, i).toLowerCase()
    if (['date', 'message-id'].includes(name)) continue
    headers[name] = line.slice(i + 1).trim().replace(/boundary="[^"]+"/, 'boundary="<b>"')
  }
  const parts = []
  for (const part of body.split(/\r\n--tylix-[0-9a-f]+(?:--)?\r\n?/)) {
    const m = /Content-Type: ([^;\r\n]+)[\s\S]*?Content-Transfer-Encoding: base64\r\n\r\n([\s\S]*)$/.exec(part)
    if (m) parts.push({ type: m[1], text: Buffer.from(m[2].replace(/\s+/g, ''), 'base64').toString('utf8') })
  }
  return { headers, parts }
}

// ---- Processes ---------------------------------------------------------------

function run(cmd, cmdArgs, opts) {
  const result = spawnSync(cmd, cmdArgs, { stdio: 'pipe', encoding: 'utf8', ...opts })
  if (result.status !== 0) throw new Error(`${cmd} ${cmdArgs.join(' ')} failed (${result.status}):\n${result.stdout}\n${result.stderr}`)
  return result.stdout
}

function start(label, cmd, cmdArgs, { cwd, env = {} }) {
  const child = spawn(cmd, cmdArgs, { cwd, env: { ...process.env, ...ENV, OTEL_SERVICE_NAME: label, NODE_ENV: 'production', ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  child.output = ''
  child.stdout.on('data', (d) => (child.output += d))
  child.stderr.on('data', (d) => (child.output += d))
  return { label, child }
}

async function waitUntilUp(target) {
  await waitFor(`${target.label} /health`, async () => {
    if (target.child.exitCode !== null) throw new Error(`${target.label} exited with ${target.child.exitCode}:\n${target.child.output}`)
    const url = new URL(target.base)
    return new Promise((resolve) => {
      http.get({ host: url.hostname, port: url.port, path: '/health', agent: false }, (res) => {
        res.resume()
        resolve(res.statusCode === 200)
      }).on('error', () => resolve(false))
    })
  }, 60000)
}

async function waitForPort(target, port) {
  await waitFor(`${target.label} on port ${port}`, () => {
    if (target.child.exitCode !== null) throw new Error(`${target.label} exited with ${target.child.exitCode}:\n${target.child.output}`)
    return new Promise((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.end()
        resolve(true)
      })
      socket.on('error', () => resolve(false))
    })
  }, 60000)
}

// A WebSocket client on `channel` that keeps every message it receives.
function client(port, channel) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/${channel}`)
  const received = []
  const closed = new Promise((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })))
  ws.on('message', (data) => received.push(JSON.parse(data.toString())))
  const open = new Promise((resolve, reject) => {
    ws.on('open', resolve)
    ws.on('error', reject)
  })
  return { ws, received, open, closed }
}

// ---- The modules ---------------------------------------------------------------

async function modules({ node, other, nodeChannels, otherChannels, smtp, traces, db, store, seeds, seed }) {
  // The other backend's jobs are <Label>Echo, <Label>Flaky, <Label>Fails
  // (contract/describe/README.md); Node's are NodeEcho, ...
  const P = other.jobPrefix
  const workers = ['Node', P]
  const byWorker = new RegExp(`^(Node|${P})`)
  let passed = 0
  let failed = 0
  async function step(id, fn) {
    try {
      await fn()
      passed++
    } catch (err) {
      failed++
      console.log(`  ✘ ${id} (${store}): ${err instanceof Failed ? err.message : err.stack}`)
    }
  }
  const sides = [
    [node, other],
    [other, node],
  ]

  // cache.*
  for (const [a, b] of sides) {
    const name = `${a.label}-sets`
    await step(`cache.set-on-${a.label}-get-on-${b.label}`, async () => {
      eq((await post(a.base, '/api/cache/set', { name, value: { n: 1, list: ['x', 2] }, ttl: 60 })).json, { ok: true }, 'set')
      eq((await post(b.base, '/api/cache/get', { name })).json, { value: { n: 1, list: ['x', 2] }, has: true }, 'get')
    })
    await step(`cache.forget-on-${b.label}`, async () => {
      await post(b.base, '/api/cache/forget', { name })
      eq((await post(a.base, '/api/cache/get', { name })).json, { value: null, has: false }, 'gone on the other side')
    })
    await step(`cache.expiry-on-${a.label}`, async () => {
      await post(a.base, '/api/cache/set', { name: `${name}-short`, value: 'x', ttl: 1 })
      eq((await post(b.base, '/api/cache/get', { name: `${name}-short` })).json.has, true, 'before expiry')
      await sleep(1200)
      eq((await post(b.base, '/api/cache/get', { name: `${name}-short` })).json, { value: null, has: false }, 'after expiry')
    })
    await step(`cache.remember-on-${a.label}-then-${b.label}`, async () => {
      const first = (await post(a.base, '/api/cache/remember', { name: `${name}-remembered`, ttl: 60, at: 1 })).json.value
      eq(first, { computedBy: a.label, at: 1 }, 'computed by the first')
      const second = (await post(b.base, '/api/cache/remember', { name: `${name}-remembered`, ttl: 60, at: 2 })).json.value
      eq(second, first, 'the second reads it')
    })
    await step(`cache.clear-prefix-on-${b.label}`, async () => {
      for (const k of ['p:1', 'p:2', 'p_3']) await post(a.base, '/api/cache/set', { name: `${a.label}-${k}`, value: 1 })
      eq((await post(b.base, '/api/cache/clear', { prefix: `${a.label}-p:` })).json, { cleared: 2 }, 'cleared')
      eq((await post(a.base, '/api/cache/get', { name: `${a.label}-p_3` })).json.has, true, 'LIKE wildcards are literal')
    })
  }
  await step('cache.counters-shared', async () => {
    const key = 'conformance:counter'
    const counts = []
    for (const target of [node, other, node, other]) counts.push((await post(target.base, '/api/store/increment', { key, by: 2, ttlMs: 60000 })).json.value)
    eq(counts, [2, 4, 6, 8], 'one counter')
  })

  // queue.*
  const dispatch = (target, job, payload, delay) => post(target.base, '/api/dispatch', { job, payload, delay })
  const jobRow = (id) => db.get('SELECT job, payload, status, attempts, error, available_at FROM jobs WHERE id = ?', [id])
  const finished = (id) => waitFor(`job #${id}`, async () => {
    const row = await jobRow(id)
    return row && ['done', 'failed'].includes(row.status) ? row : null
  })
  const results = (job) => db.all('SELECT worker, job, payload, attempt FROM job_results WHERE job = ? ORDER BY id', [job])
  for (const [a] of sides) {
    for (const worker of workers) {
      await step(`queue.echo-${worker.toLowerCase()}-dispatched-on-${a.label}`, async () => {
        const { id } = (await dispatch(a, `${worker}Echo`, { from: a.label, n: 1 })).json
        const row = await finished(id)
        eq({ ...row, payload: JSON.parse(row.payload) }, { job: `${worker}Echo`, payload: { from: a.label, n: 1 }, status: 'done', attempts: 1, error: null, available_at: null }, 'job row')
      })
    }
  }
  await step('queue.ran-on-the-right-worker', async () => {
    eq((await results('NodeEcho')).map((r) => r.worker), ['node', 'node'], 'NodeEcho')
    eq((await results(`${P}Echo`)).map((r) => r.worker), [other.label, other.label], `${P}Echo`)
  })
  const outcomes = {}
  for (const worker of workers) {
    await step(`queue.retry-${worker.toLowerCase()}`, async () => {
      const { id } = (await dispatch(node, `${worker}Flaky`, { k: 1 })).json
      const row = await finished(id)
      outcomes[`${worker}Flaky`] = row
      eq([row.status, row.attempts, row.error], ['done', 2, null], 'done on the second attempt')
      eq((await results(`${worker}Flaky`)).filter((r) => JSON.parse(r.payload).k === 1).map((r) => r.attempt), [1, 2], 'attempts')
    })
    await step(`queue.permanent-failure-${worker.toLowerCase()}`, async () => {
      const { id } = (await dispatch(other, `${worker}Fails`, { k: 2 })).json
      const row = await finished(id)
      outcomes[`${worker}Fails`] = row
      eq([row.status, row.attempts, row.error], ['failed', 2, 'gave up'], 'failed for good on attempt 2 of 5')
    })
  }
  // More jobs than one look at the table reads, on workers that run several
  // at a time: each runs once.
  for (const worker of workers) {
    await step(`queue.backlog-${worker.toLowerCase()}`, async () => {
      const jobs = []
      for (let n = 0; n < 30; n++) jobs.push((await dispatch(n % 2 ? node : other, `${worker}Echo`, { backlog: n })).json.id)
      for (const id of jobs) eq((await finished(id)).status, 'done', `job #${id}`)
      const ran = (await results(`${worker}Echo`)).map((r) => JSON.parse(r.payload).backlog).filter((n) => n !== undefined)
      eq(ran.sort((a, b) => a - b), Array.from({ length: 30 }, (_, n) => n), 'each job once')
    })
  }
  await step('queue.rows-match', async () => {
    const strip = (row) => ({ ...row, job: row?.job?.replace(byWorker, '*'), available_at: row?.available_at ? '<time>' : null })
    eq(strip(outcomes[`${P}Flaky`]), strip(outcomes.NodeFlaky), 'retried job rows')
    eq(strip(outcomes[`${P}Fails`]), strip(outcomes.NodeFails), 'failed job rows')
  })
  for (const server of [node, other]) {
    await step(`queue.metrics-${server.label}`, async () => {
      const text = await (await fetch(`${server.base}/metrics`)).text()
      const value = (series) => Number(text.split('\n').find((line) => line.startsWith(`${series} `))?.split(' ')[1] ?? NaN)
      check(value(`db_query_duration_seconds_count{driver="${ENV.DATABASE_DRIVER}"}`) > 0, 'statements are timed')
      check(value('tylix_jobs_pending') >= 0, 'the queue is counted')
      // Node opens one connection to SQLite, not a pool.
      if (server !== node || ENV.DATABASE_DRIVER !== 'sqlite') {
        check(value('db_pool_max') > 0, 'the pool has a size')
        check(value('db_pool_connections{state="idle"}') + value('db_pool_connections{state="used"}') > 0, 'connections are open')
      }
    })
  }
  // One trace from the caller through the request, its statement and the job,
  // whichever backends those are.
  let traceNumber = 0
  const traced = async (target, worker, flags) => {
    const traceId = (++traceNumber).toString(16).padStart(32, 'a')
    const { id } = (await post(target.base, '/api/dispatch', { job: `${worker}Echo`, payload: { traced: true } }, { traceparent: `00-${traceId}-00f067aa0ba902b7-${flags}` })).json
    await finished(id)
    return { id, traceId, spans: () => traces.spans.filter((s) => s.traceId === traceId) }
  }
  for (const [a] of sides) {
    for (const worker of workers) {
      await step(`queue.traced-${worker.toLowerCase()}-dispatched-on-${a.label}`, async () => {
        const { id, spans } = await traced(a, worker, '01')
        const label = `${worker === 'Node' ? 'node' : other.label}-worker`
        const one = (name) => spans().find((s) => s.name === name)
        const all = await waitFor('the spans', () => {
          const all = [one('POST /api/dispatch'), one(`dispatch ${worker}Echo`), one(`job ${worker}Echo`)]
          return all.every(Boolean) && all.every((parent) => spans().some((s) => s.kind === 3 && s.parentSpanId === parent.spanId) || parent === all[0]) ? all : null
        }, 5000)
        const [request, sent, job] = all
        eq([request.kind, request.parentSpanId, request.service], [2, '00f067aa0ba902b7', a.label], 'the request goes on from the caller')
        const { 'tylix.request_id': requestId, ...attributes } = request.attributes
        eq(Object.entries(attributes).sort(), Object.entries({ 'http.request.method': 'POST', 'http.route': '/api/dispatch', 'http.response.status_code': 200, 'url.path': '/api/dispatch' }).sort(), 'the request')
        check(requestId, 'the request id')
        eq([sent.kind, sent.parentSpanId, sent.service], [4, request.spanId, a.label], 'the dispatch is in the request')
        eq([job.kind, job.parentSpanId, job.service], [5, sent.spanId, label], 'the job goes on from the dispatch')
        eq(
          Object.entries(job.attributes).sort(),
          Object.entries({ 'messaging.system': 'tylix', 'messaging.operation.name': 'process', 'messaging.destination.name': `${worker}Echo`, 'messaging.message.id': String(id), 'tylix.job.attempt': 1 }).sort(),
          'the job',
        )
        const insert = spans().find((s) => s.kind === 3 && s.parentSpanId === sent.spanId && s.name === 'INSERT')
        check(insert?.attributes['db.query.text'].includes('jobs') && !insert.attributes['db.query.text'].includes('traced'), `the statement, without its values: ${JSON.stringify(insert)}`)
        const system = { sqlite: 'sqlite', mysql: 'mysql', mariadb: 'mariadb', postgres: 'postgresql', cockroach: 'cockroachdb' }[ENV.DATABASE_DRIVER]
        eq(insert.attributes['db.system.name'], system, 'the database')
        check(spans().some((s) => s.kind === 3 && s.parentSpanId === job.spanId), 'the job has its statements')
        for (const s of spans()) check(BigInt(s.endTimeUnixNano) >= BigInt(s.startTimeUnixNano) && Math.abs(Number(BigInt(s.startTimeUnixNano) / 1000000n) - Date.now()) < 60000, `times: ${s.name}`)
      })
    }
    await step(`queue.trace-not-sampled-on-${a.label}`, async () => {
      const kept = await traced(a, 'Node', '00')
      await sleep(700)
      eq(kept.spans(), [], 'a caller that records nothing')
    })
  }
  await step('queue.traces-only-requests-and-jobs', () => {
    const roots = traces.spans.filter((s) => !s.parentSpanId).map((s) => s.name.split(' ')[0])
    eq([...new Set(roots)].filter((name) => !['POST', 'GET', 'job'].includes(name)), [], 'a worker looking for jobs is not a trace')
    check(!traces.spans.some((s) => s.name === 'GET /health' || s.attributes['url.path'] === '/health'), 'health checks are left out')
  })
  await step('queue.delayed', async () => {
    const { id } = (await dispatch(other, 'NodeEcho', { delayed: true }, 2)).json
    const row = await jobRow(id)
    check(row.status === 'pending' && row.available_at, `a delayed job waits: ${JSON.stringify(row)}`)
    eq((await finished(id)).status, 'done', 'then runs')
  })
  const reclaimed = {}
  for (const worker of workers) {
    const seed = seeds[worker]
    await step(`queue.reclaimed-no-tries-left-${worker.toLowerCase()}`, async () => {
      const row = await finished(seed.staleEcho)
      reclaimed[`${worker}Echo`] = row
      eq([row.status, row.attempts, row.error], ['failed', 1, RECLAIMED_ERROR], 'a lost run with 1 try: failed, not run again')
      eq((await results(`${worker}Echo`)).filter((r) => JSON.parse(r.payload).seed).length, 0, 'not run again')
    })
    await step(`queue.reclaimed-runs-again-${worker.toLowerCase()}`, async () => {
      const row = await finished(seed.staleFlaky)
      reclaimed[`${worker}Flaky`] = row
      eq([row.status, row.attempts, row.error], ['done', 2, null], 'the lost run counts as attempt 1')
      eq((await results(`${worker}Flaky`)).filter((r) => JSON.parse(r.payload).seed === 'stale').map((r) => r.attempt), [2], 'ran as attempt 2')
    })
    await step(`queue.live-job-left-alone-${worker.toLowerCase()}`, async () => {
      eq((await jobRow(seed.live)).status, 'processing', 'a job with a recent heartbeat stays with its worker')
    })
    await step(`queue.pruned-${worker.toLowerCase()}`, async () => {
      await waitFor('old done job pruned', async () => (await jobRow(seed.oldDone)) ? null : true)
      check(await jobRow(seed.recentDone), 'a recent done job is kept')
      eq((await jobRow(seed.oldFailed))?.status, 'failed', 'failed jobs are kept for queue:retry')
    })
  }
  await step('queue.reclaimed-rows-match', async () => {
    const strip = (row) => ({ ...row, job: row?.job?.replace(byWorker, '*'), available_at: row?.available_at ? '<time>' : null })
    eq(strip(reclaimed[`${P}Echo`]), strip(reclaimed.NodeEcho), 'reclaimed with no tries left')
    eq(strip(reclaimed[`${P}Flaky`]), strip(reclaimed.NodeFlaky), 'reclaimed and run again')
  })

  // mail.*
  const mailed = {}
  for (const target of [node, other]) {
    await step(`mail.smtp-${target.label}`, async () => {
      const before = smtp.messages.length
      const r = await post(target.base, '/api/mail', {
        to: 'Ada Lovelace <ada@example.com>',
        subject: 'Welcome to Café',
        view: 'welcome',
        data: { name: 'Ada & <Co>', plan: { name: 'Pro' }, items: ['one', 'two'], url: 'https://app.test/start?a=1&b=2', footer: '<em>bye</em>' },
      })
      eq(r.json, { status: 'sent', transport: 'smtp' }, `send (${r.text})`)
      const message = await waitFor('the SMTP message', () => smtp.messages[before])
      mailed[target.label] = message
      eq([message.from, message.to], ['app@conformance.test', ['ada@example.com']], 'envelope')
    })
  }
  await step('mail.messages-match', async () => {
    const [n, r] = [parseMime(mailed.node.raw), parseMime(mailed[other.label].raw)]
    eq(r.headers, n.headers, 'headers')
    eq(r.parts, n.parts, 'decoded parts')
    check(n.parts.some((p) => p.type === 'text/html' && p.text.includes('Ada &amp; &lt;Co&gt;') && p.text.includes('<em>bye</em>')), 'escaping in the view')
    check(n.parts.some((p) => p.type === 'text/plain' && p.text.startsWith('Welcome, Ada &amp; &lt;Co&gt;!')), 'the .txt view')
  })
  await step('mail.logs-match', async () => {
    const rows = await db.all("SELECT recipient, subject, body, driver, status, error FROM mail_logs WHERE subject = 'Welcome to Café' ORDER BY id")
    eq(rows.length, 2, 'one row per send')
    eq(rows[1], rows[0], 'the rows')
    check(rows[0].body.includes('href="https://app.test/start?a=1&b=2"'), '"&" kept plain in the log')
  })

  // channels.*
  const clients = [client(nodeChannels.port, 'chat'), client(otherChannels.port, 'chat')]
  await Promise.all(clients.map((c) => c.open))
  await sleep(600) // both servers subscribed to the store
  for (const target of [node, other]) {
    await step(`channels.broadcast-from-${target.label}`, async () => {
      const marks = clients.map((c) => c.received.length)
      await post(target.base, '/api/broadcast', { channel: 'chat', data: { from: target.label, text: 'hi' } })
      for (const [i, c] of clients.entries()) {
        await waitFor(`the ${['node', other.label][i]} channel server's client`, () => c.received.length > marks[i], 5000)
        eq(c.received.at(-1), { from: target.label, text: 'hi' }, 'message')
      }
    })
  }
  for (const [i, sender] of clients.entries()) {
    const via = ['node', other.label][i]
    await step(`channels.relay-via-${via}`, async () => {
      const marks = clients.map((c) => c.received.length)
      sender.ws.send(JSON.stringify({ via, n: i }))
      for (const [j, c] of clients.entries()) {
        await waitFor(`client ${j}`, () => c.received.length > marks[j], 5000)
        eq(c.received.at(-1), { via, n: i }, 'relayed message')
        await sleep(300)
        eq(c.received.length, marks[j] + 1, 'delivered once')
      }
    })
  }
  for (const [label, port] of [['node', nodeChannels.port], [other.label, otherChannels.port]]) {
    await step(`channels.unknown-channel-${label}`, async () => {
      const c = client(port, 'nope')
      eq(await c.closed, { code: 1008, reason: 'Unknown channel "nope"' }, 'close')
    })
  }
  for (const c of clients) c.ws.close()

  // ---- Seeders: the binary's db:seed (tylix db:seed runs it) -------------
  const seeded = async () => (await db.all('SELECT job FROM job_results WHERE worker = ? ORDER BY id', [`${other.label}-seeder`])).map((r) => r.job)
  await step('seeders.all-in-order', async () => {
    const out = seed([])
    check(out.includes('Seeding First...') && out.includes('✔ Database seeded'), `output: ${out}`)
    eq(await seeded(), ['First', 'Second'], 'seeded')
  })
  await step('seeders.one-by-class', async () => {
    seed(['--class', 'Second'])
    eq(await seeded(), ['First', 'Second', 'Second'], 'seeded')
  })
  await step('seeders.unknown-class-fails', async () => {
    let error = null
    try {
      seed(['--class', 'Nope'])
    } catch (err) {
      error = err
    }
    check(error && /No seeder named "Nope"\. Registered: First, Second\./.test(error.message), `error: ${error?.message}`)
    eq(await seeded(), ['First', 'Second', 'Second'], 'nothing more seeded')
  })

  return { passed, failed }
}

// ---- Databases -------------------------------------------------------------

const DATABASES = { sqlite: null, mysql: 'TYLIX_TEST_MYSQL', mariadb: 'TYLIX_TEST_MARIADB', postgres: 'TYLIX_TEST_POSTGRES' }
const SERVER_KEYS = ['DATABASE_HOST', 'DATABASE_PORT', 'DATABASE_USER', 'DATABASE_PASSWORD', 'DATABASE_NAME']

function connection(url) {
  const u = new URL(url)
  return { host: u.hostname, port: Number(u.port), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password) }
}

// A fresh database for one run (ENV points at it); returns a function that
// drops it.
async function freshDatabase(driver) {
  if (driver === 'sqlite') {
    Object.assign(ENV, { DATABASE_DRIVER: 'sqlite', DATABASE_FILENAME: 'storage/app.sqlite' })
    for (const key of SERVER_KEYS) delete ENV[key]
    return async () => {}
  }
  const url = process.env[DATABASES[driver]]
  if (!url) throw new Error(`--db ${driver} needs ${DATABASES[driver]} (a ${driver}:// URL with a user that can create databases).`)
  const conn = connection(url)
  const name = `tylix_subsystems_${process.pid}_${Date.now().toString(36)}`
  const admin = () => createAdapter({ driver, ...conn, database: driver === 'postgres' ? 'postgres' : 'mysql' })
  const a = admin()
  await a.connect()
  await a.run(`CREATE DATABASE ${name}`)
  await a.close()
  delete ENV.DATABASE_FILENAME
  Object.assign(ENV, { DATABASE_DRIVER: driver, DATABASE_HOST: conn.host, DATABASE_PORT: String(conn.port), DATABASE_USER: conn.user, DATABASE_PASSWORD: conn.password, DATABASE_NAME: name })
  return async () => {
    const again = admin()
    await again.connect()
    await again.run(driver === 'postgres' ? `DROP DATABASE IF EXISTS ${name} WITH (FORCE)` : `DROP DATABASE IF EXISTS ${name}`)
    await again.close()
  }
}

// The app's database, for checks: get/all with ? placeholders and times as
// ISO text, on every driver.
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

// Rows the workers find when they start: jobs whose worker stopped
// mid-run (no heartbeat for an hour), one still running, and finished
// jobs old enough to prune. Both workers look on their first poll.
const RECLAIMED_ERROR = 'The worker stopped while running this job (no heartbeat for 5 minutes).'
async function seedQueue(db, prefixes) {
  const ago = (ms) => new Date(Date.now() - ms).toISOString()
  const HOUR = 3_600_000
  const DAY = 24 * HOUR
  const insert = async (job, status, updatedAt, payload) => {
    const result = await db.run(
      'INSERT INTO jobs (job, payload, status, attempts, error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [job, JSON.stringify(payload), status, 0, null, updatedAt, updatedAt],
    )
    const id = result?.lastInsertRowid ?? result?.insertId
    if (id === undefined || id === null) throw new Error(`no id for the seeded ${job} job`)
    return Number(id)
  }
  const seeds = {}
  for (const worker of prefixes) {
    seeds[worker] = {
      staleEcho: await insert(`${worker}Echo`, 'processing', ago(HOUR), { seed: 'stale' }),
      staleFlaky: await insert(`${worker}Flaky`, 'processing', ago(HOUR), { seed: 'stale' }),
      live: await insert(`${worker}Echo`, 'processing', ago(0), { seed: 'live' }),
      oldDone: await insert(`${worker}Echo`, 'done', ago(30 * DAY), { seed: 'old-done' }),
      recentDone: await insert(`${worker}Echo`, 'done', ago(DAY), { seed: 'recent-done' }),
      oldFailed: await insert(`${worker}Echo`, 'failed', ago(30 * DAY), { seed: 'old-failed' }),
    }
  }
  return seeds
}

// ---- Main ------------------------------------------------------------------

async function runWith(driver, store, backend) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-subsystems-'))
  const procs = []
  let ok = true
  let db = null
  let drop = async () => {}
  const smtp = smtpServer()
  const traces = await collector()
  Object.assign(ENV, collectorEnv(traces.port))
  const label = `node + ${backend.name} on ${driver} + ${store} store`
  try {
    console.log(`Subsystems conformance (contract/subsystems): node + ${backend.name} on ${driver}, store ${store}, app in ${dir}`)
    drop = await freshDatabase(driver)
    if (store === 'redis') {
      ENV.STORE_DRIVER = 'redis'
      ENV.REDIS_URL = process.env.TYLIX_TEST_REDIS
      ENV.STORE_PREFIX = `conformance-${process.pid}-${Date.now().toString(36)}:`
    } else {
      ENV.STORE_DRIVER = 'database'
      delete ENV.REDIS_URL
      delete ENV.STORE_PREFIX
    }
    await new Promise((r) => smtp.server.listen(0, '127.0.0.1', r))
    ENV.MAIL_PORT = String(smtp.server.address().port)

    fs.cpSync(fixture, dir, { recursive: true })
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'dir')
    fs.mkdirSync(path.join(dir, 'storage'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.env'), Object.entries(ENV).map(([k, v]) => `${k}=${v}`).join('\n') + '\n')
    run(process.execPath, [cli, 'migrate'], { cwd: dir, env: { ...process.env, ...ENV, NODE_ENV: 'development' } })
    const bin = backend.fixture('subsystems')
    const name = backend.name

    db = await openDb(dir)
    const seeds = await seedQueue(db, ['Node', backend.label])

    const [nodePort, otherPort, nodeChannelsPort, otherChannelsPort] = [await freePort(), await freePort(), await freePort(), await freePort()]
    const node = { ...start('node', process.execPath, [cli, 'start'], { cwd: dir, env: { PORT: String(nodePort) } }), base: `http://127.0.0.1:${nodePort}` }
    const other = { ...start(name, bin, ['--app', dir], { cwd: dir, env: { PORT: String(otherPort) } }), base: `http://127.0.0.1:${otherPort}`, jobPrefix: backend.label }
    const nodeWorker = start('node-worker', process.execPath, [cli, 'queue:work', '--only', 'NodeEcho,NodeFlaky,NodeFails', '--poll', '200', '--concurrency', '3'], { cwd: dir })
    const otherWorker = start(`${name}-worker`, bin, ['queue:work', '--app', dir, '--poll', '200', '--concurrency', '3'], { cwd: dir })
    const nodeChannels = { ...start('node-channels', process.execPath, [cli, 'channels:work'], { cwd: dir, env: { CHANNELS_PORT: String(nodeChannelsPort) } }), port: nodeChannelsPort }
    const otherChannels = { ...start(`${name}-channels`, bin, ['channels:work', '--app', dir], { cwd: dir, env: { CHANNELS_PORT: String(otherChannelsPort) } }), port: otherChannelsPort }
    procs.push(node, other, nodeWorker, otherWorker, nodeChannels, otherChannels)
    await waitUntilUp(node)
    await waitUntilUp(other)
    await waitForPort(nodeChannels, nodeChannelsPort)
    await waitForPort(otherChannels, otherChannelsPort)

    const seed = (args) => run(bin, ['db:seed', '--app', dir, ...args], { cwd: dir, env: { ...process.env, ...ENV, NODE_ENV: 'production' } })
    const result = await modules({ node, other, nodeChannels, otherChannels, smtp, traces, db, store, seeds, seed })
    console.log(`${result.failed === 0 ? '✔' : '✘'} ${label}: ${result.passed}/${result.passed + result.failed} cache + queue + mail + channels + seeders steps`)
    if (result.failed > 0) ok = false
  } catch (err) {
    console.error(err)
    ok = false
  } finally {
    await db?.close().catch(() => {})
    for (const p of procs) p.child.kill('SIGTERM')
    await sleep(300)
    smtp.server.close()
    traces.close()
    await drop().catch((err) => console.error(`Could not drop the ${driver} database: ${err.message}`))
    if (!ok) for (const p of procs) if (p.child.output.trim()) console.log(`--- ${p.label} output ---\n${p.child.output.slice(-2500)}`)
    if (flag('--keep')) console.log(`Kept ${dir}`)
    else fs.rmSync(dir, { recursive: true, force: true })
  }
  return ok
}

const wantedStores = option('--store') ?? 'database'
const stores = wantedStores === 'all' ? ['database', ...(process.env.TYLIX_TEST_REDIS ? ['redis'] : [])] : wantedStores.split(',')
const wantedDbs = option('--db') ?? 'sqlite'
const drivers = wantedDbs === 'all' ? Object.keys(DATABASES).filter((d) => !DATABASES[d] || process.env[DATABASES[d]]) : wantedDbs.split(',')
for (const store of stores) {
  if (store === 'redis' && !process.env.TYLIX_TEST_REDIS) {
    console.error('--store redis needs TYLIX_TEST_REDIS (redis://host:port).')
    process.exit(2)
  }
  if (!['database', 'redis'].includes(store)) {
    console.error(`Unknown --store ${store}: use database, redis or all.`)
    process.exit(2)
  }
}
for (const driver of drivers) {
  if (!(driver in DATABASES)) {
    console.error(`Unknown --db ${driver}: use ${Object.keys(DATABASES).join(', ')} or all.`)
    process.exit(2)
  }
}
const backends = selectBackends(option('--only'), { module: 'subsystems' })
let exitCode = 0
for (const backend of backends) {
  for (const driver of drivers) {
    for (const store of stores) {
      if (!(await runWith(driver, store, backend))) exitCode = 1
    }
  }
}
process.exit(exitCode)
