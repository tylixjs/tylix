// A schema's rules as JSON, the form every backend prints for a route's
// body (contract/describe, a route's `validation`), so a .tyx form can be
// built from the route (`form signup from POST /api/signup`):
//
//   [{ "field": "email", "rules": [{ "rule": "required" }, { "rule": "isEmail", "message": "..." }] },
//    { "field": "age", "rules": [{ "rule": "min", "value": 18 }] },
//    { "field": "code", "rules": [{ "rule": "matches", "value": "^[A-Z]{3}$", "flags": "i" }] }]
//
// `message` is there only when the rule has its own. Rules that can only
// run on the server (unique(), your own functions) are left out: the
// server still checks them, and its 422 shows on the field.

const DESCRIBED = new Set([
  'required', 'nullable', 'isString', 'isBoolean', 'isInteger', 'isNumber', 'isArray', 'isEmail', 'isUrl', 'isDate',
  'minLength', 'maxLength', 'min', 'max', 'oneOf', 'matches', 'confirmed',
])

export function describeRules(schema) {
  const fields = []
  for (const [field, rules] of Object.entries(schema ?? {})) {
    const described = []
    for (const rule of Array.isArray(rules) ? rules : []) {
      const name = rule?.ruleName
      if (!DESCRIBED.has(name) || rule.serverOnly) continue
      const entry = { rule: name }
      if (rule.ruleValue instanceof RegExp) {
        entry.value = rule.ruleValue.source
        const flags = rule.ruleValue.flags.replace(/[gy]/g, '')
        if (flags) entry.flags = flags
      } else if (rule.ruleValue !== undefined) {
        entry.value = rule.ruleValue
      }
      if (typeof rule.ruleMessage === 'string') entry.message = rule.ruleMessage
      described.push(entry)
    }
    fields.push({ field, rules: described })
  }
  return fields
}
