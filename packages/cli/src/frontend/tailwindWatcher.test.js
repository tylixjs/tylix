import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { startTailwindWatcher } from './tailwindWatcher.js'

// A stand-in for `tailwindcss --watch`: prints the same lines on stderr,
// and a change to app/page.tyx starts a 150 ms rebuild (like a save).
const FAKE_CLI = `#!/usr/bin/env node
const fs = require('node:fs')
const out = process.argv[process.argv.indexOf('-o') + 1]
const build = (ms) => { console.error('\\nRebuilding...'); setTimeout(() => { fs.writeFileSync(out, 'css ' + Date.now()); console.error('\\nDone in ' + ms + 'ms.') }, ms) }
build(50)
fs.watchFile(require('node:path').join(process.cwd(), 'app', 'page.tyx'), { interval: 10 }, () => build(150))
process.stdin.resume()
process.stdin.on('end', () => process.exit(0))
`

async function project() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-tw-'))
  await fs.mkdir(path.join(dir, 'node_modules', '.bin'), { recursive: true })
  await fs.mkdir(path.join(dir, 'app'))
  await fs.mkdir(path.join(dir, 'public'))
  await fs.writeFile(path.join(dir, 'app', 'tailwind-input.css'), '@tailwind base;')
  await fs.writeFile(path.join(dir, 'app', 'page.tyx'), '')
  const bin = path.join(dir, 'node_modules', '.bin', 'tailwindcss')
  await fs.writeFile(bin, FAKE_CLI, { mode: 0o755 })
  return dir
}

test('returns null for a project without Tailwind', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-tw-'))
  assert.equal(startTailwindWatcher(dir), null)
})

test('tracks builds and waits for the one a save started', async () => {
  const dir = await project()
  let built = 0
  const tw = startTailwindWatcher(dir, { onBuilt: () => built++ })
  try {
    await tw.ready(5000)
    assert.equal(built, 1)
    assert.equal(tw.hasOutput, true)

    // A save: settle() must wait for the rebuild it starts.
    const started = Date.now()
    await fs.writeFile(path.join(dir, 'app', 'page.tyx'), '<div class="p-1"></div>')
    await tw.settle({ graceMs: 80, maxMs: 2000 })
    assert.ok(Date.now() - started >= 150, 'waited for the rebuild')
    assert.equal(built, 2)
  } finally {
    tw.close()
  }
})
