// Writes contract/validation/vectors.json: what `@tylix/shared/validation`
// answers for a set of schemas and inputs. Every other backend checks its
// own validation against the file in its unit tests (Rust:
// crates/tylix/tests/validation_vectors.rs), so a form shows the same
// errors whichever backend checks it (docs/roadmap/BACKENDS.md §5.2).
//
//   node scripts/validation-vectors.mjs          rewrite the file
//   node scripts/validation-vectors.mjs --check  fail if the JS rules no longer
//                                                give the committed answers
//
// A rule in the file is { "rule": name, "arg"?: value, "message"?: text }:
//   required nullable isString isBoolean isInteger isNumber isArray isEmail
//   isUrl isDate                                  (no arg)
//   minLength maxLength min max                   arg: a number
//   oneOf                                         arg: a list of values
//   matches                                       arg: a pattern (no flags)
//   confirmed                                     arg: the other field, or absent
// `message` replaces the rule's own (the factories' last argument,
// withMessage() for plain rules). unique() needs a database and is covered
// by contract/http instead.

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as rules from '../packages/shared/src/validation/rules.js'
import { validate } from '../packages/shared/src/validation/validate.js'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const out = path.join(root, 'contract', 'validation', 'vectors.json')

const PLAIN = ['required', 'nullable', 'isString', 'isBoolean', 'isInteger', 'isNumber', 'isArray', 'isEmail', 'isUrl', 'isDate']

// The JS rule for one entry of the file.
export function toRule(spec) {
  const { rule, arg, message } = spec
  if (PLAIN.includes(rule)) return message === undefined ? rules[rule] : rules.withMessage(rules[rule], message)
  switch (rule) {
    case 'minLength':
    case 'maxLength':
    case 'min':
    case 'max':
    case 'oneOf':
      return rules[rule](arg, message)
    case 'matches':
      return rules.matches(new RegExp(arg), message)
    case 'confirmed':
      return rules.confirmed(arg ?? undefined, message)
    default:
      throw new Error(`Unknown rule ${rule}`)
  }
}

const r = (rule, arg, message) => ({ rule, ...(arg !== undefined ? { arg } : {}), ...(message !== undefined ? { message } : {}) })

// Values every single-rule schema is tried with.
const VALUES = [
  undefined, null, '', ' ', 'a', 'abc', 'abcdef', 'héllo', '😀😀', '12', 'true',
  0, 1, -1, 2.5, 3, 10, 255, 1e21, true, false, [], ['x'], ['x', 'y', 'z'], {}, { a: 1 },
  'ada@example.com', 'ada@example', 'ada @example.com', 'a@b.c', '@b.co',
  'https://tylix.dev/x?y=1', 'http://localhost:3000', 'ftp://tylix.dev', 'tylix.dev', 'https://',
  '2026-12-08', '2026-02-29', '2028-02-29', '2026-02-30', '2026-13-01', '2026-12-08T09:30', '2026-12-08T09:30:00Z',
  '2026-12-08 09:30:00.123+01:00', '2026-12-08T25:00', '2026-12-08T09:60', '08/12/2026', 'draft', 'Draft',
  '2026-04-31', '1900-02-29', '2000-02-29', '2026-00-10', '2026-01-00', '0000-01-01', '9999-12-31',
  '2026-12-08T24:00', '2026-12-08T24:00:00', '2026-12-08T24:01', '2026-12-08T23:59:59', '2026-12-08T23:59:60',
  '2026-12-08T09:30:00.123456', '2026-12-08T09:30+23:59', '2026-12-08T09:30+24:00', '2026-12-08T09:30+01:60',
  '2026-12-08T09:30+0100', '2026-12-08T24:00:00.000', '2026-12-08T24:00:00.5', '2026-12-08T24:00Z',
]

// Single rules, optional and required.
const SINGLE = [
  r('required'), r('nullable'), r('isString'), r('isBoolean'), r('isInteger'), r('isNumber'), r('isArray'),
  r('isEmail'), r('isUrl'), r('isDate'),
  r('minLength', 3), r('maxLength', 3), r('minLength', 2.5), r('min', 3), r('max', 3), r('min', 2.5), r('max', -1),
  r('oneOf', ['draft', 'published']), r('oneOf', [1, 2, 3]), r('oneOf', [true, 'yes', 0]),
  r('matches', '^[a-z]+$'), r('matches', '^\\d{2,3}$'),
]

