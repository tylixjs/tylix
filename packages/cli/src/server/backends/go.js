// The Go driver (backend: 'go' in tylix.config; rfcs/0002-go-and-java-backends.md).
//
// Only what is Go about the Go backend: where the module is, how `go
// build` builds it, where the binary lands and how the compiler reports
// errors. Running, proxying, describing and the delegated commands are the
// same for every compiled backend (compiled.js); see index.js for the
// interface.
//
// The app's main package embeds server/tylix.pack (//go:embed): a release
// build packs the page bundle and public/ into it first (tylix-pack, from
// the app's own go.tylix.dev dependency); a development
// build writes an empty one when there is none (`tylix dev` serves the
// pages from Node).

import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const GO_DIR = 'server'
export const GO_MODULE = 'go.tylix.dev'
// Built here (ignored by git): bin/debug/<name>, bin/release/<name>, bin/tylix-pack.
export const GO_BIN_DIR = 'bin'
export const PACK_FILE = 'tylix.pack'

const exe = process.platform === 'win32' ? '.exe' : ''

// A pack with nothing in it (tylix-pack --empty), what a development build
// embeds: "TYLIXPK", format 1, the index's length (u64, little-endian),
// the index.
export function emptyPack() {
  const index = Buffer.from('{"version":1,"dictionary":null,"files":{},"mounts":[]}')
  const head = Buffer.alloc(16)
  head.write('TYLIXPK\x01', 0, 'latin1')
  head.writeBigUInt64LE(BigInt(index.length), 8)
  return Buffer.concat([head, index])
}

export function goManifest(baseDir) {
  return path.join(baseDir, GO_DIR, 'go.mod')
}

// go from PATH, else the usual install places.
export function goCommand() {
  if (spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0) return 'go'
  const candidates = [
    process.env.GOROOT && path.join(process.env.GOROOT, 'bin', `go${exe}`),
    process.platform === 'win32' ? 'C:\\Program Files\\Go\\bin\\go.exe' : '/usr/local/go/bin/go',
    path.join(os.homedir(), 'go', 'bin', `go${exe}`),
    path.join(os.homedir(), 'sdk', 'go', 'bin', `go${exe}`),
  ].filter(Boolean)
  for (const candidate of candidates) if (existsSync(candidate)) return candidate
  throw new Error('backend: "go" needs Go 1.26 or newer. Install it from https://go.dev/dl, then run this again.')
}

// The binary's name: the last element of the module path in server/go.mod.
export async function moduleName(baseDir) {
  const text = await fs.readFile(goManifest(baseDir), 'utf8')
  const module = /^module\s+("?)([^\s"]+)\1/m.exec(text)?.[2]
  if (!module) throw new Error(`${GO_DIR}/go.mod has no module line.`)
  const last = module.split('/').pop()
  // A major-version suffix (example.com/app/v2) isn't the name.
  return /^v\d+$/.test(last) && module.includes('/') ? module.split('/').slice(-2, -1)[0] : last
}

// One compiler line ("./routes/posts.go:12:3: undefined: x") as the dev
// error page's diagnostic; null for any other line. Paths are relative to
// server/.
const ERROR_LINE = /^(?:\.\/)?([^\s:][^:]*\.go):(\d+):(?:(\d+):)? (.+)$/

export async function goDiagnostic(baseDir, line) {
  const m = ERROR_LINE.exec(line.trim())
  if (!m) return null
  const file = path.isAbsolute(m[1]) ? m[1] : path.join(baseDir, GO_DIR, m[1])
  const column = m[3] ? Number(m[3]) : 1
  return {
    file,
    source: await fs.readFile(file, 'utf8').catch(() => null),
    line: Number(m[2]),
    column,
    endLine: Number(m[2]),
    endColumn: column,
    message: m[4],
    origin: 'go',
    rendered: line.trim(),
  }
}

// Runs a command in server/; resolves { code, output }.
function run(cmd, args, { cwd, env, onLine }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    const take = (chunk) => {
      const text = chunk.toString()
      output += text
      if (onLine) for (const line of text.split('\n')) if (line.trim()) onLine(line)
    }
    child.stdout.on('data', take)
    child.stderr.on('data', take)
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, output }))
  })
}

