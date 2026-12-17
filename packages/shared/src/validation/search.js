// A page's search rules (the router's `export const search`, see
// @tylix/router's search.js) as a validate() schema, so the same rules
// check typed values anywhere else, an API body for one:
//
//   const rules = { page: { type: 'integer', min: 1 }, status: ['active', 'draft'] }
//   validate({ page: 0 }, searchSchema(rules)).errors  // { page: ['This field must be at least 1.'] }
//
// The values are typed (numbers, booleans, lists), as the router hands
// them to a page; text from a query string is the router's job
// (parseSearch). A key's default makes no rule here: an absent value is
// simply not checked. The router's messages are these rules', word for
// word (a test in @tylix/router keeps them in step).
import { isArray, isBoolean, isInteger, isNumber, isString, max, maxLength, min, minLength, oneOf } from './rules.js'

const TYPES = { string: isString, integer: isInteger, number: isNumber, boolean: isBoolean }

// Every item of a list against `rules`: the first message, or null.
function each(rules) {
  const rule = (value, context) => {
    if (!Array.isArray(value)) return null
    for (const item of value) {
      for (const check of rules) {
        const error = check(item, context)
        if (error) return error
      }
    }
    return null
  }
  Object.defineProperty(rule, 'ruleName', { value: 'each' })
  return rule
}

export function searchSchema(spec) {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) throw new TypeError('searchSchema(rules) needs an object: { name: rule }')
  const schema = {}
  for (const [key, raw] of Object.entries(spec)) {
    const rule = typeof raw === 'string' ? { type: raw } : Array.isArray(raw) ? { type: 'string', oneOf: raw } : { ...raw }
    let type = typeof rule.type === 'string' ? rule.type : 'string'
    const list = type.endsWith('[]')
    if (list) type = type.slice(0, -2)
    if (!TYPES[type]) throw new TypeError(`searchSchema(): search.${key} has an unknown type "${rule.type}" (use string, integer, number or boolean, each with "[]" for a list)`)
    // Strings: length; numbers: size (the router's order).
    const checks = [TYPES[type]]
    if (rule.min !== undefined) checks.push(min(rule.min))
    if (rule.max !== undefined) checks.push(max(rule.max))
    if (rule.minLength !== undefined) checks.push(stringOnly(minLength(rule.minLength)))
    if (rule.maxLength !== undefined) checks.push(stringOnly(maxLength(rule.maxLength)))
    if (rule.oneOf !== undefined) checks.push(oneOf(rule.oneOf))
    schema[key] = list ? [isArray, each(checks)] : checks
  }
  return schema
}

// minLength/maxLength count list items too; a search rule's are for text.
function stringOnly(rule) {
  const wrapped = (value, context) => (typeof value === 'string' ? rule(value, context) : null)
  for (const name of ['ruleName', 'ruleValue']) if (name in rule) Object.defineProperty(wrapped, name, { value: rule[name] })
  return wrapped
}
