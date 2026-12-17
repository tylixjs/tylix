import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, source, load } from './svelte.fixture.test.mjs'

// Server rendering runs here; the browser run needs Svelte's browser build,
// so it runs in its own process (svelte.browser.test.mjs, with
// --conditions=browser).
const here = path.dirname(fileURLToPath(import.meta.url))

const dirs = []
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true })
})

test('server render: layout, page, params, data and active links', async () => {
  const { dir, components: c } = await build('server')
  dirs.push(dir)
  const { render } = await import('svelte/server')
  const { createRouter, pages } = await import('./svelte.js')
  const router = createRouter({ pages: source(pages, c), url: '/posts/7', load })
  await router.ready()
  const { body } = await render(c.App, { props: { router } })
  assert.match(body, /data-path="\/posts\/7"/)
  assert.match(body, /Post 7: Title 7/)
  assert.match(body, /<a href="\/posts" class="on">Posts<\/a>/)
  assert.match(body, /<a id="to-5" href="\/posts\/5">/)
})

test('browser: mounts, then links and code navigate in place', () => {
  const run = spawnSync(process.execPath, ['--conditions=browser', path.join(here, 'svelte.browser.test.mjs')], { encoding: 'utf8', timeout: 60000 })
  assert.equal(run.status, 0, run.stdout + run.stderr)
})
