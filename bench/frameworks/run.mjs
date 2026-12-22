// Tylix (Node, Rust, Go) against Laravel (PHP, Go, Rust) and AdonisJS: static files from
// public/ and one small JSON route. Run setup.mjs first.
//
//   node bench/frameworks/run.mjs [--duration 10] [--connections 50] [--rounds 3]
//        [--only tylix-node,laravel-php] [--json results.json] [--md results.md]
//
// Each server runs pinned to CPU 0 (taskset), whatever its process model,
// so every framework gets one core, and CPU 0's hyperthread sibling is
// left idle. The load comes from bin/load (load/, built by setup.mjs) on
// the other cores: HTTP/1.1 keep-alive connections,
// one request at a time each, like a browser. It uses about a quarter of
// its cores at 36k req/s, so the server is always the limit. (ab speaks
// HTTP/1.0, on which Node closes the connection after every 304;
// autocannon parses bodies in JavaScript and tops out at about 125 MB/s.)
// Every server is in its production setup without an access log:
//
//   tylix-node   tylix start (NODE_ENV=production)
//   tylix-rust   the Rust server, release build (the HTTP contract fixture)
//   tylix-go     the Go server (the HTTP contract fixture)
//   adonis       AdonisJS 6 production build, @adonisjs/static
//   laravel-go   Laravel for Go (beta), `go build`, serving public/ itself
//   laravel-rust Laravel for Rust (beta), release build, serving public/ itself
//   laravel-php  Laravel 13, Apache httpd 2.4 (event MPM) serving public/
//                and passing PHP to PHP-FPM (OPcache on, 8 workers), the
//                way Laravel's deployment docs set it up, with mod_brotli
//                and mod_deflate on for text
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { TYLIX_ENV } from './setup.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..', '..')
const apps = path.join(here, 'apps')
// The servers get CPU 0; its hyperthread sibling stays idle (it shares the
// core), and the load generator gets the rest.
const siblingsOf = (cpu) => {
  try {
    return fs
      .readFileSync(`/sys/devices/system/cpu/cpu${cpu}/topology/thread_siblings_list`, 'utf8')
      .trim()
      .split(',')
      .flatMap((part) => {
        const [a, b = a] = part.split('-').map(Number)
        return Array.from({ length: b - a + 1 }, (_, i) => a + i)
      })
  } catch {
    return [cpu]
  }
}
const serverCore = siblingsOf(0)
const clientCpus = os.cpus().map((_, i) => i).filter((i) => !serverCore.includes(i))
if (clientCpus.length === 0) clientCpus.push(...os.cpus().map((_, i) => i).filter((i) => i !== 0))

const args = process.argv.slice(2)
const flag = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback)
const duration = Number(flag('duration', 10))
const connections = Number(flag('connections', 50))
const only = flag('only', '')?.split(',').filter(Boolean)
// Rounds go through every server in turn, and each number is the median:
// a laptop's clock drifts with its temperature, which would otherwise
// favour whichever server runs first.
const rounds = Number(flag('rounds', 3))

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

// ---- Servers ----------------------------------------------------------------

const runDir = path.join(apps, '.run')

