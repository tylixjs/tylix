// Search rules: what a page's query string holds, as plain data (the CLI
// reads it without running the page, for the generated types and
// `tylix check`). A page exports them next to its component:
//
//   export const search = {
//     page: { type: 'integer', default: 1, min: 1 },
//     status: { type: 'string', oneOf: ['active', 'draft'], default: 'active' },
//     tags: 'string[]',          // ?tags=a&tags=b
//     q: 'string',
//   }
//
// A rule is a type name ('string', 'integer', 'number', 'boolean', each
// with "[]" for a list), a list of allowed strings (['active', 'draft']),
// or { type, default, min, max, minLength, maxLength, oneOf }. The checks
// and their messages are @tylix/shared/validation's (isInteger, min,
// oneOf, ...; searchSchema() there gives the same rules as a schema), so
// an API route can check a query the same way. No imports: this file runs
// in the browser and on every server.

const TYPES = new Set(['string', 'integer', 'number', 'boolean'])
const KEYS = new Set(['type', 'default', 'min', 'max', 'minLength', 'maxLength', 'oneOf'])

// The messages of @tylix/shared/validation's rules, word for word.
const MESSAGES = {
  string: 'This field must be a string.',
  integer: 'This field must be a whole number.',
  number: 'This field must be a number.',
  boolean: 'This field must be true or false.',
  min: (n) => `This field must be at least ${n}.`,
  max: (n) => `This field must be at most ${n}.`,
  minLength: (n) => `This field must be at least ${n} characters.`,
  maxLength: (n) => `This field must be at most ${n} characters.`,
  oneOf: (values) => `This field must be one of: ${values.join(', ')}.`,
}

// { key: rule } -> { rules: { key: { type, array, default, ... } }, problems: [{ key, message }] }
export function normalizeSearchRules(spec) {
  const rules = {}
  const problems = []
  if (spec === undefined || spec === null) return { rules, problems }
  if (typeof spec !== 'object' || Array.isArray(spec)) {
    problems.push({ key: null, message: '`search` must be an object: { name: rule }' })
    return { rules, problems }
  }
  for (const [key, raw] of Object.entries(spec)) {
    const fail = (message) => problems.push({ key, message: `search.${key}: ${message}` })
    let rule
    if (typeof raw === 'string') rule = { type: raw }
    else if (Array.isArray(raw)) rule = { type: 'string', oneOf: raw }
    else if (raw && typeof raw === 'object') rule = { ...raw }
    else {
      fail('a rule is a type name, a list of allowed values, or { type, default, ... }')
      continue
    }
    for (const name of Object.keys(rule)) if (!KEYS.has(name)) fail(`unknown setting "${name}" (use ${[...KEYS].join(', ')})`)
    let type = typeof rule.type === 'string' ? rule.type : 'string'
    const array = type.endsWith('[]')
    if (array) type = type.slice(0, -2)
    if (!TYPES.has(type)) {
      fail(`unknown type "${rule.type}" (use string, integer, number or boolean, each with "[]" for a list)`)
      continue
    }
    const out = { type, array }
    for (const name of ['min', 'max', 'minLength', 'maxLength']) {
      if (rule[name] === undefined) continue
      if (typeof rule[name] !== 'number' || !Number.isFinite(rule[name])) fail(`${name} must be a number`)
      else out[name] = rule[name]
    }
    if (rule.oneOf !== undefined) {
      if (!Array.isArray(rule.oneOf) || rule.oneOf.length === 0) fail('oneOf must be a list of allowed values')
      else out.oneOf = rule.oneOf
    }
    if (rule.default !== undefined) {
      const values = array ? (Array.isArray(rule.default) ? rule.default : null) : [rule.default]
      if (!values) fail('the default of a list is a list')
      else {
        const bad = values.map((v) => checkValue(v, out)).find(Boolean)
        if (bad) fail(`the default ${JSON.stringify(rule.default)} breaks the rule: ${bad}`)
        else out.default = rule.default
      }
    }
    rules[key] = out
  }
  return { rules, problems }
}

