// What a server-rendered page costs (ssr: true), on Node, Rust and Go:
//
//   rendered     /page?rendered=<n>  no rule: a render per request
//   kept         /kept               router.rules cache: { server: '1m' }
//   prerendered  /still              the same for everybody: by tylix build
//
//   node bench/pages.mjs [--duration 4] [--connections 50] [--only node,rust,go]
//
// The app is built in a temporary folder. The Rust and Go servers are the
// HTTP contract's fixtures, in release builds. Client and server share the
// machine, so compare the rows, not machines.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import autocannon from 'autocannon'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const option = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback)
const duration = Number(option('duration', 4))
const connections = Number(option('connections', 50))
const only = option('only', 'node,rust,go').split(',')

const cli = path.join(root, 'packages', 'cli', 'src', 'index.js')
const run = (cmd, cmdArgs, options) => {
  const result = spawnSync(cmd, cmdArgs, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', ...options })
  if (result.status !== 0) throw new Error(`${cmd} ${cmdArgs.join(' ')} failed:\n${result.stdout}${result.stderr}`)
}

// A list of 100 rows from the fixture's API, as a page with data has.
const list = (name) => `page ${name}

load
  big: "/api/conformance/big"

template
  <main><h1>${name}</h1><ul>{{#each item in big.data.items.slice(0, 100)}}<li><b>{{ item.i }}</b> {{ item.text }}</li>{{/each}}</ul></main>
`
const STILL = `page Still

state
  rows: [${Array.from({ length: 100 }, (_, i) => i)}]

template
  <main><h1>Still</h1><ul>{{#each i in rows}}<li><b>{{ i }}</b> conformance</li>{{/each}}</ul></main>
`

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-bench-pages-'))
const children = new Set()
process.on('exit', () => {
  for (const child of children) child.kill()
  fs.rmSync(dir, { recursive: true, force: true })
})

const ENV = {
  AUTH_SECRET: 'bench-secret-not-for-production-0123456789abcdef',
  DATABASE_DRIVER: 'sqlite',
  DATABASE_FILENAME: 'storage/bench.sqlite',
  STORE_DRIVER: 'memory',
  ACCESS_LOG: 'false',
  TYLIX_ACCESS_LOG: 'false',
}
fs.cpSync(path.join(root, 'contract', 'http', 'fixture'), dir, { recursive: true })
fs.rmSync(path.join(dir, 'app', 'pages'), { recursive: true, force: true })
fs.mkdirSync(path.join(dir, 'app', 'pages'), { recursive: true })
fs.mkdirSync(path.join(dir, 'storage'), { recursive: true })
fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'dir')
for (const [name, text] of [['Page', list('Page')], ['Kept', list('Kept')], ['Still', STILL]]) fs.writeFileSync(path.join(dir, 'app', 'pages', `${name}.tyx`), text)
fs.writeFileSync(path.join(dir, 'tylix.config.js'), "export default { ssr: true, router: { rules: [{ path: '/kept', cache: { server: '1m' } }] } }\n")
fs.writeFileSync(path.join(dir, '.env'), Object.entries(ENV).map(([k, v]) => `${k}=${v}`).join('\n') + '\n')
const env = { ...process.env, ...ENV, NODE_ENV: 'production' }
run(process.execPath, [cli, 'build'], { cwd: dir, env })
const { readUserConfig, writeBackendConfig } = await import(path.join(root, 'packages', 'cli', 'src', 'server', 'backendConfig.js'))
await writeBackendConfig(dir, await readUserConfig(dir))

const SERVERS = {
  node: () => [process.execPath, [cli, 'start']],
  rust: () => {
    run('cargo', ['build', '-q', '--release', '-p', 'tylix', '--example', 'http_conformance'], { cwd: path.join(root, 'crates') })
    return [path.join(root, 'crates', 'target', 'release', 'examples', 'http_conformance'), ['--app', dir]]
  },
  go: () => {
    const bin = path.join(dir, 'bench-go')
    run('go', ['build', '-o', bin, './internal/cmd/http-conformance'], { cwd: path.join(root, 'go') })
    return [bin, ['--app', dir]]
  },
}
const SCENARIOS = [
  ['rendered', '/page', undefined],
  ['kept', '/kept', 'Tylix; hit'],
  ['prerendered', '/still', undefined],
]

const freePort = () =>
  new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })

const get = (url) =>
  new Promise((resolve, reject) => {
    http
      .get(url, { headers: { accept: 'text/html' } }, async (res) => {
        const chunks = await res.toArray()
        resolve({ html: Buffer.concat(chunks).toString('utf8'), cache: res.headers['cache-status'] })
      })
      .on('error', reject)
  })

const headers = { accept: 'text/html', 'accept-encoding': 'gzip, br', 'sec-fetch-mode': 'navigate' }
for (const name of only) {
  const [cmd, cmdArgs] = SERVERS[name]()
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const child = spawn(cmd, cmdArgs, { cwd: dir, env: { ...env, PORT: String(port) }, stdio: 'ignore' })
  children.add(child)
  for (let i = 0; ; i++) {
    if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) break
    if (i > 100) throw new Error(`${name} did not start`)
    await new Promise((r) => setTimeout(r, 100))
  }
  await new Promise((r) => setTimeout(r, 1500)) // the render workers
  for (const [scenario, url, cacheStatus] of SCENARIOS) {
    await autocannon({ url: base + url, headers, connections, duration: 1 })
    // The page is what the row says it is: rendered, with its list.
    // (Not with fetch(): its Sec-Fetch-Mode is a client navigation's.)
    const { html, cache } = await get(base + url)
    if (!html.includes('<b>99</b>') || !html.includes('id="tylix-ssr"')) throw new Error(`${name} ${url}: not a rendered page`)
    if (cache !== cacheStatus) throw new Error(`${name} ${url}: Cache-Status ${cache}`)
    const result = await autocannon({ url: base + url, headers, connections, duration })
    console.log(
      `${name.padEnd(5)} ${scenario.padEnd(12)} ${String(Math.round(result.requests.average)).padStart(7)} req/s   p50 ${result.latency.p50} ms   p99 ${result.latency.p99} ms${result.errors || result.non2xx ? `   ${result.errors} errors, ${result.non2xx} not 2xx` : ''}`,
    )
  }
  child.kill()
  children.delete(child)
}
process.exit(0)
