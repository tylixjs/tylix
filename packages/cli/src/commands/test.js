import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { detectLanguage, loadConfig } from '@tylix/shared'

// tylix test [args]: the app's tests with its backend's own runner
// (rfcs/0002 B0). A compiled backend's tests run first (Rust: cargo test,
// extra arguments go to it), then the Node tests in tests/ if there are
// any (black-box API tests with @tylix/cli/testing work on every backend).
// A Node app runs tests/ with node --test (through tsx for TypeScript), and
// the extra arguments go to node.

// The command for the Node tests in tests/, or null when there are none.
export async function nodeTestCommand(baseDir, language, args = []) {
  const ext = language === 'typescript' ? 'ts' : 'js'
  const found = await hasTests(path.join(baseDir, 'tests'), ext)
  if (!found) return null
  const loader = ext === 'ts' ? ['--import', 'tsx'] : []
  return { cmd: process.execPath, args: [...loader, '--test', ...args, `tests/**/*.test.${ext}`] }
}

async function hasTests(dir, ext) {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (entry.isDirectory() && (await hasTests(path.join(dir, entry.name), ext))) return true
    if (entry.isFile() && entry.name.endsWith(`.test.${ext}`)) return true
  }
  return false
}

function run(baseDir, { cmd, args }) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: baseDir, stdio: 'inherit', env: process.env })
    child.on('error', (err) => {
      console.error(`✘ ${err.message}`)
      resolve(1)
    })
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)))
  })
}

export async function test(args = []) {
  const baseDir = process.cwd()
  const language = await detectLanguage(baseDir)
  const config = await loadConfig(baseDir, language)
  const { appBackend } = await import('../server/backends/compiled.js')
  const driver = await appBackend(baseDir, config)

  const runs = []
  if (driver) runs.push({ label: `${driver.label} (${driver.dir(baseDir)}/)`, command: driver.testCommand(baseDir, args) })
  const node = await nodeTestCommand(baseDir, language, driver ? [] : args)
  if (node) runs.push({ label: 'Node (tests/)', command: node })
  if (runs.length === 0) {
    console.log(`No tests: add tests/*.test.${language === 'typescript' ? 'ts' : 'js'} (see @tylix/cli/testing).`)
    return
  }

  let failed = false
  for (const { label, command } of runs) {
    if (runs.length > 1) console.log(`\n▸ ${label}`)
    if ((await run(baseDir, command)) !== 0) failed = true
  }
  if (failed) process.exitCode = 1
}
