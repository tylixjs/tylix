import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildBackendDebugPayload } from './buildDebugPayload.js'
import { renderDebugPage } from './renderDebugPage.js'

test('a Rust or Go debug payload gets its code, short paths and the request', () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-backend-debug-'))
  fs.mkdirSync(path.join(baseDir, 'server', 'src'), { recursive: true })
  fs.writeFileSync(path.join(baseDir, 'server', 'src', 'posts.rs'), ['fn a() {}', 'fn show() {', '    let post = find(id)?;', '}'].join('\n'))
  const raw = {
    status: 500,
    name: 'sqlx::Error',
    message: 'no rows returned',
    runtime: 'Rust',
    frames: [
      { fn: 'app::posts::show', file: 'src/posts.rs', line: 3, column: 20, kind: 'app' },
      { fn: 'tokio::runtime::park', file: '/home/u/.cargo/registry/src/tokio/park.rs', line: 9, column: 1, kind: 'framework' },
      { fn: 'std::rt::lang_start', file: '/rustc/abc/library/std/src/rt.rs', line: 1, column: 1, kind: 'internal' },
    ],
  }
  const p = buildBackendDebugPayload(raw, { method: 'GET', url: '/api/posts/7', headers: { cookie: 'x', accept: 'application/json' } }, { baseDir })
  assert.equal(p.frames[0].file, path.join(baseDir, 'server', 'src', 'posts.rs'))
  assert.equal(p.frames[0].short, path.join('server', 'src', 'posts.rs'))
  assert.deepEqual(p.frames.map((f) => f.kind), ['app', 'vendor', 'internal'])
  assert.equal(p.source.line, 3)
  assert.ok(p.source.lines.includes('    let post = find(id)?;'))
  assert.equal(p.request.headers.cookie, '[redacted]')
  assert.equal(p.env.runtime, 'Rust')
  const html = renderDebugPage(p)
  assert.match(html, /Rust · /)
  assert.match(html, /no rows returned/)
  assert.match(html, /posts\.rs<\/b><span class="pos">:3:20/)
})
