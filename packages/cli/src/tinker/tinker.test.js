import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseTinkerArgs } from './args.js'
import { createConfirm, destructiveStatement } from './confirm.js'
import { connectionVariables, databaseLabel } from './environment.js'
import { createHistory } from './history.js'
import { looksSecret, maskValue } from './mask.js'

test('looksSecret finds secrets typed as text', () => {
  for (const line of [
    'User.create({ email: "a@b.c", password: "hunter2" })',
    "const apiKey = 'abc'",
    '{ "client_secret": `x` }',
    "user.token === 'abc'",
    "User.where('remember_token', 'abc').first()",
    "User.where('token', '=', 'abc')",
    "db.run(\"UPDATE users SET password = 'x'\")",
    "connect('mysql://root:pw@host/db')",
    "x = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOjF9.abc'",
  ]) assert.equal(looksSecret(line, {}), true, line)
  for (const line of ['Post.count()', 'user.password', "Post.where('title', 'password').get()", "hash({ password: '' })", "request('GET', 'http://localhost:3000/api')"]) {
    assert.equal(looksSecret(line, {}), false, line)
  }
  assert.equal(looksSecret('send("s3cr3t-value")', { STRIPE_KEY: 's3cr3t-value' }), true)
  assert.equal(maskValue('url', 'redis://:pw@host'), 'redis://:••••••••@host')
})

test('destructiveStatement: the table, and the query that counts the rows', () => {
  const of = (sql, params) => destructiveStatement(sql, params)
  assert.equal(of('SELECT * FROM posts'), null)
  assert.equal(of("INSERT INTO posts (title) VALUES ('; DELETE FROM posts')"), null)
  assert.equal(of("SELECT 1 -- ; DROP TABLE posts"), null)
  assert.deepEqual(of('DELETE FROM posts'), { verb: 'DELETE', table: 'posts', count: { sql: 'SELECT COUNT(*) AS count FROM posts', params: [] } })
  assert.deepEqual(of("update `posts` set title = ?, body = '?' WHERE id = ? AND x = 'where'", ['a', 7]).count, {
    sql: "SELECT COUNT(*) AS count FROM `posts` WHERE id = ? AND x = 'where'",
    params: [7],
  })
  assert.deepEqual(of('UPDATE posts SET n = (SELECT MAX(id) FROM t WHERE a = ?) WHERE id > ?', [1, 2]).count.params, [2])
  assert.deepEqual(of('DELETE FROM "my posts" WHERE id = ? RETURNING id', [3]).count, { sql: 'SELECT COUNT(*) AS count FROM "my posts" WHERE id = ?', params: [3] })
  assert.equal(of('DELETE FROM posts WHERE id > 1 LIMIT 5').count, null)
  assert.equal(of('DELETE FROM a USING b WHERE a.id = b.id').count, null)
  assert.equal(of('DROP TABLE a, b').count, null)
  assert.equal(of('TRUNCATE posts').table, 'posts')
  assert.deepEqual([of('DROP INDEX x').verb, of('ALTER TABLE posts DROP COLUMN x').table], ['DROP', 'posts'])
  assert.equal(of('SELECT 1; DELETE FROM posts').verb, 'DELETE')
  assert.equal(of('WITH old AS (SELECT 1) DELETE FROM posts').verb, 'DELETE')
  assert.equal(of('/* tidy */ DELETE FROM posts').verb, 'DELETE')
})

test('a confirmation runs on yes only, one question at a time', async () => {
  const ran = []
  let open = 0
  const answers = ['no', 'yes', 'y']
  const db = { run: async (sql) => ran.push(sql), get: async () => ({ count: 2 }) }
  const guarded = createConfirm({
    ask: () => async (question) => {
      assert.equal(++open, 1)
      assert.match(question, /About to DELETE 2 rows[\s\S]*Environment: production \(db\/shop\)\nContinue\? \(yes\/no\) $/)
      await new Promise((resolve) => setTimeout(resolve, 5))
      open--
      return answers.shift()
    },
    environment: 'production',
    database: 'db/shop',
  }).database(db)
  const results = await Promise.allSettled([1, 2, 3].map((id) => guarded.run(`DELETE FROM posts WHERE id = ${id}`)))
  assert.deepEqual(results.map((r) => r.status), ['rejected', 'fulfilled', 'fulfilled'])
  assert.match(results[0].reason.message, /Nothing was changed/)
  assert.equal(ran.length, 2)
  await guarded.run('INSERT INTO posts VALUES (1)') // never asks
})

test('history: only this user can read it, and secrets are not in it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-history-'))
  const file = path.join(dir, 'history')
  const repl = () => Object.assign(new EventEmitter(), { history: [] })
  try {
    fs.writeFileSync(file, 'older\n', { mode: 0o644 })
    const history = createHistory(file)
    const server = repl()
    history.attach(server)
    assert.deepEqual(server.history, ['older'])
    for (const line of ['Post.count()', "login({ password: 'x' })"]) {
      server.history.unshift(line)
      server.emit('history', server.history)
    }
    assert.equal(fs.readFileSync(file, 'utf8'), 'Post.count()\nolder\n')
    assert.equal(server.history.length, 3, 'the session keeps the line')
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    history.clear()
    assert.equal(fs.readFileSync(file, 'utf8'), '')
    assert.equal(server.history.length, 0)

    fs.rmSync(file)
    const off = repl()
    createHistory(file, { enabled: false }).attach(off)
    off.emit('history', ['Post.count()'])
    assert.equal(fs.existsSync(file), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('connections and what is shown of them', () => {
  assert.deepEqual(connectionVariables('postgres://u:p@h/db', 'cockroach'), { DATABASE_DRIVER: 'cockroach', DATABASE_URL: 'postgresql://u:p@h/db' })
  assert.deepEqual(connectionVariables('mysql://reader:p%40ss@db.test/shop', 'mariadb'), {
    DATABASE_DRIVER: 'mariadb', DATABASE_HOST: 'db.test', DATABASE_PORT: '3306', DATABASE_USER: 'reader', DATABASE_PASSWORD: 'p@ss', DATABASE_NAME: 'shop',
  })
  assert.throws(() => connectionVariables('mysql://root@host'), /needs a host and a database name/)
  assert.throws(() => connectionVariables('redis://host/1'), /can't connect to a redis/)
  assert.equal(databaseLabel({ driver: 'postgres', connectionString: 'postgresql://u:p@db.test:5432/shop?sslmode=require' }), 'db.test/shop')
  assert.equal(databaseLabel({ driver: 'mongodb', url: 'mongodb://u:p@a.test', database: 'shop' }), 'a.test/shop')
  assert.equal(databaseLabel({ driver: 'mysql', host: 'db.test', database: 'shop' }), 'db.test/shop')
  assert.equal(databaseLabel({ driver: 'sqlite', filename: 'app.sqlite' }), 'app.sqlite')
})

test('arguments', () => {
  assert.deepEqual(parseTinkerArgs(['--production', '-e', '--x', '--connection=sqlite:a=b', '--no-history']), {
    production: true, evalCode: '--x', connection: 'sqlite:a=b', history: false,
  })
  assert.match(parseTinkerArgs(['--eval']).problem, /needs a value/)
  assert.match(parseTinkerArgs(['--read-onyl']).problem, /Unknown option: --read-onyl/)
})
