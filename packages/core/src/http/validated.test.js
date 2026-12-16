import { test } from 'node:test'
import assert from 'node:assert/strict'
import { required, isEmail, minLength } from '@tylix/shared/validation'
import { Router } from '../router/Router.js'
import { validated, VALIDATION_MARK } from './validated.js'

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code
      return this
    },
    json(data) {
      this.body = data
      return this
    },
  }
}

const schema = { email: [required, isEmail], password: [required, minLength(8)] }

function route() {
  const router = new Router()
  const seen = []
  router.post('/api/signup', validated(schema), (req, res) => {
    seen.push(req.body)
    res.json({ ok: true })
  })
  return { router, seen }
}

test('a body that fails gets 422 with the field errors; the handler never runs', async () => {
  const { router, seen } = route()
  const res = createMockRes()
  await router.match('POST', '/api/signup').handler({ body: { email: 'nope', password: 'short' } }, res)
  assert.equal(res.statusCode, 422)
  assert.deepEqual(Object.keys(res.body.errors), ['email', 'password'])
  assert.equal(seen.length, 0)
})

test('a body that passes reaches the handler with only the checked fields', async () => {
  const { router, seen } = route()
  const res = createMockRes()
  await router.match('POST', '/api/signup').handler({ body: { email: 'ada@example.com', password: 'longpass1', admin: true } }, res)
  assert.deepEqual(res.body, { ok: true })
  assert.deepEqual(seen, [{ email: 'ada@example.com', password: 'longpass1' }])
})

test('the middleware carries its schema for the route description', () => {
  assert.equal(validated(schema)[VALIDATION_MARK], schema)
  assert.equal(Symbol.for('tylix.validation'), VALIDATION_MARK)
  assert.throws(() => validated(null), /needs a schema object/)
})
