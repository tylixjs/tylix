// The backends a contract module runs against (rfcs/0002-go-and-java-
// backends.md, step B0).
//
// Node is the reference: it always runs, from the CLI (`tylix start`,
// `tylix queue:work`, ...). Every other backend brings one fixture server
// per module, a program that registers the same routes, jobs and channels
// as the module's Node fixture (contract/<module>/fixture) and takes the
// command line pinned in contract/describe/README.md:
//
//   <fixture> --app <dir> [--pack <file>]       serve (PORT from the env)
//   <fixture> queue:work --app <dir> [--poll N]  subsystems only
//   <fixture> channels:work --app <dir>          subsystems only
//
// A runner picks backends with `--only node,rust` (Node is always added):
//
//   const backends = selectBackends(option('--only'))
//   for (const b of backends) { const bin = b.fixture('auth'); ... }

import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

function run(cmd, args) {
  const result = spawnSync(cmd, args, { cwd: root, stdio: 'inherit' })
  if (result.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (${result.status ?? result.signal})`)
}

function cargo() {
  return spawnSync('cargo', ['--version']).status === 0 ? 'cargo' : path.join(os.homedir(), '.cargo', 'bin', 'cargo')
}

// crates/: one cargo example per module.
const RUST_FIXTURES = {
  http: { crate: 'tylix-http', example: 'conformance' },
  auth: { crate: 'tylix', example: 'auth_conformance' },
  subsystems: { crate: 'tylix', example: 'subsystems_conformance' },
}

const rustExample = (name) => path.join(root, 'crates', 'target', 'debug', 'examples', name)

export const BACKENDS = {
  rust: {
    name: 'rust',
    label: 'Rust',
    // Builds the module's fixture server and returns its path.
    fixture(module) {
      const spec = RUST_FIXTURES[module]
      if (!spec) throw new Error(`The Rust backend has no fixture for contract/${module}.`)
      run(cargo(), ['build', '-q', '--manifest-path', path.join(root, 'crates', 'Cargo.toml'), '-p', spec.crate, '--example', spec.example])
      return rustExample(spec.example)
    },
    // contract/http: packs the built fixture app's pages and public/ the way
    // a release build embeds them, so the fixture can serve from the pack.
    pack(appDir, out) {
      run(cargo(), ['build', '-q', '--manifest-path', path.join(root, 'crates', 'Cargo.toml'), '-p', 'tylix-pages', '--example', 'pack'])
      run(rustExample('pack'), [appDir, out, '3'])
    },
  },
}

// The backends named in `--only` (a comma list; "node" is implied and may be
// given), or every backend when `only` is empty. `variants` are extra names
// a module accepts for a backend, e.g. http's "rust-pack".
export function selectBackends(only, { variants = [] } = {}) {
  const names = only ? String(only).split(',').map((s) => s.trim()).filter(Boolean) : null
  const known = new Set(['node', ...Object.keys(BACKENDS), ...variants])
  for (const name of names ?? []) {
    if (!known.has(name)) {
      console.error(`Unknown backend "${name}" in --only: use ${[...known].join(', ')}.`)
      process.exit(2)
    }
  }
  return Object.values(BACKENDS).filter((b) => !names || names.some((n) => n === b.name || n.startsWith(`${b.name}-`)))
}

// Whether `--only` asks for a name (always true without --only).
export function wanted(only, name) {
  if (!only) return true
  return String(only).split(',').map((s) => s.trim()).includes(name)
}
