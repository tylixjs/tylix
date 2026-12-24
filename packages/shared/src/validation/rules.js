// Validation rules. A rule is a function (value, { data, field }) that
// returns an error message, or null when the value passes. It may return a
// Promise (see unique()), which validateAsync() waits for.
//
// Rules other than required() pass when the value is missing (undefined or
// null), so a field without required() is optional. validate() also skips
// an optional field's rules when it is an empty string.
//
// Plain rules are used as-is: [required, isString]. Rules that need a
// setting are factories: [minLength(8), oneOf(['draft', 'published'])].
// Every factory takes an optional custom message as its last argument;
// withMessage(rule, '...') does the same for plain rules.
//
// This module has no Node imports, so the same rules run in the browser
// (import from '@tylix/shared/validation').

const missing = (value) => value === undefined || value === null

// Gives a rule a name (for messages and debugging) and returns it. A
// factory's rule also keeps its value and its own message (describeRules
// reads them, so a backend can tell a .tyx form its rules).
function named(name, rule, value, message) {
  Object.defineProperty(rule, 'ruleName', { value: name })
  if (value !== undefined) Object.defineProperty(rule, 'ruleValue', { value })
  if (message !== undefined) Object.defineProperty(rule, 'ruleMessage', { value: message })
  return rule
}

const lengthOf = (value) => (typeof value === 'string' || Array.isArray(value) ? value.length : null)

export const required = named('required', (value) => {
  if (missing(value) || value === '' || (Array.isArray(value) && value.length === 0)) {
    return 'This field is required.'
  }
  return null
})

// Marks a field that may be null: when it is, its other rules are skipped
// and null is kept in the validated data.
export const nullable = named('nullable', () => null)
nullable.nullable = true

export const isString = named('isString', (value) =>
  missing(value) || typeof value === 'string' ? null : 'This field must be a string.',
)

export const isBoolean = named('isBoolean', (value) =>
  missing(value) || typeof value === 'boolean' ? null : 'This field must be true or false.',
)

export const isInteger = named('isInteger', (value) =>
  missing(value) || Number.isInteger(value) ? null : 'This field must be a whole number.',
)

export const isNumber = named('isNumber', (value) =>
  missing(value) || (typeof value === 'number' && Number.isFinite(value)) ? null : 'This field must be a number.',
)

export const isArray = named('isArray', (value) =>
  missing(value) || Array.isArray(value) ? null : 'This field must be a list.',
)

// name@host with a dot inside the host. Up to the host's first dot there is
// one way to read it: with [^\s@]+\.[^\s@]+, every dot of a long row of them
// is tried in turn, which takes minutes.
const EMAIL = /^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/

export const isEmail = named('isEmail', (value) => {
  if (missing(value)) return null
  return typeof value === 'string' && EMAIL.test(value) ? null : 'This field must be a valid email address.'
})

export const isUrl = named('isUrl', (value) => {
  if (missing(value)) return null
  if (typeof value === 'string') {
    try {
      const url = new URL(value)
      if (url.protocol === 'http:' || url.protocol === 'https:') return null
    } catch {
      // not a URL
    }
  }
  return 'This field must be a valid http(s) URL.'
})

// A date or date-time string (2026-11-13, 2026-11-13T09:30:00Z) or a Date.
const ISO_DATE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/

// Date.parse rolls a day past the month's end over (2026-02-30 is March 2),
// so the day is checked against the calendar too.
function realDay(text) {
  const [year, month, day] = [Number(text.slice(0, 4)), Number(text.slice(5, 7)), Number(text.slice(8, 10))]
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
  return day >= 1 && day <= days
}

export const isDate = named('isDate', (value) => {
  if (missing(value)) return null
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'This field must be a valid date.' : null
  if (typeof value === 'string' && ISO_DATE.test(value) && !Number.isNaN(Date.parse(value)) && realDay(value)) return null
  return 'This field must be a valid date (YYYY-MM-DD).'
})

// Characters for strings, items for lists.
export function minLength(n, message) {
  return named('minLength', (value) => {
    const length = lengthOf(value)
    if (length === null || length >= n) return null
    return message ?? (Array.isArray(value) ? `Choose at least ${n}.` : `This field must be at least ${n} characters.`)
  }, n, message)
}

export function maxLength(n, message) {
  return named('maxLength', (value) => {
    const length = lengthOf(value)
    if (length === null || length <= n) return null
    return message ?? (Array.isArray(value) ? `Choose at most ${n}.` : `This field must be at most ${n} characters.`)
  }, n, message)
}

export function min(n, message) {
  return named('min', (value) =>
    typeof value !== 'number' || value >= n ? null : (message ?? `This field must be at least ${n}.`),
  n, message)
}

export function max(n, message) {
  return named('max', (value) =>
    typeof value !== 'number' || value <= n ? null : (message ?? `This field must be at most ${n}.`),
  n, message)
}

export function oneOf(values, message) {
  const allowed = [...values]
  return named('oneOf', (value) =>
    missing(value) || allowed.includes(value) ? null : (message ?? `This field must be one of: ${allowed.join(', ')}.`),
  allowed, message)
}

export function matches(pattern, message) {
  if (!(pattern instanceof RegExp)) throw new TypeError('matches(pattern) needs a regular expression.')
  const text = message ?? 'This field has an invalid format.'
  return named('matches', (value) => {
    if (missing(value)) return null
    pattern.lastIndex = 0 // a /g pattern keeps state between tests
    return typeof value === 'string' && pattern.test(value) ? null : text
  }, pattern, message)
}

// The value must equal another field, by default <field>_confirmation:
//   password: [required, minLength(8), confirmed()]
export function confirmed(otherField, message) {
  const text = message ?? 'The confirmation does not match.'
  return named('confirmed', (value, context = {}) => {
    if (missing(value)) return null
    const other = otherField ?? `${context.field}_confirmation`
    return context.data?.[other] === value ? null : text
  }, otherField ?? undefined, message)
}

// No other row may have this value. Takes a model with where(), e.g. User:
//   email: [required, isEmail, unique(User)]
//   email: [unique(User, 'email', { ignore: (data) => data.id })]   on update
// Asynchronous: use validateAsync().
export function unique(Model, column, { ignore, message = 'This value is already taken.' } = {}) {
  if (typeof Model?.where !== 'function') throw new TypeError('unique(Model) needs a model class, e.g. unique(User).')
  const rule = named('unique', async (value, context = {}) => {
    if (missing(value) || value === '') return null
    let query = Model.where(column ?? context.field, value)
    const ignoreId = typeof ignore === 'function' ? ignore(context.data ?? {}) : ignore
    if (ignoreId !== undefined && ignoreId !== null) query = query.where('id', '!=', ignoreId)
    return (await query.first()) ? message : null
  })
  Object.defineProperty(rule, 'serverOnly', { value: true })
  return rule
}

// Replaces a rule's message: withMessage(required, 'Tell us your name.').
export function withMessage(rule, message) {
  const wrapped = (value, context) => {
    const result = rule(value, context)
    if (result && typeof result.then === 'function') return result.then((error) => (error ? message : null))
    return result ? message : null
  }
  if (rule.nullable) wrapped.nullable = true
  if (rule.serverOnly) wrapped.serverOnly = true
  return named(rule.ruleName ?? 'custom', wrapped, rule.ruleValue, message)
}

// Tagged so validate() can say "call it" when one is used uncalled:
// [minLength] instead of [minLength(8)].
for (const factory of [minLength, maxLength, min, max, oneOf, matches, confirmed, unique, withMessage]) {
  Object.defineProperty(factory, 'isRuleFactory', { value: true })
}