function pinned(cmd, cmdArgs, options) {
  const child = spawn('taskset', ['-c', '0', cmd, ...cmdArgs], { ...options, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  child.output = ''
  child.stdout.on('data', (d) => (child.output += d))
  child.stderr.on('data', (d) => (child.output += d))
  return child
}

const tylixEnv = (port) => ({ ...process.env, ...TYLIX_ENV, PORT: String(port) })

// In production Laravel for Go and Rust answer only for APP_URL's host.
const laravelEnv = (port) => ({ ...process.env, APP_URL: `http://127.0.0.1:${port}`, SERVER_HOST: '127.0.0.1', SERVER_PORT: String(port) })
const goVersion = () => spawnSync('go', ['version']).stdout.toString().trim().split(' ')[2]

const SERVERS = {
  'tylix-node': {
    version: () => `Tylix ${JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version}, Node ${process.version}`,
    start: (port) => [pinned(process.execPath, [path.join(root, 'packages', 'cli', 'src', 'index.js'), 'start'], { cwd: path.join(apps, 'tylix'), env: tylixEnv(port) })],
  },
  'tylix-rust': {
    version: () => `Tylix ${JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version}, ${spawnSync('rustc', ['--version']).stdout.toString().trim()}`,
    start: (port) => [pinned(path.join(here, 'bin', 'tylix-rust'), ['--app', path.join(apps, 'tylix')], { cwd: path.join(apps, 'tylix'), env: tylixEnv(port) })],
  },
  'tylix-go': {
    version: () => `Tylix ${JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version}, ${goVersion()}`,
    start: (port) => [pinned(path.join(here, 'bin', 'tylix-go'), ['--app', path.join(apps, 'tylix')], { cwd: path.join(apps, 'tylix'), env: tylixEnv(port) })],
  },
  adonis: {
    version: () => {
      const pkg = (name) => JSON.parse(fs.readFileSync(path.join(apps, 'adonis', 'build', 'node_modules', ...name.split('/'), 'package.json'), 'utf8')).version
      return `@adonisjs/core ${pkg('@adonisjs/core')}, @adonisjs/static ${pkg('@adonisjs/static')}, Node ${process.version}`
    },
    start: (port) => {
      const key = /^APP_KEY=(.*)$/m.exec(fs.readFileSync(path.join(apps, 'adonis', '.env'), 'utf8'))[1]
      const env = { ...process.env, NODE_ENV: 'production', PORT: String(port), HOST: '127.0.0.1', APP_KEY: key, LOG_LEVEL: 'warn', TZ: 'UTC' }
      return [pinned(process.execPath, ['bin/server.js'], { cwd: path.join(apps, 'adonis', 'build'), env })]
    },
  },
  'laravel-go': {
    version: () => `Laravel for Go ${/go\.laravel\.com (v\S+)/.exec(fs.readFileSync(path.join(apps, 'laravel-go', 'go.mod'), 'utf8'))[1]} (beta), ${goVersion()}`,
    start: (port) => [pinned('./app', [], { cwd: path.join(apps, 'laravel-go'), env: laravelEnv(port) })],
  },
  'laravel-rust': {
    version: () => `Laravel for Rust ${/name = "laravel-rust"\nversion = "([^"]+)"/.exec(fs.readFileSync(path.join(apps, 'laravel-rust', 'Cargo.lock'), 'utf8'))[1]} (beta), ${spawnSync('rustc', ['--version']).stdout.toString().trim()}`,
    start: (port) => [pinned('target/release/laravel-rust-skeleton', [], { cwd: path.join(apps, 'laravel-rust'), env: laravelEnv(port) })],
  },
  'laravel-php': {
    version: () => {
      const laravel = spawnSync('php', ['artisan', '--version'], { cwd: path.join(apps, 'laravel-php') }).stdout.toString().trim()
      const php = spawnSync('php-fpm', ['-v']).stdout.toString().split('\n')[0].split(' (')[0]
      const httpd = spawnSync('httpd', ['-v']).stdout.toString().split('\n')[0].replace('Server version: ', '')
      return `${laravel}, ${php}-FPM, ${httpd}`
    },
    start: async (port) => {
      fs.mkdirSync(runDir, { recursive: true })
      const fpmPort = await freePort()
      const pub = path.join(apps, 'laravel-php', 'public')
      fs.writeFileSync(
        path.join(runDir, 'php-fpm.conf'),
        [
          '[global]',
          `pid = ${runDir}/php-fpm.pid`,
          `error_log = ${runDir}/php-fpm.log`,
          'daemonize = no',
          '[www]',
          `listen = 127.0.0.1:${fpmPort}`,
          'pm = static',
          'pm.max_children = 8',
          '',
        ].join('\n'),
      )
      const mods = '/usr/lib64/httpd/modules'
      const text = 'text/html text/plain text/css application/javascript application/json image/svg+xml'
      fs.writeFileSync(
        path.join(runDir, 'httpd.conf'),
        [
          `ServerRoot "${runDir}"`,
          `Listen 127.0.0.1:${port}`,
          ...['mpm_event', 'unixd', 'authz_core', 'mime', 'dir', 'rewrite', 'proxy', 'proxy_fcgi', 'filter', 'deflate', 'brotli'].map(
            (m) => `LoadModule ${m}_module ${mods}/mod_${m}.so`,
          ),
          `PidFile ${runDir}/httpd.pid`,
          `ErrorLog ${runDir}/httpd-error.log`,
          'LogLevel error',
          'ServerName 127.0.0.1',
          'TypesConfig /etc/mime.types',
          'KeepAlive On',
          'MaxKeepAliveRequests 0',
          'EnableSendfile On',
          `DocumentRoot "${pub}"`,
          `<Directory "${pub}">`,
          '  AllowOverride None',
          '  Require all granted',
          '  Options FollowSymLinks',
          '  DirectoryIndex index.php',
          // public/.htaccess, inline (AllowOverride None saves a lookup per request).
          '  RewriteEngine On',
          '  RewriteCond %{REQUEST_FILENAME} !-d',
          '  RewriteCond %{REQUEST_FILENAME} !-f',
          '  RewriteRule ^ index.php [L]',
          '</Directory>',
          '<FilesMatch "\\.php$">',
          `  SetHandler "proxy:fcgi://127.0.0.1:${fpmPort}"`,
          '</FilesMatch>',
          `AddOutputFilterByType BROTLI_COMPRESS ${text}`,
          `AddOutputFilterByType DEFLATE ${text}`,
          '',
        ].join('\n'),
      )
      const fpm = pinned('php-fpm', ['-F', '-y', path.join(runDir, 'php-fpm.conf'), '-d', 'opcache.enable=1', '-d', 'opcache.validate_timestamps=0', '-d', 'opcache.memory_consumption=128'], { cwd: path.join(apps, 'laravel-php') })
      const httpd = pinned('httpd', ['-f', path.join(runDir, 'httpd.conf'), '-DFOREGROUND'], { cwd: runDir })
      return [fpm, httpd]
    },
  },
}

function request(base, urlPath, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, base)
    const req = http.request({ host: url.hostname, port: url.port, path: url.pathname + url.search, method, headers, agent: false }, (res) => {
      let bytes = 0
      res.on('data', (c) => (bytes += c.length))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes }))
    })
    req.on('error', reject)
    req.end()
  })
}