const go = {
  name: 'go',
  label: 'Go',
  toolchainName: 'go',
  buildCommand: 'go build',
  releaseBuildCommand: 'go build -trimpath, CGO_ENABLED=0',
  firstBuildNote: 'go build; the first build downloads the modules',

  dir: () => GO_DIR,
  // Where builds go, in that folder: not watched by `tylix dev`.
  outputDir: GO_BIN_DIR,
  manifest: goManifest,
  present(baseDir) {
    return existsSync(goManifest(baseDir))
  },

  toolchain: goCommand,
  async toolchainVersion() {
    const result = spawnSync(goCommand(), ['version'], { encoding: 'utf8' })
    if (result.status !== 0) throw new Error(result.stderr.trim() || 'go version failed')
    return result.stdout.trim().replace(/^go version /, '')
  },

  // Packs the pages (release) or makes sure there is a pack to embed
  // (development), then runs go build. Resolves { ok, output, diagnostics }.
  async build(baseDir, { release = false, onLine, env = {} } = {}) {
    const cmd = goCommand()
    const cwd = path.join(baseDir, GO_DIR)
    const childEnv = { ...process.env, TYLIX_APP_DIR: baseDir, ...(release ? { CGO_ENABLED: '0' } : {}), ...env }
    const pack = path.join(cwd, PACK_FILE)
    // A new project, or one whose modules were never fetched: go build
    // stops at a missing go.sum entry.
    if (!existsSync(path.join(cwd, 'go.sum'))) {
      const tidy = await run(cmd, ['mod', 'tidy'], { cwd, env: childEnv, onLine })
      if (tidy.code !== 0) return { ok: false, output: tidy.output, diagnostics: [] }
    }
    if (release) {
      const packer = path.join(cwd, GO_BIN_DIR, `tylix-pack${exe}`)
      const built = await run(cmd, ['build', '-o', packer, `${GO_MODULE}/cmd/tylix-pack`], { cwd, env: childEnv, onLine })
      if (built.code !== 0) return { ok: false, output: built.output, diagnostics: [] }
      const packed = await run(packer, [baseDir, pack], { cwd, env: childEnv, onLine })
      if (packed.code !== 0) return { ok: false, output: `${built.output}${packed.output}`, diagnostics: [] }
    } else if (!existsSync(pack)) {
      // A development build serves no pages (Node does).
      await fs.writeFile(pack, emptyPack())
    }
    const out = await this.binary(baseDir, { release })
    const args = ['build', ...(release ? ['-trimpath', '-ldflags=-s -w'] : []), '-o', out, '.']
    const { code, output } = await run(cmd, args, { cwd, env: childEnv, onLine })
    const diagnostics = []
    if (code !== 0) {
      for (const line of output.split('\n')) {
        const d = await goDiagnostic(baseDir, line)
        if (d) diagnostics.push(d)
      }
    }
    return { ok: code === 0, output, diagnostics }
  },

  // `tylix check`: go vet on every package (a pack to embed and go.sum
  // first, as build makes sure). Resolves { ok, output, diagnostics }.
  lintCommand: 'go vet',
  async lint(baseDir, { env = {} } = {}) {
    const cmd = goCommand()
    const cwd = path.join(baseDir, GO_DIR)
    const childEnv = { ...process.env, TYLIX_APP_DIR: baseDir, ...env }
    if (!existsSync(path.join(cwd, 'go.sum'))) {
      const tidy = await run(cmd, ['mod', 'tidy'], { cwd, env: childEnv })
      if (tidy.code !== 0) return { ok: false, output: tidy.output, diagnostics: [] }
    }
    if (!existsSync(path.join(cwd, PACK_FILE))) await fs.writeFile(path.join(cwd, PACK_FILE), emptyPack())
    const { code, output } = await run(cmd, ['vet', './...'], { cwd, env: childEnv })
    const diagnostics = []
    for (const line of output.split('\n')) {
      const d = await goDiagnostic(baseDir, line.replace(/^vet: /, ''))
      if (d) diagnostics.push(d)
    }
    return { ok: code === 0, output, diagnostics }
  },

  // The compiler's errors, without the "# package" headers.
  compileErrors(output) {
    const lines = output.split('\n').filter((l) => !/^#\s/.test(l))
    const start = lines.findIndex((l) => ERROR_LINE.test(l.trim()))
    return (start === -1 ? lines : lines.slice(start)).join('\n').trim()
  },

  async binary(baseDir, { release = false } = {}) {
    return path.join(baseDir, GO_DIR, GO_BIN_DIR, release ? 'release' : 'debug', `${await moduleName(baseDir)}${exe}`)
  },

  // `tylix test`: go test on every package of the module (extra arguments
  // go to go test).
  testCommand(baseDir, args = []) {
    return { cmd: goCommand(), args: ['-C', path.join(baseDir, GO_DIR), 'test', ...(args.length ? args : ['./...'])] }
  },

  // Whether a change to this file (relative to server/) needs a rebuild in
  // `tylix dev`.
  watches(rel) {
    if (rel === GO_BIN_DIR || rel.startsWith(`${GO_BIN_DIR}/`) || rel.startsWith(`${GO_BIN_DIR}${path.sep}`) || rel === PACK_FILE) return false
    return rel.endsWith('.go') || rel === 'go.mod' || rel === 'go.sum'
  },

  hints: {
    jobs: 'register them with App.Jobs() in server/main.go (see server/jobs/jobs.go)',
    schedule: 'register tasks with App.Schedule() in server/main.go (see server/schedule/schedule.go)',
    seeders: 'register them with App.Seeders() in server/main.go (see server/seeders/seeders.go)',
  },
}

export default go
