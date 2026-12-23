// The Rust driver (backend: 'rust' in tylix.config; rfcs/0001-rust-backend.md).
//
// Only what is Rust about the Rust backend: where the crate is, how cargo
// builds it, where the binary lands and how rustc reports errors. Running,
// proxying, describing and the delegated commands are the same for every
// compiled backend (compiled.js); see index.js for the interface.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

// The crate's folder. Apps made by create-tylix 2.2.0 have it in
// backend/; that still works when there is no server/Cargo.toml.
export const RUST_DIR = 'server'
const LEGACY_RUST_DIR = 'backend'

export function rustDir(baseDir) {
  if (existsSync(path.join(baseDir, RUST_DIR, 'Cargo.toml'))) return RUST_DIR
  if (existsSync(path.join(baseDir, LEGACY_RUST_DIR, 'Cargo.toml'))) return LEGACY_RUST_DIR
  return RUST_DIR
}

export function rustManifest(baseDir) {
  return path.join(baseDir, rustDir(baseDir), 'Cargo.toml')
}

// cargo from PATH, else rustup's default location.
export function cargoCommand() {
  const found = spawnSync('cargo', ['--version'], { stdio: 'ignore' })
  if (found.status === 0) return 'cargo'
  const home = path.join(os.homedir(), '.cargo', 'bin', process.platform === 'win32' ? 'cargo.exe' : 'cargo')
  if (existsSync(home)) return home
  throw new Error('backend: "rust" needs Rust and cargo. Install them from https://rustup.rs, then run this again.')
}

// The binary's name: the [package] name in server/Cargo.toml.
export async function crateName(baseDir) {
  const text = await fs.readFile(rustManifest(baseDir), 'utf8')
  const section = /^\[package\]([\s\S]*?)(^\[|(?![\s\S]))/m.exec(text)?.[1] ?? ''
  const name = /^\s*name\s*=\s*"([^"]+)"/m.exec(section)?.[1]
  if (!name) throw new Error(`${rustDir(baseDir)}/Cargo.toml has no [package] name.`)
  return name
}

// How far the tylix crates in server/Cargo.toml are from this CLI's version
// (they are released together): null when they match, or come from a path.
export async function rustVersionProblem(baseDir, version) {
  const file = `${rustDir(baseDir)}/Cargo.toml`
  const text = await fs.readFile(rustManifest(baseDir), 'utf8')
  const wanted = `tag = "v${version}"`
  for (const [, name, fields] of text.matchAll(/^\s*(tylix(?:-[a-z]+)?)\s*=\s*\{([^}]*)\}/gm)) {
    if (!/\bgit\s*=/.test(fields)) continue
    const tag = /\btag\s*=\s*"v?([^"]+)"/.exec(fields)?.[1]
    if (tag === version) continue
    const branch = /\bbranch\s*=\s*"([^"]+)"/.exec(fields)?.[1]
    const now = tag ? `is at ${tag}` : `follows ${branch ? `the branch ${branch}` : 'the repository'}, so cargo update can bring any change`
    return `${name} in ${file} ${now}; @tylix/cli is ${version}. Write ${wanted} for each tylix crate there`
  }
  return null
}

// One rustc message (cargo --message-format=json) as the dev error page's
// diagnostics: [{ file, source, line, column, endLine, endColumn, message,
// origin: 'rust', rendered }] for its primary span. Paths in the app's
// crate are relative to server/.
export async function rustDiagnostic(baseDir, message) {
  if (message?.level !== 'error' || !Array.isArray(message.spans)) return null
  const span = message.spans.find((s) => s.is_primary) ?? message.spans[0]
  const code = message.code?.code ? `[${message.code.code}] ` : ''
  const label = span?.label ? ` (${span.label})` : ''
  const diagnostic = { message: `${code}${message.message}${label}`, origin: 'rust', rendered: message.rendered ?? '' }
  if (!span) return diagnostic
  const file = path.isAbsolute(span.file_name) ? span.file_name : path.join(baseDir, rustDir(baseDir), span.file_name)
  return {
    ...diagnostic,
    file,
    source: await fs.readFile(file, 'utf8').catch(() => null),
    line: span.line_start,
    column: span.column_start,
    endLine: span.line_end,
    endColumn: span.column_end,
  }
}

// cargo's JSON lines: the rendered text of each message (what the terminal
// would have shown) and the errors as diagnostics.
export async function readCargoMessages(baseDir, stdout) {
  let text = ''
  const diagnostics = []
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) {
      if (line.trim()) text += `${line}\n`
      continue
    }
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (entry.reason !== 'compiler-message') continue
    if (entry.message?.rendered) text += entry.message.rendered
    const diagnostic = await rustDiagnostic(baseDir, entry.message)
    if (diagnostic) diagnostics.push(diagnostic)
  }
  return { text, diagnostics }
}

