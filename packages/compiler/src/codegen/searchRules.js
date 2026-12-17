// A page's `search` section: its rules checked and normalized
// (@tylix/router's normalizeSearchRules), and their TypeScript type for
// the type check and the generated route types.
import { normalizeSearchRules } from '@tylix/router/search'

// The section's entries -> { key: rule } as written, or null without one.
export function pageSearchSpec(pageNode) {
  const entries = pageNode?.search ?? []
  if (entries.length === 0) return null
  const spec = {}
  for (const entry of entries) spec[entry.name] = entry.rule
  return spec
}

// Normalized rules, or null without a section. A rule that breaks
// (an unknown type, a default outside its own min) is a compile error
// naming its line.
export function pageSearchRules(pageNode, className = 'Page') {
  const entries = pageNode?.search ?? []
  if (entries.length === 0) return null
  const lines = new Map()
  for (const entry of entries) {
    if (lines.has(entry.name)) throw new Error(`${className}: search ${entry.name} (line ${entry.line}) is declared twice`)
    lines.set(entry.name, entry.line)
  }
  const { rules, problems } = normalizeSearchRules(pageSearchSpec(pageNode))
  if (problems.length) {
    const p = problems[0]
    throw new Error(`${className}: ${p.message} (line ${lines.get(p.key) ?? entries[0].line})`)
  }
  return rules
}

const IDENT = /^[A-Za-z_$][\w$]*$/
const key = (name) => (IDENT.test(name) ? name : JSON.stringify(name))

// One normalized rule -> its TypeScript type.
export function searchRuleType(rule) {
  const base = rule.oneOf
    ? rule.oneOf.map((v) => JSON.stringify(v)).join(' | ')
    : rule.type === 'integer' || rule.type === 'number'
      ? 'number'
      : rule.type
  return rule.array ? (rule.oneOf && rule.oneOf.length > 1 ? `(${base})[]` : `${base}[]`) : base
}

// Normalized rules -> the type of the values the router gives: keys with
// a default, and lists, are always there.
export function searchValuesType(rules) {
  const entries = Object.entries(rules ?? {})
  if (!entries.length) return '{}'
  return `{ ${entries.map(([name, rule]) => `${key(name)}${rule.default !== undefined || rule.array ? '' : '?'}: ${searchRuleType(rule)}`).join('; ')} }`
}
