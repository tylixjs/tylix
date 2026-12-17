import type { RuleFn } from './rules.js'

export type SearchType = 'string' | 'integer' | 'number' | 'boolean'
/** A search rule, as a page exports it (see @tylix/router). */
export type SearchRule =
  | SearchType
  | `${SearchType}[]`
  | readonly string[]
  | {
      type?: SearchType | `${SearchType}[]`
      default?: unknown
      min?: number
      max?: number
      minLength?: number
      maxLength?: number
      oneOf?: readonly unknown[]
    }

/** A page's search rules as a validate() schema, for typed values (an API body, the router's output). */
export function searchSchema(rules: Record<string, SearchRule>): Record<string, RuleFn[]>
