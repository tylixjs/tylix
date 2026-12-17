// The router's search messages are @tylix/shared/validation's, word for
// word: the same rules, as searchSchema(), give the same message for the
// same typed value. (A test-only import: the router itself has no
// dependencies.)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseSearch } from './search.js'
import { searchSchema } from '../../shared/src/validation/search.js'
import { validate } from '../../shared/src/validation/validate.js'

const spec = {
  page: { type: 'integer', min: 1, max: 50 },
  price: { type: 'number', min: 0.5 },
  open: 'boolean',
  q: { type: 'string', minLength: 2, maxLength: 5 },
  status: ['active', 'draft'],
  ids: { type: 'integer[]', max: 9 },
  sort: { type: 'string[]', oneOf: ['new', 'top'] },
}

// [query text, the typed value the shared rules get]
const cases = {
  page: [['0', 0], ['51', 51], ['1.5', 1.5], ['x', 'x'], ['7', 7]],
  price: [['0.1', 0.1], ['abc', 'abc'], ['2', 2]],
  open: [['yes', 'yes'], ['true', true]],
  q: [['a', 'a'], ['abcdef', 'abcdef'], ['abc', 'abc']],
  status: [['gone', 'gone'], ['draft', 'draft']],
  ids: [[['1', '12'], [1, 12]], [['x'], ['x']], [['3'], [3]]],
  sort: [[['old'], ['old']], [['top'], ['top']]],
}

test('the router and searchSchema() give the same message for the same value', () => {
  const schema = searchSchema(spec)
  let compared = 0
  for (const [key, list] of Object.entries(cases)) {
    for (const [text, typed] of list) {
      const router = parseSearch({ [key]: text }, spec).errors[key] ?? null
      const shared = validate({ [key]: typed }, { [key]: schema[key] }).errors[key]?.[0] ?? null
      assert.equal(router, shared, `search.${key} = ${JSON.stringify(text)}`)
      compared++
    }
  }
  assert.ok(compared > 15)
})

test('searchSchema() rejects a rule the router would reject', () => {
  assert.throws(() => searchSchema({ when: 'date' }), /search\.when has an unknown type "date"/)
  assert.throws(() => searchSchema(['a']), /needs an object/)
})
