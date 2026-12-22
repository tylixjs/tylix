import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cellText, createShow, tableLines } from './show.js'
import { ConnectionManager, SqliteAdapter } from '@tylix/orm'
import { modelName, tableModels } from './tableModels.js'
import { nextDaily } from './framework.js'

const rowsOf = (n) => Array.from({ length: n }, (_, i) => ({ id: i + 1, title: `Post ${i + 1}` }))

test('cells: dates, JSON, bytes, and text that would move the cursor', () => {
  assert.equal(cellText(new Date('2026-01-02T03:04:05Z')), '2026-01-02T03:04:05.000Z')
  assert.equal(cellText({ a: [1, 2n] }), '{"a":[1,"2"]}')
  assert.equal(cellText(Buffer.from('abc')), '<3 bytes>')
  assert.equal(cellText('a\nb\x1b[2Jc'), 'a⏎b·[2Jc')
  assert.equal(cellText(null), 'null')
})

test('a table fits the width: long text is cut, then columns go', () => {
  const rows = [{ id: 1, body: 'x'.repeat(100), name: '日本語' }, { id: 20, body: null, name: 'b' }]
  const table = tableLines(rows, { width: 40 })
  for (const line of [...table.header, ...table.rows]) assert.ok([...line].length <= 40, line)
  assert.match(table.rows[0], /^ 1 {2}x+… {2}日本語$/)
  assert.match(table.rows[1], /^20 {2}null +b$/)
  const many = tableLines([Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`column_${i}`, 'some longer text here']))], { width: 60 })
  assert.ok(many.hidden.length > 0 && many.hidden.at(-1) === 'column_11')
})

test('show(): pages through what does not fit, and stops at q', async () => {
  const lines = []
  const answers = ['', 'q']
  const questions = []
  const show = createShow({ print: (line) => lines.push(line), terminal: () => true, columns: () => 80, height: () => 14, ask: () => async (q) => (questions.push(q), answers.shift()) })
  await show(rowsOf(35))
  assert.deepEqual(questions, ['-- 25 more (Enter: go on, q: stop) -- ', '-- 15 more (Enter: go on, q: stop) -- '])
  assert.equal(lines.filter((line) => /Post \d+/.test(line)).length, 20)
})

test('show(): without a terminal, a count of what was left out', async () => {
  const lines = []
  await createShow({ print: (line) => lines.push(line), terminal: () => false })(rowsOf(250))
  assert.match(lines.at(-1), /^… 50 more rows/)
  assert.equal(lines.length, 2 + 200 + 1)
})

test('table names as model names', () => {
  const names = { posts: 'Post', order_items: 'OrderItem', categories: 'Category', addresses: 'Address', statuses: 'Status', people: 'Person', boxes: 'Box', houses: 'House', news: 'New', '2fa': null }
  for (const [table, name] of Object.entries(names)) assert.equal(modelName(table), name, table)
})

test('nextDaily() is today or tomorrow', () => {
  const now = new Date(2026, 11, 31, 12, 0, 0)
  assert.equal(nextDaily(13, 30, now).getTime(), new Date(2026, 11, 31, 13, 30).getTime())
  assert.equal(nextDaily(12, 0, now).getTime(), new Date(2027, 0, 1, 12, 0).getTime())
})

test('models from tables: relations, timestamps and soft deletes', async () => {
  const db = await new SqliteAdapter({ filename: ':memory:' }).connect()
  ConnectionManager.setAdapter(db)
  try {
    for (const sql of [
      'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)',
      'CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT, user_id INTEGER, editor_id INTEGER REFERENCES users(id), created_at TEXT, updated_at TEXT, deleted_at TEXT)',
      'CREATE TABLE tylix_events (id INTEGER PRIMARY KEY)',
      'CREATE TABLE migrations (id INTEGER PRIMARY KEY)',
      'CREATE TABLE post_tag (post_id INTEGER, tag TEXT)',
    ]) await db.run(sql)
    const { User, Post, ...others } = await tableModels(db)
    assert.deepEqual(Object.keys(others), [])
    assert.deepEqual(Object.keys(Post.relations).sort(), ['editor', 'user'])
    assert.deepEqual(Object.keys(User.relations).sort(), ['posts', 'posts_by_user'])
    const ann = await User.create({ name: 'Ann' })
    const post = await Post.create({ title: 'One', user_id: ann.id })
    assert.ok(post.created_at)
    assert.equal((await Post.with('user').first()).user.name, 'Ann')
    assert.equal(await Post.destroy(post.id), 1)
    assert.equal(await Post.find(post.id), null)
    assert.deepEqual(await Post.all(), [])
    assert.equal((await Post.withTrashed().get()).length, 1)
    await assert.rejects(Post.where('id', post.id).delete(), /keeps deleted rows/)
  } finally {
    await db.close()
  }
})