async function waitUntilUp(base, children) {
  const started = Date.now()
  while (Date.now() - started < 30000) {
    for (const c of children) if (c.exitCode !== null) throw new Error(`a server exited (${c.exitCode}):\n${c.output}`)
    try {
      if ((await request(base, '/api/conformance/small')).status === 200) return
    } catch {}
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`not up after 30 s:\n${children.map((c) => c.output).join('\n')}`)
}

// Resident memory of the servers' processes, children included (Apache's
// and PHP-FPM's workers), in MB.
function memoryMb(children) {
  const table = spawnSync('ps', ['-eo', 'pid=,ppid=,rss=']).stdout.toString().trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number))
  const pids = new Set(children.map((c) => c.pid))
  for (let grew = true; grew; ) {
    grew = false
    for (const [pid, ppid] of table) if (pids.has(ppid) && !pids.has(pid)) (pids.add(pid), (grew = true))
  }
  return Math.round(table.filter(([pid]) => pids.has(pid)).reduce((sum, [, , rss]) => sum + rss, 0) / 1024)
}

function stop(children) {
  for (const c of children) {
    try {
      process.kill(-c.pid, 'SIGTERM')
    } catch {}
  }
}

// ---- What each server does with a file ----------------------------------------

// What a browser sends to ask whether its copy is still good: every
// validator the server gave it.
function validators(headers) {
  const out = {}
  if (headers.etag) out['if-none-match'] = headers.etag
  if (headers['last-modified']) out['if-modified-since'] = headers['last-modified']
  return Object.keys(out).length ? out : null
}

