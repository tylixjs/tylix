import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { jobSource, makeQueueIndex, observerSource, traitSource, wireObserver } from './makeBackend.js'

test('wireObserver adds the import and static observers to the model class', () => {
  const model = [
    "import { Model } from '@tylix/orm'",
    "import { hashPassword } from '@tylix/auth'",
    '',
    'export class User extends Model {',
    "  static table = 'users'",
    '}',
    '',
  ].join('\n')
  assert.equal(
    wireObserver(model, 'User', 'UserObserver'),
    [
      "import { Model } from '@tylix/orm'",
      "import { hashPassword } from '@tylix/auth'",
      "import { UserObserver } from '../observers/UserObserver.js'",
      '',
      'export class User extends Model {',
      '  static observers = [UserObserver]',
      "  static table = 'users'",
      '}',
      '',
    ].join('\n'),
  )
})

test('wireObserver works with trait bases and refuses what it cannot edit safely', () => {
  const withTraits = "import { Model, use } from '@tylix/orm'\nexport class Post extends use(Model, Searchable({ fields: ['title'] })) {\n}\n"
  assert.match(wireObserver(withTraits, 'Post', 'PostObserver'), /\{\n  static observers = \[PostObserver\]\n\}/)

  assert.equal(wireObserver("export class User extends Model {\n  static observers = [A]\n}", 'User', 'B'), null, 'already has observers')
  assert.equal(wireObserver('export default class User extends Model {}', 'User', 'B'), null, 'unusual layout')
  assert.equal(wireObserver('export class Other extends Model {\n}', 'User', 'B'), null, 'different class')
})

test('generated sources', () => {
  assert.match(jobSource('SendInvoice', true), /export const SendInvoice: JobHandler = \{/)
  assert.match(jobSource('SendInvoice', true), /tries: 3,\n  backoff: \[10, 60, 300\],/)
  assert.match(jobSource('SendInvoice', true), /async handle\(payload: Record<string, unknown>\)/)
  assert.doesNotMatch(jobSource('SendInvoice', false), /Record</)

  const observer = observerSource('UserObserver', 'User', false)
  assert.match(observer, /export class UserObserver \{/)
  assert.match(observer, /async created\(user\)/)
  // Only created() is active: hooks like updating() cost an extra read.
  assert.doesNotMatch(observer, /^\s+(updating|updated|deleting|deleted|creating)\(/m)

  assert.match(traitSource('Publishable', true), /import type \{ Model \} from '@tylix\/orm'[\s\S]*<T extends typeof Model>\(Base: T\) =>\n  class extends Base/)
  assert.match(traitSource('Publishable', false), /export const Publishable = \(Base\) =>/)
})

test('make:queue-index indexes status with available_at when the jobs table has it', async () => {
  const cwd = process.cwd()
  const log = console.log
  console.log = () => {}
  try {
    for (const [label, migration, expected] of [
      ['2.0 jobs table', "table.datetime('available_at')", "table.index(['status', 'available_at'])"],
      ['pre-2.0 jobs table', "table.string('status')", "table.index(['status'])"],
    ]) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-queue-index-'))
      fs.mkdirSync(path.join(dir, 'database', 'migrations'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'database', 'migrations', '20260101000000_create_jobs_table.js'), migration)
      process.chdir(dir)
      await makeQueueIndex()
      const written = fs.readdirSync(path.join(dir, 'database', 'migrations')).filter((f) => f.includes('_add_status_index_to_jobs_table.js'))
      assert.equal(written.length, 1, label)
      const source = fs.readFileSync(path.join(dir, 'database', 'migrations', written[0]), 'utf8')
      assert.ok(source.includes(expected), `${label}: ${source}`)
      assert.ok(source.includes(expected.replace('index', 'dropIndex')), `${label}: down drops it`)
      await makeQueueIndex() // a second run writes nothing
      assert.equal(fs.readdirSync(path.join(dir, 'database', 'migrations')).length, 2, `${label}: once`)
    }
  } finally {
    process.chdir(cwd)
    console.log = log
  }
})
