import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { describeRules, required, isString, isInteger, isEmail, minLength, max, oneOf, matches, confirmed, unique, withMessage } from './index.js'

test('describeRules: each rule with its value and own message; server-only rules left out', () => {
  const schema = {
    password: [required, minLength(8), confirmed(undefined, 'Type it twice.')],
    code: [matches(/^[a-z]+$/gi)],
    role: [oneOf(['admin', 2]), max(1.5)],
    email: [unique({ where: () => null }), (value) => (value ? undefined : 'x'), withMessage(isEmail, 'Not an email.')],
  }
  assert.deepEqual(describeRules(schema), [
    { field: 'password', rules: [{ rule: 'required' }, { rule: 'minLength', value: 8 }, { rule: 'confirmed', message: 'Type it twice.' }] },
    { field: 'code', rules: [{ rule: 'matches', value: '^[a-z]+$', flags: 'i' }] },
    { field: 'role', rules: [{ rule: 'oneOf', value: ['admin', 2] }, { rule: 'max', value: 1.5 }] },
    { field: 'email', rules: [{ rule: 'isEmail', message: 'Not an email.' }] },
  ])
})

// The Rust and Go fixtures' Named body (contract/describe/golden): Node
// describes the same rules the same way.
test('describeRules matches what the compiled backends print', () => {
  const golden = JSON.parse(fs.readFileSync(new URL('../../../../contract/describe/golden/subsystems.json', import.meta.url), 'utf8'))
  const route = golden.routes.find((r) => r.pattern === '/api/cache/set')
  const named = { name: [required, isString], value: [], ttl: [isInteger], at: [] }
  assert.deepEqual(describeRules(named), route.validation)
})
