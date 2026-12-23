// `form` sections: each becomes a form object (formOf in
// runtime/reactive.js), made in the constructor and read through a
// getter, with its rules written as calls into @tylix/shared/validation.
import { generateExpression } from './generateExpression.js'

// The rules of @tylix/shared/validation that run in the browser.
export const PLAIN_RULES = ['required', 'nullable', 'isString', 'isBoolean', 'isInteger', 'isNumber', 'isArray', 'isEmail', 'isUrl', 'isDate']
export const RULE_FACTORIES = ['minLength', 'maxLength', 'min', 'max', 'oneOf', 'matches', 'confirmed']

// What a form object has besides its fields (formOf): a field can't use
// these names.
export const FORM_MEMBERS = ['errors', 'valid', 'values', 'submitting', 'submitted', 'error', 'dirty', 'touched', 'submit', 'reset', 'validate', 'setErrors']

const RULE_LIST = `${PLAIN_RULES.join(', ')}, or with a value: ${RULE_FACTORIES.map((r) => `${r}(…)`).join(', ')}`

// The starting value of a field without one: by its type.
function defaultValue(typeAnnotation) {
  const type = (typeAnnotation ?? '').trim()
  if (type === 'boolean') return 'false'
  if (type === 'number' || /\bnull\b/.test(type)) return 'null'
  if (/\[\]$/.test(type) || /^(Array|ReadonlyArray)</.test(type) || /^array\b/.test(type)) return '[]'
  return '""'
}

function ruleSource(rule, form, field, fieldNames) {
  const where = `form ${form}, ${field.name} (line ${field.line})`
  if (rule.type === 'Identifier') {
    if (PLAIN_RULES.includes(rule.name)) return `__r.${rule.name}`
    if (RULE_FACTORIES.includes(rule.name)) {
      if (rule.name === 'confirmed') return confirmedRule([], where, field, fieldNames)
      throw new Error(`${where}: ${rule.name} needs a value, like ${rule.name}(8)`)
    }
    throw unknownRule(rule.name, where)
  }
  if (rule.type === 'CallExpression' && rule.callee.type === 'Identifier') {
    const name = rule.callee.name
    const args = rule.args.map((a) => generateExpression(a))
    if (PLAIN_RULES.includes(name)) {
      // required("Tell us your name."): the rule with its own message.
      if (args.length !== 1) throw new Error(`${where}: ${name} takes no value; ${name}("message") gives it your own message`)
      return `__r.withMessage(__r.${name}, ${args[0]})`
    }
    if (RULE_FACTORIES.includes(name)) {
      if (name === 'confirmed') return confirmedRule(rule.args, where, field, fieldNames, args)
      if (args.length === 0) throw new Error(`${where}: ${name} needs a value, like ${name}(8)`)
      return `__r.${name}(${args.join(', ')})`
    }
    throw unknownRule(name, where)
  }
  throw new Error(`${where}: a rule is a name like isEmail or a call like minLength(8): ${RULE_LIST}`)
}

// confirmed() compares with another field of the form (by default
// <field>_confirmation), which must exist.
function confirmedRule(argNodes, where, field, fieldNames, args = []) {
  const other = argNodes.length && argNodes[0].type === 'Literal' && typeof argNodes[0].value === 'string' ? argNodes[0].value : argNodes.length ? null : `${field.name}_confirmation`
  if (other !== null && !fieldNames.includes(other)) {
    throw new Error(`${where}: confirmed compares with the field "${other}", which this form doesn't have`)
  }
  return `__r.confirmed(${args.join(', ')})`
}

function unknownRule(name, where) {
  if (name === 'unique') return new Error(`${where}: unique needs the database, so it runs on the server only; its 422 shows on the field like the form's own errors`)
  return new Error(`${where}: unknown rule "${name}". Rules: ${RULE_LIST}`)
}

// The constructor line and the getters of a page's forms.
export function generateForms(pageNode, className) {
  const forms = pageNode.forms ?? []
  if (forms.length === 0) return { init: '', getters: '' }
  const entries = forms.map((form) => {
    const names = form.fields.map((f) => f.name)
    const seen = new Set()
    for (const field of form.fields) {
      if (FORM_MEMBERS.includes(field.name)) {
        throw new Error(`${className}: form ${form.name} (line ${field.line}): a field can't be called "${field.name}", which the form uses for ${field.name === 'errors' ? 'its messages' : 'itself'}`)
      }
      if (seen.has(field.name)) throw new Error(`${className}: form ${form.name}: "${field.name}" is declared twice`)
      seen.add(field.name)
    }
    if (form.fields.length === 0) throw new Error(`${className}: form ${form.name} (line ${form.line}) has no fields`)
    const fields = form.fields.map((field) => {
      const value = field.value ? generateExpression(field.value) : defaultValue(field.typeAnnotation)
      const rules = field.rules.map((rule) => ruleSource(rule, form.name, field, names))
      return `${JSON.stringify(field.name)}: { value: () => (${value}), rules: (__r) => [${rules.join(', ')}] }`
    })
    // `form x from POST /api/x`: submit() sends to that route.
    const route = form.from ? `, undefined, undefined, ${JSON.stringify({ method: form.from.method, path: form.from.path })}` : ''
    return `      ${form.name}: formOf(this, ${JSON.stringify(form.name)}, { ${fields.join(', ')} }${route}),`
  })
  const init = `    this.__forms = {\n${entries.join('\n')}\n    };\n`
  const getters = forms.map((form) => `  get ${form.name}() {\n    return this.__forms.${form.name};\n  }`).join('\n\n')
  return { init, getters }
}