// A typed value against its rule: an error message, or null.
function checkValue(value, rule) {
  if (rule.type === 'string' && typeof value !== 'string') return MESSAGES.string
  if (rule.type === 'integer' && !Number.isInteger(value)) return MESSAGES.integer
  if (rule.type === 'number' && !(typeof value === 'number' && Number.isFinite(value))) return MESSAGES.number
  if (rule.type === 'boolean' && typeof value !== 'boolean') return MESSAGES.boolean
  if (typeof value === 'number') {
    if (rule.min !== undefined && value < rule.min) return MESSAGES.min(rule.min)
    if (rule.max !== undefined && value > rule.max) return MESSAGES.max(rule.max)
  }
  if (typeof value === 'string') {
    if (rule.minLength !== undefined && value.length < rule.minLength) return MESSAGES.minLength(rule.minLength)
    if (rule.maxLength !== undefined && value.length > rule.maxLength) return MESSAGES.maxLength(rule.maxLength)
  }
  if (rule.oneOf && !rule.oneOf.includes(value)) return MESSAGES.oneOf(rule.oneOf)
  return null
}

// One query-string value -> { value } or { error }.
function coerce(text, rule) {
  let value = text
  if (rule.type === 'integer') {
    if (!/^-?\d+$/.test(text)) return { error: MESSAGES.integer }
    value = Number(text)
  } else if (rule.type === 'number') {
    value = text.trim() === '' ? NaN : Number(text)
    if (!Number.isFinite(value)) return { error: MESSAGES.number }
  } else if (rule.type === 'boolean') {
    if (text === 'true' || text === '1') value = true
    else if (text === 'false' || text === '0') value = false
    else return { error: MESSAGES.boolean }
  }
  const error = checkValue(value, rule)
  return error ? { error } : { value }
}

const plain = (rules) => (rules && Object.values(rules).every((r) => r && typeof r.type === 'string' && typeof r.array === 'boolean') ? rules : normalizeSearchRules(rules).rules)

// A parsed query ({ key: string | string[] }, parseQuery's) -> { values,
// errors }. Keys with a rule are typed: a missing one takes its default
// (a list: [] without one), a bad one too, with the message in errors.
// Keys without a rule stay as they came.
export function parseSearch(query, spec) {
  const rules = plain(spec)
  const values = {}
  const errors = {}
  for (const [key, raw] of Object.entries(query ?? {})) if (!(key in rules)) values[key] = raw
  for (const [key, rule] of Object.entries(rules)) {
    const raw = query?.[key]
    const texts = raw === undefined || raw === null ? [] : Array.isArray(raw) ? raw : [raw]
    if (rule.array) {
      const items = []
      for (const text of texts) {
        const out = coerce(String(text), rule)
        if ('error' in out) errors[key] ??= out.error
        else items.push(out.value)
      }
      // Bad items are dropped; with none left, the default (or []).
      values[key] = items.length ? items : (rule.default ?? []).slice()
      continue
    }
    if (texts.length === 0) {
      if (rule.default !== undefined) values[key] = rule.default
      continue
    }
    const out = coerce(String(texts[texts.length - 1]), rule)
    if ('error' in out) {
      errors[key] = out.error
      if (rule.default !== undefined) values[key] = rule.default
    } else values[key] = out.value
  }
  return { values, errors }
}

const same = (a, b) => (Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((v, i) => v === b[i]) : a === b)

// Typed values -> what goes in the query string (stringifyQuery's input):
// values equal to their default, and empty lists, are left out.
export function serializeSearch(values, spec) {
  const rules = plain(spec)
  const out = {}
  for (const [key, value] of Object.entries(values ?? {})) {
    if (value === undefined || value === null) continue
    const rule = rules[key]
    if (rule) {
      if (rule.default !== undefined && same(value, rule.default)) continue
      if (rule.array && Array.isArray(value) && value.length === 0) continue
    }
    out[key] = Array.isArray(value) ? value.map((v) => (typeof v === 'boolean' ? String(v) : v)) : typeof value === 'boolean' ? String(value) : value
  }
  return out
}
