import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { crateName, pruneNodeApi, writeRustBackend } from './writeRustBackend.js'

test('crateName: a valid Cargo package name from the project name', () => {
  assert.equal(crateName('My App'), 'my-app')
  assert.equal(crateName('2fast_app'), 'fast_app')
  assert.equal(crateName('...'), 'app')
})

test('writes server/ with the tylix crates by path from a checkout, and ignores target/', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-rust-'))
  const cwd = process.cwd()
  const local = process.env.TYLIX_LOCAL
  process.chdir(dir)
  process.env.TYLIX_LOCAL = '1'
  try {
    await fs.mkdir('app1')
    await fs.writeFile(path.join('app1', '.gitignore'), 'node_modules/\n')
    await writeRustBackend({ projectName: 'app1' })
    const manifest = await fs.readFile(path.join('app1', 'server', 'Cargo.toml'), 'utf8')
    assert.match(manifest, /^name = "app1"$/m)
    assert.match(manifest, /^tylix = \{ path = ".*crates\/tylix" \}$/m)
    assert.match(manifest, /^tylix-pages = \{ path = ".*crates\/tylix-pages" \}$/m)
    for (const file of ['build.rs', 'src/main.rs', 'src/routes/mod.rs', 'src/routes/posts.rs', 'src/routes/uploads.rs', 'src/jobs/mod.rs', 'src/jobs/send_welcome_email.rs', 'src/seeders/mod.rs', 'src/schedule.rs', 'src/tests.rs']) {
      await fs.access(path.join('app1', 'server', file))
    }
    const main = await fs.readFile(path.join('app1', 'server', 'src', 'main.rs'), 'utf8')
    for (const call of ['.jobs(jobs::all)', '.seeders(seeders::all)', '.schedule(schedule::all)']) assert.ok(main.includes(call), call)
    assert.match(await fs.readFile(path.join('app1', '.gitignore'), 'utf8'), /^server\/target\/$/m)
  } finally {
    process.chdir(cwd)
    if (local === undefined) delete process.env.TYLIX_LOCAL
    else process.env.TYLIX_LOCAL = local
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('a published create-tylix takes the crates at its own version', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-rust-'))
  const cwd = process.cwd()
  const saved = { TYLIX_LOCAL: process.env.TYLIX_LOCAL, TYLIX_RUST_PATH: process.env.TYLIX_RUST_PATH }
  process.chdir(dir)
  for (const key of Object.keys(saved)) delete process.env[key]
  try {
    await fs.mkdir('app1')
    await writeRustBackend({ projectName: 'app1' })
    const manifest = await fs.readFile(path.join('app1', 'server', 'Cargo.toml'), 'utf8')
    const { version } = JSON.parse(await fs.readFile(new URL('../../package.json', import.meta.url), 'utf8'))
    const pins = [...manifest.matchAll(/^(tylix|tylix-pages) = \{ git = "https:\/\/github\.com\/tylixjs\/tylix", tag = "v([^"]+)" \}$/gm)]
    assert.deepEqual(pins.map((m) => [m[1], m[2]]), [['tylix', version], ['tylix-pages', version]])
  } finally {
    process.chdir(cwd)
    for (const [key, value] of Object.entries(saved)) if (value !== undefined) process.env[key] = value
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('pruneNodeApi removes the Node code and keeps migrations and pages', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-rust-prune-'))
  const cwd = process.cwd()
  process.chdir(dir)
  try {
    const files = [
      'app/routes/web.ts',
      'app/controllers/PostController.ts',
      'app/validators/PostValidator.ts',
      'app/middleware/README.md',
      'app/Features/Post/feature.json',
      'tests/api.test.ts',
      'app/models/Post.ts',
      'app/jobs/SendWelcomeEmail.ts',
      'app/observers/UserObserver.ts',
      'app/traits/README.md',
      'app/mail/mailer.ts',
      'app/seeders/DatabaseSeeder.ts',
      'app/schedule.ts',
      'database/migrations/1_create_posts_table.ts',
      'resources/mail/verify-email.html',
      'app/pages/Home.tyx',
    ]
    for (const file of files) {
      await fs.mkdir(path.join('app1', path.dirname(file)), { recursive: true })
      await fs.writeFile(path.join('app1', file), '')
    }
    await pruneNodeApi({ projectName: 'app1' })
    for (const gone of ['app/routes', 'app/controllers', 'app/validators', 'app/middleware', 'app/Features', 'tests', 'app/models', 'app/jobs', 'app/observers', 'app/traits', 'app/mail', 'app/seeders', 'app/schedule.ts']) {
      await assert.rejects(fs.access(path.join('app1', gone)), { code: 'ENOENT' }, gone)
    }
    for (const kept of files.slice(13)) await fs.access(path.join('app1', kept))
  } finally {
    process.chdir(cwd)
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('pruneNodeApi keeps AuthValidator for a hosted frontend, whose auth pages import it', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-rust-prune-hosted-'))
  const cwd = process.cwd()
  process.chdir(dir)
  try {
    const files = ['app/validators/AuthValidator.ts', 'app/validators/PostValidator.ts', 'app/validators/README.md', 'app/controllers/AuthController.ts', 'app/views/pages/Login.tsx']
    for (const file of files) {
      await fs.mkdir(path.join('app1', path.dirname(file)), { recursive: true })
      await fs.writeFile(path.join('app1', file), '')
    }
    await pruneNodeApi({ projectName: 'app1', frontend: 'react' })
    await fs.access(path.join('app1', 'app/validators/AuthValidator.ts'))
    await fs.access(path.join('app1', 'app/views/pages/Login.tsx'))
    for (const gone of ['app/validators/PostValidator.ts', 'app/validators/README.md', 'app/controllers']) {
      await assert.rejects(fs.access(path.join('app1', gone)), { code: 'ENOENT' }, gone)
    }
  } finally {
    process.chdir(cwd)
    await fs.rm(dir, { recursive: true, force: true })
  }
})
