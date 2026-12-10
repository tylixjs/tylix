import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkCompiledSsr } from './doctor.js'
import { serverBuildHash } from '../frontend/serverRender.js'

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'frontend', 'renderWorker.js')
const ENTRY = 'export async function render() { return { html: "<p>hi</p>", data: {} } }\n'

// An app with a server-rendered build and a "release binary" that prints
// the description with `serverBuild` (null: none).
async function withApp(fn, { entry = ENTRY, binaryBuild } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-doctor-ssr-'))
  try {
    const serverDir = path.join(dir, 'dist', 'server')
    await fs.mkdir(serverDir, { recursive: true })
    await fs.writeFile(path.join(serverDir, 'entry-server.js'), entry)
    const build = serverBuildHash(serverDir)
    await fs.mkdir(path.join(dir, '.tylix', 'frontend'), { recursive: true })
    await fs.writeFile(path.join(dir, '.tylix', 'frontend', 'index.html'), '<html><head></head><body><div id="root"><!--ssr-outlet--></div></body></html>')
    await fs.writeFile(path.join(dir, '.tylix', 'frontend', 'manifest.json'), JSON.stringify({ version: 1, shell: 'index.html', ssr: true, serverBuild: build }))
    const description = { version: 1, backend: 'go', routes: [], definitions: [], jobs: [], channels: [], seeders: [], schedule: [] }
    const pinned = binaryBuild === undefined ? build : binaryBuild
    if (pinned) description.serverBuild = pinned
    const bin = path.join(dir, 'bin', 'app')
    await fs.mkdir(path.dirname(bin), { recursive: true })
    await fs.writeFile(bin, `#!/bin/sh\necho '${JSON.stringify(description)}'\n`, { mode: 0o755 })
    const compiled = { label: 'Go', binary: async () => bin }
    const results = {}
    const check = async (label, run) => {
      try {
        const out = await run()
        results[label] = out?.constructor?.name === 'Warning' ? { warn: out.message } : { ok: out }
        return out
      } catch (err) {
        results[label] = { fail: err.message }
        return null
      }
    }
    await fn({ dir, serverDir, run: () => checkCompiledSsr({ check, baseDir: dir, compiled, production: true }), results })
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

function withEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]))
  Object.assign(process.env, vars)
  return fn().finally(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })
}

const posix = process.platform !== 'win32'

test('doctor passes a server-rendered build whose worker and binary match', { skip: !posix }, () =>
  withEnv({ TYLIX_SSR_WORKER: WORKER, TYLIX_NODE: process.execPath }, () =>
    withApp(async ({ run, results }) => {
      await run()
      assert.ok(results['SSR Node'].ok, JSON.stringify(results))
      assert.match(results['SSR manifest'].ok, /matches dist\/server/)
      assert.match(results['render worker'].ok, /starts and loads dist\/server/)
      assert.match(results['binary SSR build'].ok, /pinned/)
    }),
  ),
)

test('doctor finds a stale manifest, a worker that can\'t load, and a binary from another build', { skip: !posix }, () =>
  withEnv({ TYLIX_SSR_WORKER: WORKER, TYLIX_NODE: process.execPath }, async () => {
    await withApp(async ({ serverDir, run, results }) => {
      await fs.writeFile(path.join(serverDir, 'chunk.js'), 'export const x = 1\n')
      await run()
      assert.match(results['SSR manifest'].fail, /dist\/server changed/)
      assert.equal(results['binary SSR build'], undefined, 'skipped after a stale manifest')
    })
    await withApp(
      async ({ run, results }) => {
        await run()
        assert.match(results['render worker'].fail, /can't load dist\/server\/entry-server\.js: Error: broken/)
      },
      { entry: 'throw new Error("broken")\n' },
    )
    await withApp(
      async ({ run, results }) => {
        await run()
        assert.match(results['binary SSR build'].fail, /built from another dist\/server/)
      },
      { binaryBuild: 'another' },
    )
    await withApp(
      async ({ run, results }) => {
        await run()
        assert.match(results['binary SSR build'].fail, /no server-rendered frontend/)
      },
      { binaryBuild: null },
    )
  }),
)

test('doctor says when Node for the render workers is missing', { skip: !posix }, () =>
  withEnv({ TYLIX_SSR_WORKER: WORKER, TYLIX_NODE: '/nonexistent/node' }, () =>
    withApp(async ({ run, results }) => {
      await run()
      assert.match(results['SSR Node'].fail, /can't be started.*client-rendered/)
      assert.match(results['render worker'].fail, /can't start \/nonexistent\/node/)
    }),
  ),
)
