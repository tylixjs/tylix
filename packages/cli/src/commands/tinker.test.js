// `tylix tinker` as people run it: the CLI in a child process, on a small
// app with a SQLite database (docs/roadmap/TINKER.md, P0). The read-only
// session also runs on the servers in TYLIX_TEST_DATABASES.
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAdapter } from '@tylix/orm'
import { historyIgnored } from './doctor.js'

const CLI = fileURLToPath(new URL('../index.js', import.meta.url))
const REPO = fileURLToPath(new URL('../../../../', import.meta.url))
const POST = `import { Model } from '@tylix/orm'
export class Post extends Model {
  static table = 'posts'
  static fillable = ['title', 'status']
  static timestamps = false
  static drafts() { return this.where('status', 'draft') }
}
`
const ROUTES = `import { Post } from '../models/Post.js'
export function publicRoutes(router) {
  router.get('/api/posts', async (req, res) => res.json({ data: await Post.all() }))
  router.get('/api/touch', async (req, res) => res.json({ data: await Post.create({ title: 'by a GET' }) }))
  router.post('/api/posts', async (req, res) => res.json({ data: await Post.create(req.body) }))
}
`
let root
const apps = []

// A new app with three posts, two of them drafts.
async function makeApp(files = {}, env = {}) {
  const dir = fs.mkdtempSync(path.join(root, 'app-'))
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
  }
  const settings = { APP_NAME: 'Shop', AUTH_SECRET: 'a-secret-that-is-long-enough-for-tests', DATABASE_DRIVER: 'sqlite', DATABASE_FILENAME: 'app.sqlite', ...env }
  write('package.json', '{"type":"module"}')
  write('.env', Object.entries(settings).map(([k, v]) => `${k}=${v}\n`).join(''))
  write('app/models/Post.js', POST)
  write('app/routes/web.js', ROUTES)
  for (const [file, text] of Object.entries(files)) write(file, text)
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'))
  await seed({ driver: 'sqlite', filename: path.join(dir, 'app.sqlite') })
  const app = { dir, write, titles: () => titles({ driver: 'sqlite', filename: path.join(dir, 'app.sqlite') }) }
  apps.push(app)
  return app
}

async function seed(config) {
  const db = await createAdapter(config).connect()
  await db.run('DROP TABLE IF EXISTS posts')
  await db.run(`CREATE TABLE posts (id ${db.columnType('increments')}, title VARCHAR(100), status VARCHAR(20))`)
  for (const [title, status] of [['One', 'draft'], ['Two', 'draft'], ['Three', 'live']]) {
    await db.run('INSERT INTO posts (title, status) VALUES (?, ?)', [title, status])
  }
  await db.close()
}

async function titles(config) {
  const db = await createAdapter(config).connect()
  const rows = await db.all('SELECT title FROM posts ORDER BY id')
  await db.close()
  return rows.map((r) => r.title)
}

function tinker(app, args, env = {}) {
  const clean = { ...process.env, ...env }
  for (const key of ['NODE_ENV', 'APP_ENV', 'TINKER_DATABASE_URL', 'NODE_TEST_CONTEXT']) if (!(key in env)) delete clean[key]
  return new Promise((resolve) => {
    const child = execFile(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'tinker', ...args], { cwd: app.dir, env: clean, timeout: 60_000 }, (err, stdout, stderr) =>
      resolve({ code: err ? (err.code ?? 1) : 0, out: stdout.trim(), err: stderr.trim(), all: stdout + stderr }),
    )
    child.stdin.end()
  })
}
const run = (app, code, args = [], env) => tinker(app, [...args, '--eval', code], env)
const PRODUCTION = { APP_ENV: 'production' }
const ALL = ['One', 'Two', 'Three']

