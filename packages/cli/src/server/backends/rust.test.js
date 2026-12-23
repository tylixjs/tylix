import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import rust, { readCargoMessages, rustDir, rustManifest } from './rust.js'
import { isProductionWorker, workerBinary } from './compiled.js'
import { renderErrorPage } from '../../utils/error-page.js'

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
  await fs.mkdir(path.join(dir, 'server', 'src', 'routes'), { recursive: true })
  await fs.writeFile(path.join(dir, 'server', 'src', 'routes', 'posts.rs'), 'fn f() {\n    let x: i64 = "nope";\n}\n')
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
  assert.equal(d.file, path.join(dir, 'server', 'src', 'routes', 'posts.rs'))
  assert.deepEqual([d.line, d.column, d.endLine, d.endColumn], [2, 18, 2, 24])
  assert.equal(d.message, '[E0308] mismatched types (expected `i64`, found `&str`)')
  assert.equal(d.origin, 'rust')
  assert.ok(d.source.includes('let x: i64'))

  const html = renderErrorPage(Object.assign(new Error(d.message), { stack: text }), { diagnostics, baseDir: dir, detailsTitle: 'Compiler output' })
  assert.ok(html.includes('Rust Compile Error'))
  assert.ok(html.includes('server/src/routes/posts.rs'))
  assert.ok(html.includes('Compiler output'))
  await fs.rm(dir, { recursive: true, force: true })
})

// Keeps the test's own environment out of the worker's decision, and
// takes back what loadEnv copied from the app's .env.
async function withCleanEnv(fn) {
  const saved = { NODE_ENV: process.env.NODE_ENV, APP_ENV: process.env.APP_ENV, CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR }
  for (const key of Object.keys(saved)) delete process.env[key]
  try {
    return await fn()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('versionProblem: the tylix crates and the CLI are released together', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-version-'))
  await fs.mkdir(path.join(dir, 'server'))
  const git = 'git = "https://github.com/tylixjs/tylix"'
  const problem = async (dependencies) => {
    await fs.writeFile(path.join(dir, 'server', 'Cargo.toml'), `[package]\nname = "shop"\n\n[dependencies]\n${dependencies}\n`)
    return rust.versionProblem(dir, '3.3.0')
  }
  assert.equal(await problem(`tylix = { ${git}, tag = "v3.3.0" }\ntylix-pages = { ${git}, tag = "v3.3.0" }`), null)
  assert.equal(await problem('tylix = { path = "../../tylix/crates/tylix" }'), null)
  assert.match(await problem(`tylix = { ${git}, tag = "v3.3.0" }\ntylix-pages = { ${git}, tag = "v3.2.0" }`), /^tylix-pages in server\/Cargo\.toml is at 3\.2\.0; @tylix\/cli is 3\.3\.0\. Write tag = "v3\.3\.0"/)
  assert.match(await problem(`tylix = { ${git}, branch = "main" }`), /follows the branch main/)
  await fs.rm(dir, { recursive: true, force: true })
})

test('a worker reads APP_ENV=production from .env and runs the release binary, without building', () =>
  withCleanEnv(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-worker-'))
    await fs.mkdir(path.join(dir, 'server', 'target', 'release'), { recursive: true })
    await fs.writeFile(path.join(dir, 'server', 'Cargo.toml'), '[package]\nname = "shop"\nversion = "0.1.0"\n')
    await fs.writeFile(path.join(dir, '.env'), 'APP_ENV=production\n')
    const exe = process.platform === 'win32' ? '.exe' : ''
    await fs.writeFile(path.join(dir, 'server', 'target', 'release', `shop${exe}`), '')
    const { bin, release } = await workerBinary(rust, dir)
    assert.equal(release, true)
    assert.equal(bin, path.join(dir, 'server', 'target', 'release', `shop${exe}`))
  }))

test('a worker without NODE_ENV or APP_ENV=production is a development worker', () =>
  withCleanEnv(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-worker-'))
    await fs.writeFile(path.join(dir, '.env'), 'APP_ENV=local\n')
    assert.equal(await isProductionWorker(dir), false)
  }))

test('the crate is in server/; an app from create-tylix 2.2.0 with backend/ still works', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-crate-'))
  assert.equal(rustDir(dir), 'server')
  await fs.mkdir(path.join(dir, 'backend'))
  await fs.writeFile(path.join(dir, 'backend', 'Cargo.toml'), '[package]\nname = "old"\n')
  assert.equal(rustDir(dir), 'backend')
  assert.equal(rustManifest(dir), path.join(dir, 'backend', 'Cargo.toml'))
  await fs.mkdir(path.join(dir, 'server'))
  await fs.writeFile(path.join(dir, 'server', 'Cargo.toml'), '[package]\nname = "new"\n')
  assert.equal(rustDir(dir), 'server')
  await fs.rm(dir, { recursive: true, force: true })
})

test('the driver rebuilds on .rs and .toml changes, never on target/', () => {
  assert.equal(rust.watches('src/main.rs'), true)
  assert.equal(rust.watches('Cargo.toml'), true)
  assert.equal(rust.watches('target/debug/build/x.rs'), false)
  assert.equal(rust.watches('README.md'), false)
})

test('compile errors start at the first error line', () => {
  const output = '   Compiling shop v0.1.0\nerror[E0308]: mismatched types\n --> src/main.rs:1:1\n'
  assert.equal(rust.compileErrors(output), 'error[E0308]: mismatched types\n --> src/main.rs:1:1')
})

test('lint: cargo check reports the crate\'s errors with file and line', { skip: (() => { try { rust.toolchain(); return false } catch { return 'cargo is not installed' } })(), timeout: 120_000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-cargo-check-'))
  try {
    await fs.mkdir(path.join(dir, 'server', 'src'), { recursive: true })
    await fs.writeFile(path.join(dir, 'server', 'Cargo.toml'), '[package]\nname = "lintme"\nversion = "0.1.0"\nedition = "2021"\n\n[workspace]\n')
    await fs.writeFile(path.join(dir, 'server', 'src', 'main.rs'), 'fn main() {\n    let x: i64 = "nope";\n    let _ = x;\n}\n')
    const env = { CARGO_TARGET_DIR: path.join(dir, 'target') }
    const broken = await rust.lint(dir, { env })
    assert.equal(broken.ok, false)
    assert.equal(rust.lintCommand, 'cargo check')
    assert.equal(broken.diagnostics.length, 1)
    assert.equal(broken.diagnostics[0].file, path.join(dir, 'server', 'src', 'main.rs'))
    assert.equal(broken.diagnostics[0].line, 2)
    assert.match(broken.diagnostics[0].message, /mismatched types/)
    await fs.writeFile(path.join(dir, 'server', 'src', 'main.rs'), 'fn main() {}\n')
    const fixed = await rust.lint(dir, { env })
    assert.equal(fixed.ok, true)
    assert.deepEqual(fixed.diagnostics, [])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