// Runs a cargo subcommand on the app's crate with JSON messages (on
// stdout), which give each error's file, line and span for the dev error
// page; their rendered text is what cargo would print. Resolves { ok,
// output, diagnostics }.
function runCargo(baseDir, [subcommand, ...rest], { onLine, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    let cargo
    try {
      cargo = cargoCommand()
    } catch (err) {
      return reject(err)
    }
    const args = [subcommand, '--manifest-path', rustManifest(baseDir), '--color', 'never', '--message-format=json', ...rest]
    const child = spawn(cargo, args, {
      cwd: baseDir,
      env: { ...process.env, TYLIX_APP_DIR: baseDir, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString()
      stderr += text
      if (onLine) for (const line of text.split('\n')) if (line.trim()) onLine(line)
    })
    child.on('error', reject)
    child.on('close', async (code) => {
      const { text, diagnostics } = await readCargoMessages(baseDir, stdout)
      resolve({ ok: code === 0, output: `${stderr}${text}`, diagnostics })
    })
  })
}

const rust = {
  name: 'rust',
  label: 'Rust',
  toolchainName: 'cargo',
  buildCommand: 'cargo build',
  releaseBuildCommand: 'cargo build --release',
  // What `tylix dev` says while the first build runs.
  firstBuildNote: 'cargo build; the first build takes a while',

  dir: rustDir,
  // Where builds go, in that folder: not watched by `tylix dev`.
  outputDir: 'target',
  // The file whose presence makes a folder a Rust backend.
  manifest: rustManifest,
  present(baseDir) {
    return existsSync(rustManifest(baseDir))
  },

  toolchain: cargoCommand,
  async toolchainVersion() {
    const result = spawnSync(cargoCommand(), ['--version'], { encoding: 'utf8' })
    if (result.status !== 0) throw new Error(result.stderr.trim() || 'cargo --version failed')
    return result.stdout.trim().replace(/^cargo /, '')
  },

  // Runs cargo build. Resolves { ok, output, diagnostics }: output is what
  // cargo printed, diagnostics its errors for the dev error page.
  build(baseDir, { release = false, onLine, env = {} } = {}) {
    return runCargo(baseDir, release ? ['build', '--release'] : ['build'], { onLine, env })
  },

  // `tylix check`: cargo check on the crate and its tests, examples and
  // benches. Resolves { ok, output, diagnostics }.
  lintCommand: 'cargo check',
  async lint(baseDir, { env = {} } = {}) {
    const result = await runCargo(baseDir, ['check', '--all-targets'], { env })
    // Errors with a place ("aborting due to ..." has none), once each: the
    // binary and its test build report the same error.
    const seen = new Set()
    const diagnostics = result.diagnostics.filter((d) => {
      const key = `${d.file}:${d.line}:${d.column}:${d.message}`
      if (!d.file || seen.has(key)) return false
      seen.add(key)
      return true
    })
    return { ...result, diagnostics }
  },

  // The compiler's errors, without the "Compiling ..." progress lines.
  compileErrors(output) {
    const lines = output.split('\n')
    const start = lines.findIndex((l) => /^error(\[E\d+\])?:/.test(l))
    return (start === -1 ? lines : lines.slice(start)).join('\n').trim()
  },

  // Where cargo puts the binary: server/target, or CARGO_TARGET_DIR
  // (relative to the app folder, where cargo runs).
  async binary(baseDir, { release = false } = {}) {
    const exe = process.platform === 'win32' ? '.exe' : ''
    const target = process.env.CARGO_TARGET_DIR ? path.resolve(baseDir, process.env.CARGO_TARGET_DIR) : path.join(baseDir, rustDir(baseDir), 'target')
    return path.join(target, release ? 'release' : 'debug', `${await crateName(baseDir)}${exe}`)
  },

  versionProblem: rustVersionProblem,

  // `tylix test`: the backend's own tests (extra arguments go to cargo).
  testCommand(baseDir, args = []) {
    return { cmd: cargoCommand(), args: ['test', '--manifest-path', rustManifest(baseDir), ...args] }
  },

  // Whether a change to this file (relative to the crate folder) needs a
  // rebuild in `tylix dev`.
  watches(rel) {
    if (rel.startsWith('target')) return false
    return rel.endsWith('.rs') || rel.endsWith('.toml')
  },

  // What a delegated command says when the app registers none in its code.
  hints: {
    jobs: 'register them with App::jobs() in server/src/main.rs (or add app/jobs)',
    schedule: 'register tasks with App::schedule() in server/src/main.rs (see server/src/schedule.rs)',
    seeders: 'register them with App::seeders() in server/src/main.rs (see server/src/seeders/mod.rs)',
  },
}

export default rust