// Each test has an app of its own, so a few can run at once.
describe('tylix tinker', { concurrency: 3 }, () => {
  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-tinker-'))
  })
  after(() => fs.rmSync(root, { recursive: true, force: true }))

  test('development: reads, writes, request() and transaction()', async () => {
    const app = await makeApp()
    assert.equal((await run(app, 'Post.count()')).out, '3')
    const request = await run(app, "request('GET', '/api/posts')")
    assert.match(request.out, /status: 200/)
    const rolledBack = await run(app, "await transaction(async () => { await Post.create({ title: 'X' }); throw new Error('stop') })")
    assert.equal(rolledBack.code, 1)
    assert.deepEqual(await app.titles(), ALL)
    await run(app, "await transaction(async () => { await Post.create({ title: 'Y' }) })")
    assert.deepEqual(await app.titles(), [...ALL, 'Y'])
    // Without --safe nothing asks.
    assert.equal((await run(app, 'Post.delete(4)')).code, 0)
    assert.deepEqual(await app.titles(), ALL)
  })

  test('production needs --production, or --read-only', async () => {
    const app = await makeApp()
    const refused = await run(app, 'Post.count()', [], PRODUCTION)
    assert.equal(refused.code, 1)
    assert.match(refused.err, /This is the production database \(app\.sqlite\)\. Run `tylix tinker --production` to continue, or `--read-only` to inspect it safely\./)
    assert.equal((await run(app, 'Post.count()', [], { NODE_ENV: 'production' })).code, 1)
    assert.equal((await run(app, 'Post.count()', ['--write'], PRODUCTION)).code, 1, '--write alone is not enough')
    assert.equal((await run(app, 'Post.count()', ['--read-only'], PRODUCTION)).out, '3')
    assert.equal((await run(app, 'Post.count()', ['--production'], PRODUCTION)).out, '3')
    // A staging app is not production, however Node runs.
    assert.equal((await run(app, 'Post.count()', [], { APP_ENV: 'staging', NODE_ENV: 'production' })).out, '3')
    const piped = await tinker(app, ['--production'], PRODUCTION)
    assert.match(piped.err, /needs a terminal/)
  })

  test('production is read-only unless --write', async () => {
    const app = await makeApp()
    const refused = await run(app, "Post.create({ title: 'no' })", ['--production'], PRODUCTION)
    assert.equal(refused.code, 1)
    assert.match(refused.err, /readonly|read-only/)
    assert.deepEqual(await app.titles(), ALL)
    assert.equal((await run(app, "Post.create({ title: 'yes' })", ['--production', '--write'], PRODUCTION)).code, 0)
    assert.deepEqual(await app.titles(), [...ALL, 'yes'])
  })

  test('--read-only: every way of writing is refused and nothing changes', async () => {
    const app = await makeApp()
    const attempts = {
      'Post.create': "Post.create({ title: 'no' })",
      'Post.update': "Post.update(1, { title: 'no' })",
      'Post.delete': 'Post.delete(1)',
      'db.run': 'db.run("DELETE FROM posts")',
      'request POST': "request('POST', '/api/posts', { body: { title: 'no' } })",
      dispatch: "dispatch('Job', {})",
      migrate: 'migrate()',
      seed: 'seed()',
      'cache.set': "cache.set('a', 1)",
      'cache.forget': "cache.forget('a')",
      'cache.clear': 'cache.clear()',
      transaction: 'transaction(async () => {})',
    }
    // All in one process: each attempt's own error.
    const code = `const errors = {}
      for (const [name, attempt] of Object.entries({ ${Object.entries(attempts).map(([name, js]) => `${JSON.stringify(name)}: () => ${js}`).join(', ')} })) {
        try { await attempt(); errors[name] = null } catch (err) { errors[name] = err.message }
      }
      console.log('RESULT' + JSON.stringify(errors))`
    const result = await run(app, code, ['--read-only'])
    const errors = JSON.parse(/RESULT(.*)/.exec(result.out)[1])
    for (const name of Object.keys(attempts)) assert.match(errors[name] ?? '', /read-?only/, name)
    assert.match(errors['request POST'], /request\("POST", \.\.\.\) is refused: this session is read-only\. Start Tinker without --read-only/)
    // A GET handler that writes fails instead of writing.
    const get = await run(app, "request('GET', '/api/touch')", ['--read-only'])
    assert.match(get.out, /status: 500/)
    assert.equal((await run(app, "cache.get('a')", ['--read-only'])).out, 'null')
    assert.deepEqual(await app.titles(), ALL)
    assert.match((await run(app, '1', ['--read-only', '--write'])).err, /Choose one/)
  })

  test('--connection and TINKER_DATABASE_URL open another database', async () => {
    const app = await makeApp()
    const copy = path.join(app.dir, 'copy.sqlite')
    fs.copyFileSync(path.join(app.dir, 'app.sqlite'), copy)
    assert.equal((await run(app, "Post.create({ title: 'in the copy' })", ['--connection', 'sqlite:copy.sqlite'])).code, 0)
    assert.equal((await run(app, 'Post.count()', [], { TINKER_DATABASE_URL: `sqlite:${copy}` })).out, '4')
    assert.deepEqual(await app.titles(), ALL)
    const bad = await run(app, '1', ['--connection', 'user:hunter2@nowhere'])
    assert.equal(bad.code, 1)
    assert.doesNotMatch(bad.all, /hunter2/)
  })

  test('--safe: without a terminal a delete needs --yes', async () => {
    const app = await makeApp()
    const single = await run(app, "Post.where('status', 'draft').delete()", ['--safe'])
    assert.equal(single.code, 1)
    assert.match(single.err, /About to DELETE 2 rows\n {2}Model: +Post \(posts\)\n {2}Condition: +where status = "draft"\n {2}Environment: development \(app\.sqlite\)\nNothing was changed\. Pass --yes/)
    const code = `const errors = []
      for (const attempt of [
        () => Post.delete(1), () => Post.destroy(1, 2), () => Post.updateWhere({ status: 'draft' }, { status: 'live' }),
        () => Post.drafts().delete(), () => db.run('DELETE FROM posts WHERE id > ?', [1]), () => db.run('UPDATE posts SET title = ?', ['x']),
        () => db.run('DROP TABLE posts'), () => db.get('DELETE FROM posts RETURNING id'), () => db.run('ALTER TABLE posts ADD COLUMN x TEXT'),
      ]) try { await attempt(); errors.push('ran') } catch (err) { errors.push(err.message.split('\\n')[0]) }
      console.log('RESULT' + JSON.stringify(errors))`
    const many = await run(app, code, ['--safe'])
    assert.deepEqual(JSON.parse(/RESULT(.*)/.exec(many.out)[1]), [
      'About to DELETE 1 row', 'About to DELETE 2 rows', 'About to UPDATE 2 rows', 'About to DELETE 2 rows', 'About to DELETE 2 rows', 'About to UPDATE 3 rows',
      'About to DROP posts (3 rows)', 'About to DELETE 3 rows', 'About to ALTER posts',
    ])
    assert.deepEqual(await app.titles(), ALL)
    // Reads, single creates and updates never ask; the ORM's own rule stays.
    assert.equal((await run(app, "Post.update(1, { title: 'Uno' }); return (await Post.latest('id').first()).title", ['--safe'])).out, "'Three'")
    assert.match((await run(app, 'Post.query().delete()', ['--safe', '--yes'])).err, /at least one where/)
    assert.equal((await run(app, "Post.where('status', 'draft').delete()", ['--safe', '--yes'])).out, '2')
    assert.deepEqual(await app.titles(), ['Three'])
    // Production with --write always asks.
    assert.match((await run(app, 'Post.delete(3)', ['--production', '--write'], PRODUCTION)).err, /About to DELETE 1 row[\s\S]*production \(app\.sqlite\)/)
    assert.equal((await run(app, 'Post.delete(3)', ['--production', '--write', '--yes'], PRODUCTION)).out, 'true')
    assert.deepEqual(await app.titles(), [])
  })

  test('a model or service that fails to import is reported with its place; the others load', async () => {
    const app = await makeApp({
      'app/models/Broken.js': "import { Model } from '@tylix/orm'\n\nexport class Broken extends Model {\n  static table = = 'x'\n}\n",
      'app/services/Billing.js': "export const Billing = {}\n\nthrow new Error('no key')\n",
      'app/services/Greeter.js': 'export const Greeter = { hi: () => "hi" }\n',
    })
    const result = await run(app, 'return [await Post.count(), Greeter.hi(), typeof Broken, typeof Billing]')
    assert.match(result.out, /\[ 3, 'hi', 'undefined', 'undefined' \]/)
    assert.match(result.err, /Could not load app\/models\/Broken\.js: .*\(app\/models\/Broken\.js:4\)/)
    assert.match(result.err, /Could not load app\/services\/Billing\.js: no key \(app\/services\/Billing\.js:3\)/)
  })

  test('an app that does not build: the database still works, reload.routes() tries again', async () => {
    const app = await makeApp({ 'app/routes/web.js': "import './helper.js'\nthrow new Error('broken routes')\n", 'app/routes/helper.js': 'export {}\n' })
    const degraded = await run(app, "console.log(await Post.count()); await request('GET', '/api/posts')")
    assert.equal(degraded.code, 1)
    assert.equal(degraded.out, '3')
    assert.match(degraded.err, /Could not build the app: broken routes \(app\/routes\/web\.js:2\)[\s\S]*db, the models that loaded, tables\(\) and transaction\(\) work[\s\S]*reload\.routes\(\)/)
    const fixed = await run(
      app,
      `const fs = await import('node:fs'); fs.writeFileSync('app/routes/web.js', ${JSON.stringify(ROUTES)}); await reload.routes(); const { status } = await request('GET', '/api/posts'); return [status, await db.count('posts')]`,
    )
    assert.match(fixed.out, /Rebuilt the app: \d+ API routes\.\n\[ 200, 3 \]/)
  })

  test('reload() reads edited models again', async () => {
    const app = await makeApp()
    const edited = POST.replace("static drafts() { return this.where('status', 'draft') }", "static hello() { return 'edited' }")
    const result = await run(app, `const fs = await import('node:fs'); fs.writeFileSync('app/models/Post.js', ${JSON.stringify(edited)}); await reload(); return __tinker.Post.hello()`)
    assert.match(result.out, /'edited'/)
  })

  test('--eval errors: the message only, the stack with --verbose', async () => {
    const app = await makeApp()
    const short = await run(app, "throw new Error('nope')")
    assert.deepEqual([short.code, short.err], [1, 'nope'])
    assert.equal((await run(app, 'missing.thing')).err, 'ReferenceError: missing is not defined')
    assert.match((await run(app, "throw new Error('nope')", ['--verbose'])).err, /nope\n\s+at /)
    const syntax = await run(app, 'const = 1')
    assert.equal(syntax.code, 1)
    assert.match(syntax.err, /^SyntaxError: [^\n]*$/)
    const unknown = await run(app, '1', ['--readonly'])
    assert.equal(unknown.code, 1)
    assert.match(unknown.err, /Unknown option: --readonly/)
  })

  test('migrate() leaves the session connected', async () => {
    const app = await makeApp({ 'database/migrations/001_tags.js': "export async function up(schema) { await schema.createTable('tags', (t) => { t.increments() }) }\n" })
    const result = await run(app, "await migrate(); return [await Post.count(), await db.count('tags')]")
    assert.match(result.out, /\[ 3, 0 \]/, result.all)
  })

  test('doctor knows whether the history file is ignored', async () => {
    const dir = fs.mkdtempSync(path.join(root, 'ignore-'))
    assert.equal(await historyIgnored(dir), null)
    fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n.tylix/\n')
    assert.equal(await historyIgnored(dir), false)
    fs.appendFileSync(path.join(dir, '.gitignore'), '.tylix_tinker_history\n')
    assert.equal(await historyIgnored(dir), true)
  })

  for (const url of (process.env.TYLIX_TEST_DATABASES ?? '').split(',').filter(Boolean)) {
    const u = new URL(url)
    const driver = u.protocol.slice(0, -1)
    test(`${driver}: --read-only through --connection`, async () => {
      const config = { driver, host: u.hostname, port: Number(u.port), user: u.username, password: u.password, database: u.pathname.slice(1) }
      await seed(config)
      const app = await makeApp()
      const args = ['--read-only', '--connection', url]
      assert.equal((await run(app, 'Post.count()', args)).out, '3')
      for (const code of ["Post.create({ title: 'no' })", "db.run('DELETE FROM posts')", "request('GET', '/api/touch')"]) {
        const result = await run(app, code, args)
        if (code.startsWith('request')) assert.match(result.out, /status: 500/)
        else assert.match(result.err, /read-only|READ ONLY/, result.all)
      }
      // The cache is read even though its table can't be created.
      const cached = await run(app, "cache.get('nothing')", args)
      assert.deepEqual([cached.code, cached.out], [0, 'null'], cached.all)
      assert.deepEqual(await titles(config), ALL)
      assert.match((await run(app, 'Post.delete(1)', ['--safe', '--connection', url])).err, new RegExp(`About to DELETE 1 row[\\s\\S]*${u.pathname.slice(1)}`))
      assert.equal((await run(app, "db.run('DELETE FROM posts WHERE id = ?', [1]).then(() => Post.count())", ['--safe', '--yes', '--connection', url])).out, '2')
    })
  }
})
