import type { RuleFn } from './rules.js'

/** One rule as JSON (contract/describe, a route's `validation`). */
export interface DescribedRule {
  rule: string
  value?: unknown
  flags?: string
  message?: string
}

export interface DescribedField {
  field: string
  rules: DescribedRule[]
}

/** A schema's rules as JSON, leaving out what runs only on the server (unique(), your own functions). */
export function describeRules(schema: Record<string, RuleFn[]>): DescribedField[]
