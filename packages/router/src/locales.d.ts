// Locale-prefixed page routes (contract/router/README.md, "Locale prefixes").

export interface LocalePrefixSettings {
  locales: string[]
  default: string
  mode: 'except-default' | 'all'
}

export declare function localePrefixSettings(
  i18n: { default?: string; locales?: string[]; prefix?: boolean | 'all' } | null | undefined,
  found?: string[] | null,
): LocalePrefixSettings | null
export declare function splitLocale(settings: LocalePrefixSettings | null, rawPath: string): { locale: string; rest: string } | null
export declare function matchLocalized<P>(
  settings: LocalePrefixSettings | null,
  matchPage: (rawPath: string) => P | null | undefined,
  rawPath: string,
  search?: string,
): { page: P; locale: string | null } | { redirect: { status: number; location: string } } | null
export declare function localizePath(settings: LocalePrefixSettings | null, path: string, locale: string): string
