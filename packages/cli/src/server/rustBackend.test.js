import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { readCargoMessages } from './rustBackend.js'
import { renderErrorPage } from '../utils/error-page.js'

// What `cargo build --message-format=json` prints for a type error.
const message = {
  reason: 'compiler-message',
  message: {
    level: 'error',
    message: 'mismatched types',
    code: { code: 'E0308' },
    spans: [
      { file_name: 'src/routes/posts.rs', line_start: 2, column_start: 18, line_end: 2, column_end: 24, is_primary: true, label: 'expected `i64`, found `&str`' },
    ],
    rendered: 'error[E0308]: mismatched types\n --> src/routes/posts.rs:2:18\n',
  },
}

test('cargo errors become dev error page diagnostics with the Rust file and line', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-cargo-'))
  await fs.mkdir(path.join(dir, 'backend', 'src', 'routes'), { recursive: true })
  await fs.writeFile(path.join(dir, 'backend', 'src', 'routes', 'posts.rs'), 'fn f() {\n    let x: i64 = "nope";\n}\n')
  const stdout = [
    JSON.stringify({ reason: 'compiler-artifact' }),
    JSON.stringify(message),
    JSON.stringify({ reason: 'compiler-message', message: { level: 'warning', message: 'unused', spans: [], rendered: 'warning: unused\n' } }),
    'not json',
  ].join('\n')
  const { text, diagnostics } = await readCargoMessages(dir, stdout)
  assert.ok(text.includes('error[E0308]: mismatched types') && text.includes('warning: unused') && text.includes('not json'))
  assert.equal(diagnostics.length, 1, 'errors only')
  const [d] = diagnostics
  assert.equal(d.file, path.join(dir, 'backend', 'src', 'routes', 'posts.rs'))
  assert.deepEqual([d.line, d.column, d.endLine, d.endColumn], [2, 18, 2, 24])
  assert.equal(d.message, '[E0308] mismatched types (expected `i64`, found `&str`)')
  assert.equal(d.origin, 'rust')
  assert.ok(d.source.includes('let x: i64'))

  const html = renderErrorPage(Object.assign(new Error(d.message), { stack: text }), { diagnostics, baseDir: dir, detailsTitle: 'Compiler output' })
  assert.ok(html.includes('Rust Compile Error'))
  assert.ok(html.includes('backend/src/routes/posts.rs'))
  assert.ok(html.includes('Compiler output'))
  await fs.rm(dir, { recursive: true, force: true })
})