async function features(base) {
  const css = await request(base, '/app.css')
  const br = await request(base, '/app.css', { 'accept-encoding': 'gzip, deflate, br' })
  const etag = css.headers.etag
  const again = validators(css.headers)
  const brAgain = validators(br.headers)
  const revalidated = again && (await request(base, '/app.css', again))
  const brRevalidated = brAgain && (await request(base, '/app.css', { 'accept-encoding': 'gzip, deflate, br', ...brAgain }))
  const range = await request(base, '/video.mp4', { range: 'bytes=0-1048575' })
  return {
    etag: etag ?? null,
    lastModified: Boolean(css.headers['last-modified']),
    validators: again,
    notModified: revalidated?.status === 304,
    notModifiedCompressed: brRevalidated?.status === 304,
    range: range.status === 206,
    compression: br.headers['content-encoding'] ?? null,
    cssBytes: css.bytes,
    cssBytesCompressed: br.bytes,
    cacheControl: css.headers['cache-control'] ?? null,
  }
}

// ---- Load --------------------------------------------------------------------

function load(url, headers, seconds) {
  const args = ['-c', clientCpus.join(','), path.join(here, 'bin', 'load'), '-c', String(connections), '-d', String(seconds)]
  for (const [k, v] of Object.entries(headers)) args.push('-H', `${k}: ${v}`)
  args.push(url)
  const result = spawnSync('taskset', args, { encoding: 'utf8', env: { ...process.env, GOMAXPROCS: String(clientCpus.length) } })
  if (result.status !== 0) throw new Error(`load failed:\n${result.stdout}${result.stderr}`)
  return JSON.parse(result.stdout)
}

// ---- Scenarios ----------------------------------------------------------------

const SCENARIOS = [
  { id: 'json', name: 'GET /api/conformance/small (JSON route)', path: '/api/conformance/small', expect: 200 },
  { id: 'css', name: 'GET /app.css (32 KB, no Accept-Encoding)', path: '/app.css', expect: 200 },
  { id: 'css-br', name: 'GET /app.css (browser Accept-Encoding)', path: '/app.css', headers: { 'accept-encoding': 'gzip, deflate, br' }, expect: 200 },
  { id: 'css-304', name: 'GET /app.css revalidated (If-None-Match, If-Modified-Since)', path: '/app.css', conditional: true, expect: 304 },
  { id: 'photo', name: 'GET /photo.jpg (512 KB)', path: '/photo.jpg', expect: 200 },
  { id: 'range', name: 'GET /video.mp4, Range: 1 MB of 8 MB', path: '/video.mp4', headers: { range: 'bytes=0-1048575' }, expect: 206 },
]

const runs = [] // one per server, scenario and round
const info = {}
const names = Object.keys(SERVERS).filter((s) => !only?.length || only.includes(s))
for (let round = 1; round <= rounds; round++) {
  console.log(`round ${round} of ${rounds}`)
  // Each round starts further down the list, so no server always gets the
  // coolest CPU.
  const first = Math.floor(((round - 1) * names.length) / rounds)
  for (const name of [...names.slice(first), ...names.slice(0, first)]) {
    const server = SERVERS[name]
    const port = await freePort()
    const base = `http://127.0.0.1:${port}`
    const children = await server.start(port)
    try {
      await waitUntilUp(base, children)
      if (!info[name]) info[name] = { version: server.version(), ...(await features(base)) }
      console.log(`${name}: ${info[name].version}`)
      for (const s of SCENARIOS) {
        const headers = { ...(s.headers ?? {}) }
        if (s.conditional) {
          if (!info[name].validators) {
            runs.push({ server: name, scenario: s.id, skipped: 'no ETag or Last-Modified' })
            continue
          }
          Object.assign(headers, info[name].validators)
        }
        load(`${base}${s.path}`, headers, 2) // warm-up
        const r = load(`${base}${s.path}`, headers, duration)
        runs.push({
          server: name,
          scenario: s.id,
          round,
          rps: Math.round(r.rps),
          p50: r.p50,
          p99: r.p99,
          bytesPerResponse: r.requests ? Math.round(r.bytes / r.requests) : 0,
          statuses: r.statuses,
          errors: r.errors,
          unexpected: r.requests - (r.statuses[s.expect] ?? 0),
        })
        process.stdout.write(`  ${s.id.padEnd(8)} ${String(Math.round(r.rps)).padStart(7)} req/s  p99 ${r.p99} ms\n`)
      }
      info[name].memoryMb = Math.max(info[name].memoryMb ?? 0, memoryMb(children))
    } finally {
      stop(children)
      await new Promise((r) => setTimeout(r, 1000))
    }
  }
}