function cases() {
  const list = []
  const add = (schema, input) => {
    const result = validate(input, Object.fromEntries(Object.entries(schema).map(([f, specs]) => [f, specs.map(toRule)])))
    list.push({ schema, input, ...(result.valid ? { data: result.data } : { errors: result.errors }) })
  }
  for (const spec of SINGLE) {
    for (const value of VALUES) {
      const input = value === undefined ? {} : { f: value }
      add({ f: [spec] }, input)
      if (spec.rule !== 'required') add({ f: [r('required'), spec] }, input)
    }
  }
  // Custom messages, for factories and plain rules alike.
  add({ f: [r('required', undefined, 'Tell us your name.')] }, {})
  add({ f: [r('isEmail', undefined, 'Not an email.')] }, { f: 'x' })
  add({ f: [r('minLength', 8, 'Too short.')] }, { f: 'abc' })
  add({ f: [r('max', 10, 'Too many.')] }, { f: 11 })
  add({ f: [r('oneOf', ['a'], 'Pick a.')] }, { f: 'b' })
  add({ f: [r('matches', '^x$', 'Only x.')] }, { f: 'y' })
  add({ f: [r('confirmed', undefined, 'Type it twice.')] }, { f: 'a', f_confirmation: 'b' })
  // Lists: "Choose at least/most".
  add({ tags: [r('minLength', 2)] }, { tags: ['a'] })
  add({ tags: [r('maxLength', 1)] }, { tags: ['a', 'b'] })
  // confirmed(): default and named field, missing, equal, unequal, nested.
  for (const input of [{ password: 'secret' }, { password: 'secret', password_confirmation: 'secret' }, { password: 'secret', password_confirmation: 'other' }, { password: 'secret', password_confirmation: null }]) {
    add({ password: [r('required'), r('confirmed')] }, input)
  }
  add({ email: [r('confirmed', 'repeat')] }, { email: 'a@b.co', repeat: 'a@b.co' })
  add({ email: [r('confirmed', 'repeat')] }, { email: 'a@b.co', repeat: 'x' })
  add({ 'user.pw': [r('confirmed')] }, { user: { pw: 'a' }, 'user.pw_confirmation': 'a' })
  add({ 'user.pw': [r('confirmed')] }, { user: { pw: 'a', pw_confirmation: 'a' } })
  // The first failing rule wins; other fields are still checked.
  add({ title: [r('required'), r('isString'), r('maxLength', 3)], count: [r('isInteger'), r('min', 1)] }, { title: 12345, count: 0 })
  add({ title: [r('required'), r('isString'), r('maxLength', 3)], count: [r('isInteger'), r('min', 1)] }, { title: 'abcd', count: 1.5 })
  // nullable: null is kept and skips the rules; other values are checked.
  add({ note: [r('nullable'), r('isString'), r('minLength', 2)] }, { note: null })
  add({ note: [r('nullable'), r('isString'), r('minLength', 2)] }, { note: 'a' })
  add({ note: [r('required'), r('nullable'), r('isString')] }, { note: null })
  // Only declared fields come back; absent optional fields are left out,
  // empty strings and nulls given for optional fields are kept.
  add({ name: [r('isString')], age: [r('isInteger')] }, { name: 'Ada', admin: true, age: 36 })
  add({ name: [r('isString')], age: [r('isInteger')] }, { admin: true })
  add({ name: [r('isString')], age: [r('isInteger')] }, { name: '', age: null })
  // Nested fields by dot path, written back nested.
  add({ 'address.city': [r('required'), r('isString')], 'address.zip': [r('matches', '^\\d{5}$')] }, { address: { city: 'Paris', zip: '75001', extra: 1 } })
  add({ 'address.city': [r('required'), r('isString')], 'address.zip': [r('matches', '^\\d{5}$')] }, { address: { zip: '7500' } })
  add({ 'address.city': [r('required')] }, { address: 'not an object' })
  add({ 'address.city': [r('required')] }, { 'address.city': 'flat key is not a path' })
  // A body that isn't an object.
  add({ f: [r('required')] }, null)
  add({ f: [r('isString')] }, null)
  return list
}

async function generate() {
  return {
    version: 1,
    note: 'Generated by scripts/validation-vectors.mjs from @tylix/shared/validation. Each case: schema (field -> rules), input, then data (valid: the declared fields only) or errors (field -> [first failing message]).',
    cases: cases(),
  }
}

// One case per line: small, and a changed answer shows as one changed line.
function format({ cases, ...head }) {
  const top = JSON.stringify(head, null, 2).replace(/\n}$/, '')
  return `${top},\n  "cases": [\n${cases.map((c) => `    ${JSON.stringify(c)}`).join(',\n')}\n  ]\n}\n`
}

const text = format(await generate())
if (process.argv.includes('--check')) {
  const committed = await fs.readFile(out, 'utf8').catch(() => '')
  if (committed !== text) {
    console.error(`✘ ${path.relative(root, out)} no longer matches what @tylix/shared/validation answers. Run "node scripts/validation-vectors.mjs" if the change is intended (it changes the contract: say so in the commit).`)
    process.exit(1)
  }
  console.log(`✔ ${path.relative(root, out)} matches @tylix/shared/validation`)
} else {
  await fs.mkdir(path.dirname(out), { recursive: true })
  await fs.writeFile(out, text)
  console.log(`Wrote ${path.relative(root, out)}`)
}
