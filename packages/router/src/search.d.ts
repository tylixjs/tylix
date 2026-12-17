// Search rules: what a page's query string holds (./search.js).

export type SearchType = 'string' | 'integer' | 'number' | 'boolean'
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
export type SearchRules = Record<string, SearchRule>

export interface NormalizedSearchRule {
  type: SearchType
  array: boolean
  default?: unknown
  min?: number
  max?: number
  minLength?: number
  maxLength?: number
  oneOf?: readonly unknown[]
}

type Base<T> = T extends 'integer' | 'number' ? number : T extends 'boolean' ? boolean : string
type One<R> = R extends readonly (infer V)[]
  ? V
  : R extends `${infer T}[]`
    ? Base<T>[]
    : R extends SearchType
      ? Base<R>
      : R extends { oneOf: readonly (infer V)[]; type?: infer T }
        ? T extends `${string}[]` ? V[] : V
        : R extends { type: infer T }
          ? T extends `${infer B}[]` ? Base<B>[] : Base<T>
          : string
type HasDefault<R> = R extends { default: unknown } ? true : R extends `${string}[]` | { type: `${string}[]` } ? true : false

/** The typed values of a page's search: `InferSearch<typeof search>` (write the rules `as const` for literal types). */
export type InferSearch<S> = { [K in keyof S as HasDefault<S[K]> extends true ? K : never]: One<S[K]> } & {
  [K in keyof S as HasDefault<S[K]> extends true ? never : K]?: One<S[K]>
}

export function normalizeSearchRules(spec: unknown): { rules: Record<string, NormalizedSearchRule>; problems: { key: string | null; message: string }[] }
export function parseSearch(query: Record<string, string | string[]> | null | undefined, rules: SearchRules | Record<string, NormalizedSearchRule> | null | undefined): { values: Record<string, unknown>; errors: Record<string, string> }
export function serializeSearch(values: Record<string, unknown>, rules: SearchRules | Record<string, NormalizedSearchRule> | null | undefined): Record<string, unknown>