// The median round of each server and scenario (by req/s), with every
// round's req/s alongside.
const results = []
for (const name of names) {
  for (const s of SCENARIOS) {
    const mine = runs.filter((r) => r.server === name && r.scenario === s.id)
    if (mine.length === 0) continue
    if (mine[0].skipped) {
      results.push(mine[0])
      continue
    }
    const sorted = [...mine].sort((a, b) => a.rps - b.rps)
    results.push({ ...sorted[Math.floor((sorted.length - 1) / 2)], rounds: mine.map((r) => r.rps) })
  }
}

// ---- Report ----------------------------------------------------------------

const servers = names.filter((n) => info[n])
const lines = [
  `Machine: ${os.cpus()[0].model}, ${os.cpus().length} CPUs. Each server pinned to CPU 0 (CPU ${serverCore.filter((c) => c !== 0).join(', ') || '–'} left idle), the load generator on CPU ${clientCpus.join(', ')}. ${duration} s per scenario after a 2 s warm-up, ${connections} keep-alive connections, the median of ${rounds} round${rounds === 1 ? '' : 's'}.`,
  '',
]
for (const s of SCENARIOS) {
  lines.push(`### ${s.name}`, '', '| Server | req/s | p50 ms | p99 ms | bytes/response | every round, req/s | notes |', '|---|---:|---:|---:|---:|---|---|')
  const rows = results.filter((r) => r.scenario === s.id).sort((a, b) => (b.rps ?? -1) - (a.rps ?? -1))
  for (const r of rows) {
    if (r.skipped) {
      lines.push(`| ${r.server} | – | – | – | – | – | ${r.skipped} |`)
      continue
    }
    const note = [
      r.unexpected ? `${r.unexpected.toLocaleString('en-US')} responses not ${s.expect}: ${JSON.stringify(r.statuses)}` : '',
      r.errors ? `${r.errors} connection errors` : '',
    ].filter(Boolean).join('; ')
    const n = (v) => v.toLocaleString('en-US')
    lines.push(`| ${r.server} | ${n(r.rps)} | ${r.p50.toFixed(1)} | ${r.p99.toFixed(1)} | ${n(r.bytesPerResponse)} | ${r.rounds.map(n).join(' · ')} | ${note} |`)
  }
  lines.push('')
}
lines.push('### What each server does with a static file', '', '| | ETag | 304 | 304 when compressed | Range | compressed | app.css on the wire (br) | Cache-Control | memory after load |', '|---|---|---|---|---|---|---:|---|---:|')
const yes = (v) => (v ? 'yes' : 'no')
for (const name of servers) {
  const f = info[name]
  lines.push(`| ${name} | ${f.etag ? `\`${f.etag}\`` : f.lastModified ? 'no (Last-Modified)' : 'no'} | ${yes(f.notModified)} | ${yes(f.notModifiedCompressed)} | ${yes(f.range)} | ${f.compression ?? 'no'} | ${f.cssBytesCompressed.toLocaleString('en-US')} B | ${f.cacheControl ?? 'none'} | ${f.memoryMb} MB |`)
}
lines.push('', 'Versions:', '', ...servers.map((n) => `- ${n}: ${info[n].version}`))
const report = lines.join('\n')
console.log(`\n${report}`)
if (flag('json', null)) fs.writeFileSync(flag('json'), JSON.stringify({ date: new Date().toISOString(), duration, connections, rounds, info, results, runs }, null, 2))
if (flag('md', null)) fs.writeFileSync(flag('md'), report + '\n')
