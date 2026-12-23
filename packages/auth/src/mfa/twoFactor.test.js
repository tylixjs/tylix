import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createAuth, createMemoryCounterStore, createTwoFactor, generateTotp, memoryAdapter } from '../web.js'

const auth = createAuth({ secret: 'test-secret-that-is-long-enough-0123456789', adapter: memoryAdapter() })
const ann = { id: 7, email: 'ann@example.com', password: 'hash-1' }

// The few model methods createTwoFactor uses, over an array.
function memoryModel() {
  const rows = []
  const matching = (where) => rows.filter((r) => Object.entries(where).every(([k, v]) => (r[k] ?? null) === v))
  return {
    rows,
    async create(values) {
      if (rows.some((r) => r.user_id === values.user_id)) throw new Error('UNIQUE constraint failed')
      rows.push({ id: rows.length + 1, confirmed_at: null, ...values })
    },
    async updateWhere(where, values) {
      const found = matching(where)
      for (const row of found) Object.assign(row, values)
      return found.length
    },
    query() {
      const where = {}
      return {
        where(k, v) { where[k] = v; return this },
        whereNull(k) { where[k] = null; return this },
        async first() { return matching(where).map((r) => ({ ...r }))[0] ?? null },
        async delete() { for (const row of matching(where)) rows.splice(rows.indexOf(row), 1) },
      }
    },
  }
}

const create = (model = memoryModel()) => ({
  model,
  twoFactor: createTwoFactor({ model, tokens: auth.tokens, sealer: auth.sealer, store: createMemoryCounterStore(), issuer: 'Shop' }),
})
const request = (cookies = []) => new Request('http://app.test/', { headers: { cookie: cookies.map((c) => c.split(';')[0]).join('; ') } })
const later = (secret, steps) => generateTotp(secret, { time: Date.now() + steps * 30_000 })

async function enabled() {
  const made = create()
  const { secret } = await made.twoFactor.setup(ann)
  const { recoveryCodes } = await made.twoFactor.confirm(ann.id, await generateTotp(secret))
  return { ...made, secret, recoveryCodes }
}

test('two-factor is off until a code from the app was entered', async () => {
  const { twoFactor, model } = create()
  const { secret, uri } = await twoFactor.setup(ann)
  assert.match(uri, /^otpauth:\/\/totp\/Shop:ann%40example\.com\?secret=/)
  assert.ok(!JSON.stringify(model.rows).includes(secret), 'the secret is sealed')
  assert.equal((await twoFactor.status(ann.id)).enabled, false)
  assert.equal(await twoFactor.begin(request(), ann, { method: 'password' }), null)
  assert.equal((await twoFactor.confirm(ann.id, 'abc')).ok, false)
  assert.equal((await twoFactor.check(ann.id, await generateTotp(secret))).ok, false, 'not on yet')
  const { ok, recoveryCodes } = await twoFactor.confirm(ann.id, await generateTotp(secret))
  assert.deepEqual([ok, recoveryCodes.length], [true, 10])
  assert.equal((await twoFactor.status(ann.id)).recoveryCodesLeft, 10)
  assert.equal(await twoFactor.setup(ann), null, 'on already')
})

test('each code works once, also when two requests bring it at the same time', async () => {
  const { twoFactor, secret, recoveryCodes } = await enabled()
  assert.equal((await twoFactor.check(ann.id, await generateTotp(secret))).ok, false, 'confirm() used this one')
  const code = await later(secret, 1)
  const answers = await Promise.all([twoFactor.check(ann.id, code), twoFactor.check(ann.id, code)])
  assert.deepEqual(answers.map((a) => a.ok).sort(), [false, true])
  const typed = recoveryCodes[3].toLowerCase().replace('-', ' ')
  assert.deepEqual(await twoFactor.check(ann.id, typed), { ok: true, recovery: true, recoveryCodesLeft: 9 })
  assert.equal((await twoFactor.check(ann.id, typed)).ok, false)
  const fresh = await twoFactor.newRecoveryCodes(ann.id)
  assert.equal((await twoFactor.check(ann.id, recoveryCodes[0])).ok, false)
  assert.equal((await twoFactor.check(ann.id, fresh[0])).ok, true)
})

test('five wrong codes, then even the right one has to wait', async () => {
  const { twoFactor, secret } = await enabled()
  const tries = []
  for (let i = 0; i < 5; i++) tries.push((await twoFactor.check(ann.id, 'AAAAA-AAAAA')).lastTry)
  assert.deepEqual(tries, [false, false, false, false, true])
  const refused = await twoFactor.check(ann.id, await later(secret, 1))
  assert.equal(refused.ok, false)
  assert.ok(refused.retryAfterSeconds > 0)
})

test('the browser that began a sign-in finishes it, unless the password changed', async () => {
  const { twoFactor } = await enabled()
  const cookies = await twoFactor.begin(request(), ann, { method: 'google', persistent: false })
  assert.match(cookies[0], /^auth\.two-factor=.*HttpOnly/)
  const pending = await twoFactor.pending(request(cookies))
  assert.deepEqual([pending.userId, pending.method, pending.persistent], [7, 'google', false])
  assert.equal(await pending.matches(ann), true)
  assert.equal(await pending.matches({ ...ann, password: 'hash-2' }), false)
  assert.equal(await twoFactor.pending(request()), null)
  const other = await auth.tokens.sign({ uid: 7 }, { type: 'magic-link', expiresIn: 60 })
  assert.equal(await twoFactor.pending(request([`auth.two-factor=${other}`])), null)
})

test('without the table two-factor is off; any other database error is one', async () => {
  const failing = (error) => create({ query: () => ({ where: () => ({ first: async () => { throw error } }) }) }).twoFactor
  const warn = console.warn
  console.warn = () => {}
  try {
    for (const error of [new Error('no such table: auth_two_factor'), Object.assign(new Error('x'), { code: '42P01' }), Object.assign(new Error('x'), { errno: 1146 })]) {
      assert.equal(await failing(error).begin(request(), ann, { method: 'password' }), null)
    }
  } finally {
    console.warn = warn
  }
  await assert.rejects(failing(new Error('connection refused')).begin(request(), ann, { method: 'password' }), /connection refused/)
})
