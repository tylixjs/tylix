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

  test('describe(), indexes(), relations(), observers() and help(Model)', async () => {
    const app = await makeApp({
      'app/models/User.js': "import { Model, hasMany } from '@tylix/orm'\nimport { Post } from './Post.js'\nexport class User extends Model { static table = 'users'; static relations = { posts: hasMany(() => Post, 'user_id') }; static observers = [class Welcome { created() {} }] }\n",
    })
    const result = await run(app, "await describe('posts'); await indexes(Post); relations(User); observers(User); relations(Post); await help('Post'); await help('request'); await help('nope'); globals()")
    assert.equal(result.code, 0, result.all)
    assert.match(result.out, /column +type +nullable +default +key/)
    assert.match(result.out, /title +varchar\(100\) +yes/)
    assert.match(result.out, /primary key +id +primary/)
    assert.match(result.out, /posts +hasMany Post \(user_id\)/)
    assert.match(result.out, /Welcome +created/)
    assert.match(result.out, /Post declares no relations/)
    assert.match(result.out, /table: +posts/)
    assert.match(result.out, /request\(method, path/)
    assert.match(result.out, /No help for "nope"\. Topics: request, db/)
    assert.match(result.out, /Models:\n {2}Post, User/)
    assert.match((await run(app, "describe('nope')")).err, /There is no table "nope"\. Tables: .*posts/)
  })

  test('show() and exportRows()', async () => {
    const app = await makeApp()
    const shown = await run(app, 'await show(Post); await show(Post.find(1)); await show(Post.paginate({ limit: 2 })); await show([])')
    assert.match(shown.out, /^id +title +status\n─+ +─+ +─+\n 1 +One +draft\n/)
    assert.match(shown.out, /\ntitle +One\n/)
    assert.match(shown.out, /Page 1 of 2, 3 rows in all\n\(no rows\)$/)

    await run(app, `Post.create({ title: '=HYPERLINK(1)', status: 'a, "b"' })`)
    // Reading only: allowed in a read-only session.
    const saved = await run(app, "await exportRows(Post, 'out/posts.csv'); await exportRows(Post.where('status', 'draft'), 'out/drafts.json'); await exportRows(Post, 'out/posts.xlsx')", ['--read-only'])
    assert.equal(saved.code, 0, saved.all)
    assert.match(saved.out, /✔ out\/posts\.csv: 4 rows\n✔ out\/drafts\.json: 2 rows\n✔ out\/posts\.xlsx: 4 rows/)
    const read = (file) => fs.readFileSync(path.join(app.dir, file))
    assert.equal(read('out/posts.csv').toString(), `id,title,status\r\n1,One,draft\r\n2,Two,draft\r\n3,Three,live\r\n4,'=HYPERLINK(1),"a, ""b"""\r\n`)
    assert.deepEqual(JSON.parse(read('out/drafts.json')).map((r) => r.title), ['One', 'Two'])
    assert.equal(read('out/posts.xlsx').subarray(0, 2).toString(), 'PK')
    assert.deepEqual(fs.readdirSync(path.join(app.dir, 'out')).sort(), ['drafts.json', 'posts.csv', 'posts.xlsx'])

    assert.match((await run(app, "exportRows(Post, 'out/posts.csv')")).err, /exists already/)
    assert.equal((await run(app, "exportRows(Post, 'out/posts.csv', { overwrite: true })")).code, 0)
    fs.symlinkSync(root, path.join(app.dir, 'linked'))
    for (const file of ['../posts.csv', '/tmp/posts.csv', 'linked/posts.csv']) assert.match((await run(app, `exportRows(Post, ${JSON.stringify(file)})`)).err, /only writes inside the app's folder/, file)
    assert.match((await run(app, "exportRows(Post, 'posts.txt')")).err, /writes \.csv, \.json and \.xlsx/)
  })

  test('jobs(), retryJob(), forgetJob(), schedule(), app() and diagnostics()', async () => {
    const app = await makeApp({
      'app/jobs/SendMail.js': 'export const SendMail = { async handle() {} }\n',
      'app/schedule.js': "export async function schedule(s) { s.every('5m', async function cleanUp() {}); s.daily('03:05', () => {}) }\n",
    })
    const state = await run(app, 'await diagnostics(); await app()')
    assert.match(state.out, /⚠ pending migrations/, state.all)
    assert.match(state.out, /✔ API +\d+ routes/)
    assert.match(state.out, /name: 'Shop'[\s\S]*backend: 'Node'/)
    const made = await run(
      app,
      `await db.run('CREATE TABLE jobs (id INTEGER PRIMARY KEY, job TEXT, payload TEXT, status TEXT, attempts INTEGER, error TEXT, available_at TEXT, created_at TEXT, updated_at TEXT)')
       for (const status of ['failed', 'failed', 'pending']) {
         const job = await dispatch('SendMail', { to: 1 })
         if (status === 'failed') await db.run('UPDATE jobs SET status = ?, error = ? WHERE id = ?', [status, 'refused\\nstack', job.id])
       }
       await jobs(); await failedJobs(); await retryJob(1, 3); await forgetJob(2); await forgetJob(1); await schedule()
       return db.all('SELECT id, status FROM jobs')`,
    )
    assert.match(made.out, / 3 +SendMail +pending +0 +Node \(app\/jobs\)/, made.all)
    assert.match(made.out, / 2 +SendMail +failed .* refused\n/)
    assert.match(made.out, /✔ Job #1 is back on the queue\.\nJob #3 is not a failed job\.\n✔ Job #2 is deleted\.\nJob #1 is not a failed job\./)
    assert.match(made.out, /cleanUp +every 5m +Node\ntask 2 +daily 03:05 +\d{4}-\d\d-\d\d 03:05 +Node/)
    assert.match(made.out, /status: 'pending'[\s\S]*status: 'pending'/)
    for (const code of ['retryJob(1)', 'forgetJob(1)']) assert.match((await run(app, code, ['--read-only'])).err, /refused: this session is read-only/)
  })

  test('--file runs a script with the same names in scope', async () => {
    const app = await makeApp({
      'scripts/titles.js': "#!/usr/bin/env node\nconst { join } = await import('./join.js')\nconst rows = await Post.all()\nreturn join(rows.map((r) => r.title))\n",
      'scripts/join.js': "export const join = (list) => list.join('+')\n",
      'scripts/typed.ts': 'const count: number = await Post.count()\nreturn count as number\n',
      'scripts/fails.js': "await Post.count()\n\nthrow new Error('line three')\n",
      'scripts/imports.js': "const a = 1\nimport fs from 'node:fs'\n",
      'scripts/deletes.js': 'await Post.delete(1)\n',
    })
    const file = (name, args = [], env) => tinker(app, ['--file', `scripts/${name}`, ...args], env)
    assert.equal((await file('titles.js')).out, "'One+Two+Three'")
    assert.equal((await file('typed.ts')).out, '3')
    const fails = await file('fails.js')
    assert.deepEqual([fails.code, fails.err], [1, 'scripts/fails.js:3: line three'])
    assert.match((await file('imports.js')).err, /scripts\/imports\.js:2: a Tinker script has no import or export lines/)
    assert.match((await file('missing.js')).err, /There is no file scripts\/missing\.js/)
    // The same rules as --eval.
    assert.match((await file('deletes.js', [], PRODUCTION)).err, /This is the production database/)
    assert.match((await file('deletes.js', ['--production'], PRODUCTION)).err, /readonly|read-only/)
    assert.match((await file('deletes.js', ['--production', '--write'], PRODUCTION)).err, /About to DELETE 1 row/)
    assert.deepEqual(await app.titles(), ALL)
    assert.equal((await file('deletes.js', ['--production', '--write', '--yes'], PRODUCTION)).code, 0)
    assert.deepEqual(await app.titles(), ['Two', 'Three'])
    assert.match((await tinker(app, ['--file', 'a.js', '--eval', '1'])).err, /Choose one: --eval or --file/)
  })

  test('production: a request made as a user is logged with who ran it', async () => {
    const app = await makeApp()
    const result = await run(app, "return [(await request('GET', '/api/posts?q=secret', { as: 7 })).status, (await request('GET', '/api/posts')).status]", ['--production'], PRODUCTION)
    const lines = result.all.split('\n').filter((line) => line.includes('Tinker request as a user'))
    assert.equal(lines.length, 1, result.all)
    assert.match(lines[0], /operator/)
    assert.match(lines[0], /\/api\/posts/)
    assert.doesNotMatch(lines[0], /secret/)
    assert.doesNotMatch((await run(app, "await request('GET', '/api/posts', { as: 7 })")).all, /Tinker request as a user/)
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
