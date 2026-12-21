// The benchmark regression gate (CI): Tylix's server against plain
// node:http on the same machine, in the same run. Absolute req/s depend
// on the machine, so the gate checks the ratio tylix / node:http per
// scenario against baseline.json, and fails when one falls more than
// --tolerance below it.
//
//   node gate.mjs                       check against baseline.json
//   node gate.mjs --update              measure and write baseline.json
//   node gate.mjs [--rounds 3] [--duration 5] [--connections 50] [--tolerance 0.2]
//
// The two servers take turns, round after round, and each scenario's
// median round counts, so a noisy moment on a shared CI machine hits
// both.
import { fork } from 'node:child_process'
import fs from 'node:fs'
import autocannon from 'autocannon'

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i === -1 ? fallback : args[i + 1]
}
const rounds = Number(flag('rounds', 3))
const duration = Number(flag('duration', 5))
const connections = Number(flag('connections', 50))
const tolerance = Number(flag('tolerance', 0.2))
const update = args.includes('--update')
const baselineFile = new URL('./baseline.json', import.meta.url)

process.env.TYLIX_ACCESS_LOG = 'false'
const SERVERS = ['node', 'tylix']
const SCENARIOS = [
  { name: 'GET /hello (JSON)', path: '/hello' },
  { name: 'GET /users/:id (after 50 routes)', path: '/users/42' },
  { name: 'POST /echo (JSON body)', path: '/echo', method: 'POST', body: JSON.stringify({ name: 'Ada', tags: ['a', 'b'], n: 42 }), headers: { 'content-type': 'application/json' } },
]

const children = new Set()
process.on('exit', () => children.forEach((child) => child.kill()))

function start(name, port) {
  return new Promise((resolve, reject) => {
    const child = fork(new URL(`./servers/${name}.mjs`, import.meta.url), { env: { ...process.env, PORT: String(port) }, stdio: 'ignore' })
    children.add(child)
    child.once('message', () => resolve(child))
    child.once('exit', (code) => reject(new Error(`${name} exited with ${code}`)))
  })
}

const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]

// server -> scenario -> req/s of each round
const rps = Object.fromEntries(SERVERS.map((s) => [s, Object.fromEntries(SCENARIOS.map((c) => [c.name, []]))]))
let port = 4600 + Math.floor(Math.random() * 300)
for (let round = 1; round <= rounds; round++) {
  for (const server of SERVERS) {
    const child = await start(server, ++port)
    for (const scenario of SCENARIOS) {
      const options = { url: `http://127.0.0.1:${port}${scenario.path}`, connections, method: scenario.method ?? 'GET', ...(scenario.body ? { body: scenario.body, headers: scenario.headers } : {}) }
      await autocannon({ ...options, duration: 1 }) // warm up the JIT
      const r = await autocannon({ ...options, duration })
      if (r.errors + r.non2xx > 0) throw new Error(`${server} ${scenario.name}: ${r.errors} errors, ${r.non2xx} non-2xx answers`)
      rps[server][scenario.name].push(Math.round(r.requests.average))
    }
    child.kill()
    children.delete(child)
    process.stdout.write(`round ${round}: ${server} done\n`)
  }
}

const ratios = {}
for (const { name } of SCENARIOS) ratios[name] = median(rps.tylix[name]) / median(rps.node[name])

if (update) {
  const ratiosRounded = Object.fromEntries(Object.entries(ratios).map(([k, v]) => [k, Math.round(v * 1000) / 1000]))
  fs.writeFileSync(baselineFile, JSON.stringify({ note: 'tylix req/s / node:http req/s, median of rounds (bench/gate.mjs --update)', node: process.version, ratios: ratiosRounded }, null, 2) + '\n')
  console.log('baseline.json written:', ratiosRounded)
  process.exit(0)
}

const baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8')).ratios
let failed = false
console.log(`\n${'scenario'.padEnd(34)} node:http   tylix   ratio  baseline`)
for (const { name } of SCENARIOS) {
  const ratio = ratios[name]
  const floor = baseline[name] * (1 - tolerance)
  const bad = ratio < floor
  failed ||= bad
  console.log(
    `${name.padEnd(34)} ${String(median(rps.node[name])).padStart(9)} ${String(median(rps.tylix[name])).padStart(7)}   ${ratio.toFixed(3)}  ${baseline[name].toFixed(3)}${bad ? `  ✘ below ${floor.toFixed(3)}` : ''}`,
  )
}
if (failed) {
  console.error(`\nTylix's server got slower against node:http by more than ${Math.round(tolerance * 100)}% (bench/gate.mjs). If that is expected, run node bench/gate.mjs --update.`)
  process.exit(1)
}
console.log('\n✔ no regression against node:http')
