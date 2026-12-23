// The bundled server as it is installed: on its own, with no node_modules
// above it. (Next to this repository's it finds TypeScript by luck, which
// is how 2.6.0 shipped without it.) Needs `npm run build`.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const DIST = fileURLToPath(new URL('../dist', import.meta.url))

test('the bundled server passes the language server’s tests outside the repository', { skip: !fs.existsSync(DIST) && 'not built' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-bundle-'))
  try {
    fs.cpSync(DIST, path.join(dir, 'dist'), { recursive: true })
    const file = path.join(dir, 'server.test.mjs')
    fs.copyFileSync(path.join(ROOT, 'packages', 'language-server', 'src', 'server.test.js'), file)
    const env = { ...process.env, TYLIX_LS_BIN: path.join(dir, 'dist', 'server.cjs') }
    delete env.NODE_PATH
    delete env.NODE_TEST_CONTEXT
    const child = spawn(process.execPath, ['--test', file], { cwd: dir, env })
    let output = ''
    child.stdout.on('data', (d) => (output += d))
    child.stderr.on('data', (d) => (output += d))
    const code = await new Promise((resolve) => child.on('close', resolve))
    assert.equal(code, 0, output)
    assert.match(output, /pass [1-9]/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
