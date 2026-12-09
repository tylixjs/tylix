// The describe contract (contract/describe/README.md; rfcs/0002 step B0):
// what every backend binary prints with TYLIX_DESCRIBE=1, and its command
// line.
//
//   describe.schema         each fixture's description fits schema.json and
//                           is one line on stdout, exit 0
//   describe.golden         the subsystems fixture's description equals
//                           golden/subsystems.json (job names as <Label>Echo,
//                           ...), and the auth fixture's golden/auth.json, so
//                           the typed client is the same on every backend
//   describe.unknown-command
//                           an unknown command exits 2 and says so
//
//   node contract/describe/run.mjs               every backend
//   node contract/describe/run.mjs --only rust   the backends named
//   node contract/describe/run.mjs --update      rewrite the golden files from Rust
//
// A backend is checked on the fixtures it has (contract/lib/backends.mjs:
// Go has no subsystems fixture before step G5).

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BACKENDS, selectBackends } from '../lib/backends.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..', '..')
const schema = JSON.parse(fs.readFileSync(path.join(here, 'schema.json'), 'utf8'))
const GOLDEN_MODULES = ['subsystems', 'auth']
const goldenFile = (module) => path.join(here, 'golden', `${module}.json`)
const args = process.argv.slice(2)
const option = (name) => {
  const i = args.indexOf(name)
  return i === -1 ? null : args[i + 1]
}

// The JSON Schema keywords schema.json uses: type, const, enum, required,
// properties, additionalProperties: false, items, pattern.
export function validate(value, s, at = '$') {
  const errors = []
  const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v)
  if (s.const !== undefined && value !== s.const) errors.push(`${at}: must be ${JSON.stringify(s.const)}`)
  if (s.type) {
    const types = [].concat(s.type)
    const t = typeOf(value)
    if (!types.includes(t) && !(t === 'integer' && types.includes('number'))) {
      errors.push(`${at}: must be ${types.join(' or ')}, got ${t}`)
      return errors
    }
  }
  if (s.enum && !s.enum.includes(value)) errors.push(`${at}: must be one of ${s.enum.join(', ')}, got ${JSON.stringify(value)}`)
  if (s.pattern && typeof value === 'string' && !new RegExp(s.pattern).test(value)) errors.push(`${at}: must match ${s.pattern}`)
  if (typeOf(value) === 'object') {
    for (const key of s.required ?? []) if (!(key in value)) errors.push(`${at}: missing "${key}"`)
    for (const [key, v] of Object.entries(value)) {
      if (s.properties?.[key]) errors.push(...validate(v, s.properties[key], `${at}.${key}`))
      else if (s.additionalProperties === false) errors.push(`${at}: unexpected "${key}"`)
    }
  }
  if (Array.isArray(value) && s.items) value.forEach((v, i) => errors.push(...validate(v, s.items, `${at}[${i}]`)))
  return errors
}

// The golden form: no backend name, the backend's job prefix as <Label>.
function normalize(description, backend) {
  const { backend: _, ...rest } = description
  return { ...rest, jobs: rest.jobs.map((j) => j.replace(new RegExp(`^${backend.label}`), '<Label>')) }
}

function describe(bin, module) {
  const result = spawnSync(bin, ['--app', path.join(root, 'contract', module, 'fixture')], {
    env: { ...process.env, TYLIX_DESCRIBE: '1' },
    encoding: 'utf8',
    timeout: 30000,
  })
  return result
}

let failed = 0
let passed = 0
function step(id, fn) {
  try {
    fn()
    passed++
  } catch (err) {
    failed++
    console.log(`  ✘ ${id}: ${err.message}`)
  }
}
const check = (ok, message) => {
  if (!ok) throw new Error(message)
}

if (args.includes('--update')) {
  for (const module of GOLDEN_MODULES) {
    const bin = BACKENDS.rust.fixture(module)
    const result = describe(bin, module)
    if (result.status !== 0) throw new Error(result.stderr)
    fs.writeFileSync(goldenFile(module), `${JSON.stringify(normalize(JSON.parse(result.stdout), BACKENDS.rust), null, 2)}\n`)
    console.log(`Wrote ${path.relative(root, goldenFile(module))}`)
  }
  process.exit(0)
}

const golden = Object.fromEntries(GOLDEN_MODULES.map((m) => [m, JSON.parse(fs.readFileSync(goldenFile(m), 'utf8'))]))
for (const backend of selectBackends(option('--only'), { module: 'describe' })) {
  console.log(`Describe contract (contract/describe) on ${backend.name}`)
  const before = { passed, failed }
  for (const module of GOLDEN_MODULES.filter((m) => backend.modules.includes(m))) {
    const bin = backend.fixture(module)
    let description = null
    step(`describe.schema.${module}`, () => {
      const result = describe(bin, module)
      check(result.status === 0, `exit ${result.status}: ${result.stderr}`)
      const lines = result.stdout.trim().split('\n')
      check(lines.length === 1, `${lines.length} lines on stdout, expected one`)
      description = JSON.parse(lines[0])
      const errors = validate(description, schema)
      check(errors.length === 0, errors.join('\n      '))
      check(description.backend === backend.name, `backend is ${JSON.stringify(description.backend)}, expected "${backend.name}"`)
    })
    if (description) {
      step(`describe.golden.${module}`, () => {
        const got = JSON.stringify(normalize(description, backend), null, 2)
        const want = JSON.stringify(golden[module], null, 2)
        if (got === want) return
        const a = got.split('\n')
        const b = want.split('\n')
        const line = a.findIndex((l, i) => l !== b[i])
        throw new Error(`differs from golden/${module}.json at line ${line + 1}:\n      got  ${a[line]}\n      want ${b[line]}`)
      })
    }
    step(`describe.unknown-command.${module}`, () => {
      const result = spawnSync(bin, ['no-such:command', '--app', path.join(root, 'contract', module, 'fixture')], { encoding: 'utf8', timeout: 30000 })
      check(result.status === 2, `exit ${result.status}, expected 2`)
      check(result.stderr.trim().length > 0, 'nothing on stderr')
    })
  }
  const ok = failed === before.failed
  console.log(`${ok ? '✔' : '✘'} ${backend.name}: ${passed - before.passed}/${passed - before.passed + failed - before.failed} steps`)
}
process.exit(failed === 0 ? 0 : 1)
