import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { errorText, trialFlags } from './renderPermissions.js'
import { probeRenderWorker } from './probeWorker.js'

test('errorText names the setting for what the sandbox refused, and leaves other errors alone', () => {
  const plain = new Error('boom')
  assert.equal(errorText(plain), plain.stack)
  assert.equal(errorText('text'), 'text')
  const read = Object.assign(new Error('Access to this API has been restricted'), { code: 'ERR_ACCESS_DENIED', permission: 'FileSystemRead', resource: '/app/.env' })
  assert.match(errorText(read).split('\n')[0], /doesn't allow reading \/app\/\.env: add the path to TYLIX_RENDER_ALLOW_READ/)
  const spawn = Object.assign(new Error('Access to this API has been restricted'), { code: 'ERR_ACCESS_DENIED', permission: 'ChildProcess' })
  assert.match(errorText(spawn).split('\n')[0], /TYLIX_RENDER_PERMISSIONS=off/)
  assert.match(errorText(new Error('Cannot load native addon because loading addons is disabled.')), /TYLIX_RENDER_PERMISSIONS=off/)
})

test('trialFlags follow the Node version and the setting', () => {
  assert.deepEqual(trialFlags('v22.12.0', {}), [])
  assert.deepEqual(trialFlags('22.13.0', {}), ['--permission', '--allow-fs-read=*'])
  assert.deepEqual(trialFlags('v25.1.0', {}), ['--permission', '--allow-fs-read=*', '--allow-net'])
  assert.deepEqual(trialFlags('v24.0.0', { TYLIX_RENDER_PERMISSIONS: 'off' }), [])
})

test('the doctor probe reports page code that starts a process when it loads', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-probe-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const entry = path.join(dir, 'entry-server.js')
  await fs.writeFile(path.join(dir, 'package.json'), '{"type":"module"}')
  await fs.writeFile(entry, "import { execSync } from 'node:child_process'\nexecSync('true')\nexport const render = () => ({ html: '' })\n")
  const script = fileURLToPath(new URL('./renderWorker.js', import.meta.url))
  const hello = await probeRenderWorker({ node: process.execPath, script, entry, cwd: dir })
  assert.equal(hello.ready, false)
  assert.match(hello.error.split('\n')[0], /TYLIX_RENDER_PERMISSIONS=off/)
})
