// Locale-prefixed page routes (RT10; contract/router/README.md, "Locale
// prefixes"):
//
//   i18n: { default: 'en', locales: ['en', 'fr'], prefix: true }    /about, /fr/about
//   i18n: { ..., prefix: 'all' }                                     /en/about, /fr/about
//
// Servers and the CLI use it; it imports only match.js.

import { encodeLocation } from './match.js'

// tylix.config's i18n and the locales found -> { locales, default, mode }
// or null when URLs carry no locale.
export function localePrefixSettings(i18n, found = null) {
  if (!i18n || !i18n.prefix) return null
  const locales = Array.isArray(found) && found.length ? found : Array.isArray(i18n.locales) ? i18n.locales : []
  if (locales.length === 0) return null
  const def = typeof i18n.default === 'string' && locales.includes(i18n.default) ? i18n.default : locales[0]
  return { locales: [...locales], default: def, mode: i18n.prefix === 'all' ? 'all' : 'except-default' }
}

// Splits a raw path: { locale, rest } when its first segment is one of the
// locales (exactly, case kept), else null. "/fr" and "/fr/" give "/".
export function splitLocale(settings, rawPath) {
  if (!settings) return null
  const second = rawPath.indexOf('/', 1)
  const first = second === -1 ? rawPath.slice(1) : rawPath.slice(1, second)
  if (!settings.locales.includes(first)) return null
  const rest = second === -1 ? '/' : rawPath.slice(second)
  return { locale: first, rest }
}

// The answer for a page request, given `matchPage(path)` (the page
// matcher's answer for a raw path, or null):
//   { page, locale }                      serve `page` (the matcher's answer) in `locale`
//   { redirect: { status, location } }    send the visitor there
//   null                                  no page: the not-found lookup as before
// A prefixed path whose rest is no page is tried as written, so a page
// whose own path starts with a locale (a literal /fr/legal) still works.
// A Location from the request's own path, escaped as redirects escape
// one (match.js, encodeLocation): a "\\" that browsers read as "/" can
// never make it point off-site.
function safeLocation(path, query) {
  return path.split('/').map((s) => encodeLocation(s, false)).join('/') + (query ? encodeLocation(query, true) : '')
}

export function matchLocalized(settings, matchPage, rawPath, search = '') {
  const query = search && search !== '?' ? (search.startsWith('?') ? search : `?${search}`) : ''
  if (!settings) {
    const page = matchPage(rawPath)
    return page ? { page, locale: null } : null
  }
  const split = splitLocale(settings, rawPath)
  if (split) {
    const page = matchPage(split.rest)
    if (page) {
      if (settings.mode === 'except-default' && split.locale === settings.default) {
        return { redirect: { status: 301, location: safeLocation(split.rest, query) } }
      }
      return { page, locale: split.locale }
    }
  }
  const page = matchPage(rawPath)
  if (!page) return null
  if (split) return { page, locale: settings.default }
  if (settings.mode === 'all') {
    return { redirect: { status: 302, location: safeLocation(`/${settings.default}${rawPath === '/' ? '' : rawPath}`, query) } }
  }
  return { page, locale: settings.default }
}

// A path for `locale`: "/about" -> "/fr/about" ("/" -> "/fr"); the default
// locale has no prefix unless every locale has one.
export function localizePath(settings, path, locale) {
  if (!settings || !settings.locales.includes(locale)) return path
  if (settings.mode === 'except-default' && locale === settings.default) return path
  return path === '/' ? `/${locale}` : `/${locale}${path}`
}
