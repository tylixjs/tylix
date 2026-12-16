// `form signup from POST /api/signup`: the form's fields and rules come
// from the route's validation, written once in the API. The CLI writes
// every validated route's rules to app/types/api.rules.json (tylix dev,
// tylix routes:types, tylix build) and hands them to the compiler as the
// `routeRules` language option:
//   { version: 1, routes: { "POST /api/signup": [{ field, rules: [{ rule, value?, flags?, message? }] }] } }
// The rules become the form's own fields here, before code generation,
// so the browser checks, the types and the server's 422 all agree.

export const ROUTE_RULES_PATH = 'app/types/api.rules.json'

// The rules the browser runs (codegen/generateForms.js PLAIN_RULES and
// RULE_FACTORIES). A rule the browser can't run (unique, a custom one)
// is left to the server, whose 422 shows on the field.
const PLAIN = new Set(['required', 'nullable', 'isString', 'isBoolean', 'isInteger', 'isNumber', 'isArray', 'isEmail', 'isUrl', 'isDate'])
const WITH_VALUE = new Set(['minLength', 'maxLength', 'min', 'max', 'oneOf', 'matches', 'confirmed'])

// "/api/users/{id}" and "/api/users/:id" are the same route.
export function routeKey(method, path) {
  const clean = path.replace(/\{([A-Za-z_][\w]*)[^}]*\}/g, ':$1').replace(/:[A-Za-z_]\w*/g, ':')
  return `${method.toUpperCase()} ${clean.length > 1 ? clean.replace(/\/+$/, '') : clean}`
}

export function findRouteRules(routeRules, method, path) {
  const routes = routeRules && typeof routeRules === 'object' ? routeRules.routes : null
  if (!routes || typeof routes !== 'object') return null
  const want = routeKey(method, path)
  for (const key of Object.keys(routes)) {
    const space = key.indexOf(' ')
    if (space > 0 && routeKey(key.slice(0, space), key.slice(space + 1)) === want) return routes[key]
  }
  return null
}

const literal = (value) => ({ type: 'Literal', value })
const id = (name) => ({ type: 'Identifier', name })
const call = (name, args) => ({ type: 'CallExpression', callee: id(name), args })

// One described rule as the rule expression a form field would have
// written, or null when the browser can't run it.
function ruleNode(described) {
  const name = described?.rule
  if (typeof name !== 'string') return null
  const message = typeof described.message === 'string' ? [literal(described.message)] : []
  if (PLAIN.has(name)) return message.length ? call(name, message) : id(name)
  if (!WITH_VALUE.has(name)) return null
  const value = described.value
  switch (name) {
    case 'minLength':
    case 'maxLength':
    case 'min':
    case 'max':
      return typeof value === 'number' && Number.isFinite(value) ? call(name, [literal(value), ...message]) : null
    case 'oneOf':
      return Array.isArray(value) ? call(name, [{ type: 'ArrayExpression', elements: value.map(literal) }, ...message]) : null
    case 'matches': {
      if (typeof value !== 'string') return null
      const flags = typeof described.flags === 'string' ? described.flags.replace(/[^dimsuv]/g, '') : ''
      // A Rust or Go pattern JavaScript can't read stays on the server.
      try {
        new RegExp(value, flags)
      } catch {
        return null
      }
      return call(name, [{ type: 'NewExpression', callee: id('RegExp'), args: [literal(value), literal(flags)] }, ...message])
    }
    case 'confirmed':
      // confirmed (the field's <field>_confirmation), confirmed("other"),
      // or with a message and no field: confirmed(undefined, "…").
      if (typeof value === 'string') return call(name, [literal(value), ...message])
      return message.length ? call(name, [id('undefined'), ...message]) : id(name)
  }
  return null
}

// A field's type and starting value from its rules.
function typeOf(rules) {
  const has = (name) => rules.some((r) => r.rule === name)
  if (has('isBoolean')) return 'boolean'
  if (has('isNumber') || has('isInteger')) return 'number | null'
  if (has('isArray')) return 'unknown[]'
  if (has('nullable')) return 'string | null'
  return 'string'
}

// The form node with its route's fields: the route's first, then the
// ones written under the form (a field the route has gets the written
// rules added to its own, and the written type or value instead).
export function expandFormRoute(form, routeRules) {
  const { method, path } = form.from
  const where = `form ${form.name} (line ${form.line})`
  if (!routeRules) {
    throw new Error(
      `${where}: "from ${method} ${path}" reads the route's rules from ${ROUTE_RULES_PATH}, which isn't there yet. ` +
        'Run tylix dev (or tylix routes:types) to write it.',
    )
  }
  const described = findRouteRules(routeRules, method, path)
  if (!described) {
    const others = Object.keys(routeRules.routes ?? {}).filter((key) => routeKey('X', key.slice(key.indexOf(' ') + 1)) === routeKey('X', path))
    const hint = others.length ? ` It has ${others.join(', ')}.` : ''
    throw new Error(
      `${where}: no route ${method} ${path} with rules in ${ROUTE_RULES_PATH}.${hint} ` +
        'Its body needs rules: validated(schema) on Node, Valid<T> on Rust, PostJSON on Go.',
    )
  }
  const fields = []
  const byName = new Map()
  for (const entry of Array.isArray(described) ? described : []) {
    if (!entry || typeof entry.field !== 'string' || !/^[A-Za-z_$][\w$]*$/.test(entry.field)) continue
    const rules = Array.isArray(entry.rules) ? entry.rules : []
    const field = {
      type: 'FormField',
      name: entry.field,
      typeAnnotation: typeOf(rules),
      value: null,
      rules: rules.map(ruleNode).filter(Boolean),
      line: form.line,
      fromRoute: true,
    }
    fields.push(field)
    byName.set(field.name, field)
  }
  // confirmed() compares with another field (by default
  // <field>_confirmation): the route doesn't list it, the form needs it.
  for (const field of [...fields]) {
    for (const rule of field.rules) {
      const name = rule.type === 'Identifier' ? rule.name : rule.callee.name
      if (name !== 'confirmed') continue
      const named = rule.args?.[0]?.type === 'Literal' && typeof rule.args[0].value === 'string' ? rule.args[0].value : `${field.name}_confirmation`
      if (!byName.has(named) && !form.fields.some((f) => f.name === named)) {
        const other = { type: 'FormField', name: named, typeAnnotation: 'string', value: null, rules: [], line: form.line, fromRoute: true }
        fields.push(other)
        byName.set(named, other)
      }
    }
  }
  for (const written of form.fields) {
    const own = byName.get(written.name)
    if (!own || !own.fromRoute) {
      fields.push(written)
      byName.set(written.name, written)
      continue
    }
    own.rules = [...own.rules, ...written.rules]
    if (written.typeAnnotation) own.typeAnnotation = written.typeAnnotation
    if (written.value) own.value = written.value
    own.line = written.line
    own.fromRoute = false
  }
  return { ...form, fields }
}
