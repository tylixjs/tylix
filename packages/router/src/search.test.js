import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeSearchRules, parseSearch, serializeSearch } from './search.js'

test('rules: type names, lists of allowed values, and objects', () => {
  const { rules, problems } = normalizeSearchRules({
    q: 'string',
    tags: 'integer[]',
    status: ['active', 'draft'],
    page: { type: 'integer', default: 1, min: 1, max: 99 },
  })
  assert.deepEqual(problems, [])
  assert.deepEqual(rules.q, { type: 'string', array: false })
  assert.deepEqual(rules.tags, { type: 'integer', array: true })
  assert.deepEqual(rules.status, { type: 'string', array: false, oneOf: ['active', 'draft'] })
  assert.deepEqual(rules.page, { type: 'integer', array: false, min: 1, max: 99, default: 1 })
  assert.deepEqual(normalizeSearchRules(undefined), { rules: {}, problems: [] })
})

test('rules: mistakes are reported by key, and the bad rule is skipped', () => {
  const { rules, problems } = normalizeSearchRules({
    a: 'date',
    b: { type: 'integer', default: 0, min: 1 },
    c: { type: 'string', size: 3 },
    d: { type: 'string[]', default: 'x' },
    e: 42,
    f: { type: 'number', max: '9' },
    g: { oneOf: [] },
  })
  const by = Object.fromEntries(problems.map((p) => [p.key, p.message]))
  assert.match(by.a, /^search\.a: unknown type "date"/)
  assert.equal(by.b, 'search.b: the default 0 breaks the rule: This field must be at least 1.')
  assert.match(by.c, /unknown setting "size"/)
  assert.equal(by.d, 'search.d: the default of a list is a list')
  assert.match(by.e, /a rule is a type name/)
  assert.equal(by.f, 'search.f: max must be a number')
  assert.equal(by.g, 'search.g: oneOf must be a list of allowed values')
  assert.equal('a' in rules, false)
  assert.equal('e' in rules, false)
  assert.equal(rules.b.default, undefined)
  assert.deepEqual(normalizeSearchRules([]).problems.map((p) => p.key), [null])
})

test('parse: typed values, defaults, and the messages of @tylix/shared/validation', () => {
  const spec = {
    page: { type: 'integer', default: 1, min: 1 },
    price: { type: 'number', max: 10 },
    open: 'boolean',
    q: { type: 'string', minLength: 2, maxLength: 4 },
    status: { type: 'string', oneOf: ['active', 'draft'], default: 'active' },
  }
  assert.deepEqual(parseSearch({}, spec), { values: { page: 1, status: 'active' }, errors: {} })
  assert.deepEqual(parseSearch({ page: '3', price: '2.5', open: 'false', q: 'abc', status: 'draft', utm: 'x' }, spec), {
    values: { utm: 'x', page: 3, price: 2.5, open: false, q: 'abc', status: 'draft' },
    errors: {},
  })
  const bad = parseSearch({ page: '1.5', price: '11', open: 'yes', q: 'a', status: 'gone' }, spec)
  assert.deepEqual(bad.values, { page: 1, status: 'active' })
  assert.deepEqual(bad.errors, {
    page: 'This field must be a whole number.',
    price: 'This field must be at most 10.',
    open: 'This field must be true or false.',
    q: 'This field must be at least 2 characters.',
    status: 'This field must be one of: active, draft.',
  })
  assert.equal(parseSearch({ q: 'abcde' }, spec).errors.q, 'This field must be at most 4 characters.')
  assert.equal(parseSearch({ price: '' }, spec).errors.price, 'This field must be a number.')
  // A repeated single value: the last one wins.
  assert.equal(parseSearch({ page: ['2', '5'] }, spec).values.page, 5)
})

test('parse: lists drop bad items, and fall back when none are left', () => {
  const spec = { ids: 'integer[]', tags: { type: 'string[]', default: ['new'] } }
  assert.deepEqual(parseSearch({ ids: ['1', 'x', '3'] }, spec), { values: { ids: [1, 3], tags: ['new'] }, errors: { ids: 'This field must be a whole number.' } })
  assert.deepEqual(parseSearch({ ids: '7', tags: ['a', 'b'] }, spec).values, { ids: [7], tags: ['a', 'b'] })
  const empty = parseSearch({}, spec).values
  empty.tags.push('changed')
  assert.deepEqual(parseSearch({}, spec).values.tags, ['new'], 'the default list is copied, never shared')
})

test('serialize: defaults and empty lists are left out, booleans become text', () => {
  const spec = { page: { type: 'integer', default: 1 }, tags: { type: 'string[]', default: ['a'] }, ids: 'integer[]', open: 'boolean' }
  assert.deepEqual(serializeSearch({ page: 1, tags: ['a'], ids: [], open: true, extra: 'x', gone: null }, spec), { open: 'true', extra: 'x' })
  assert.deepEqual(serializeSearch({ page: 2, tags: ['a', 'b'], ids: [3] }, spec), { page: 2, tags: ['a', 'b'], ids: [3] })
  // Round trip.
  const { rules } = normalizeSearchRules(spec)
  const values = { page: 4, tags: ['x'], ids: [1, 2], open: false }
  const text = Object.fromEntries(Object.entries(serializeSearch(values, rules)).map(([k, v]) => [k, Array.isArray(v) ? v.map(String) : String(v)]))
  assert.deepEqual(parseSearch(text, rules).values, values)
})
