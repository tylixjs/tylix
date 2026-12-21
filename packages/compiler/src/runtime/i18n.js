// Translations: app/lang/<locale>.json, set up by the app file (the CLI
// reads the files; renderSharedAssets / renderPageDocument's `i18n`).
//
//   t("posts.title")                      the message for the visitor's locale
//   t("posts.count", { count: 3 })        a plural: { "=0": ..., "one": ..., "other": ... }
//   t("hello", { name: user.name })       {name} is replaced; numbers and dates
//                                         are formatted for the locale
//   setLocale("fr")                       switch (kept in the tylix_locale cookie)
//   getLocale()                           the locale in use
//
// The locale: the one the server rendered with (adopting a server-rendered
// page), else the tylix_locale cookie, else the browser's languages (fr-CA
// finds fr), else the default. Missing messages fall back to the default
// locale, then to the key itself.

const __tylixI18n = { config: null, locale: null, holder: { v: 0 }, warned: new Set(), plurals: new Map(), numbers: new Map(), dates: new Map() }

export function __tylixI18nSetup(config) {
  __tylixI18n.config = config && Array.isArray(config.locales) && config.locales.length ? config : null
  __tylixI18n.locale = null
  // i18n.prefix: the URL names the locale, so a navigation can change it
  // (a layout kept mounted then shows the new locale's messages).
  if (__tylixI18n.config && __tylixI18n.config.prefix && typeof window !== 'undefined' && window.addEventListener && !__tylixI18n.listening) {
    __tylixI18n.listening = true
    const follow = () => {
      const locale = __tylixUrlLocale(location.pathname)
      if (!locale || locale === __tylixI18n.locale) return
      __tylixI18n.locale = locale
      try {
        document.documentElement.lang = locale
        window.dispatchEvent(new CustomEvent('tylix:locale', { detail: { locale } }))
      } catch {}
      trigger(__tylixI18n.holder, 'v', 'set')
    }
    window.addEventListener('tylix:navigate', follow)
    window.addEventListener('popstate', follow)
  }
}

// i18n.prefix: the locale a path names (/fr/about -> "fr"), the default
// for a path without one, or null without prefixes.
function __tylixUrlLocale(pathname) {
  const config = __tylixI18n.config
  if (!config || !config.prefix) return null
  const first = String(pathname || '/').split('/')[1]
  return config.locales.indexOf(first) !== -1 ? first : config.default || config.locales[0]
}

// The path without its locale prefix (/fr/about -> /about, /fr -> /).
function __tylixStripLocale(pathname) {
  const config = __tylixI18n.config
  const parts = String(pathname || '/').split('/')
  if (!config || !config.prefix || config.locales.indexOf(parts[1]) === -1) return pathname
  return '/' + parts.slice(2).join('/')
}

// A page path for a locale (the current one when none is given):
// /about -> /fr/about; the default has no prefix unless every locale has.
function __tylixLocalizePath(path, locale) {
  const config = __tylixI18n.config
  if (!config || !config.prefix) return path
  const l = locale || __tylixCurrentLocale()
  if (config.prefix !== 'all' && l === (config.default || config.locales[0])) return path
  return path === '/' ? '/' + l : '/' + l + path
}

function __tylixLocaleCookie() {
  try {
    const match = /(?:^|;\s*)tylix_locale=([^;]*)/.exec(document.cookie || '')
    return match ? decodeURIComponent(match[1]) : ''
  } catch {
    return ''
  }
}

// The configured locale that best matches a wanted one: exact (case
// aside), then the same language (fr-CA -> fr, fr -> fr-FR).
export function __tylixMatchLocale(wanted, locales) {
  if (!wanted) return null
  const want = String(wanted).toLowerCase()
  const exact = locales.find((l) => l.toLowerCase() === want)
  if (exact) return exact
  const base = want.split('-')[0]
  return locales.find((l) => l.toLowerCase() === base) || locales.find((l) => l.toLowerCase().split('-')[0] === base) || null
}

function __tylixPickLocale() {
  const config = __tylixI18n.config
  if (!config) return 'en'
  const locales = config.locales
  // i18n.prefix: the URL decides.
  if (config.prefix && typeof location !== 'undefined') {
    const fromUrl = __tylixUrlLocale(location.pathname)
    if (fromUrl) return fromUrl
  }
  // On the server: the locale renderOnServer chose for the <html lang> it
  // already sent.
  const chosen = typeof window !== 'undefined' && window.__TYLIX_RENDER_LOCALE__ ? __tylixMatchLocale(window.__TYLIX_RENDER_LOCALE__, locales) : null
  if (chosen) return chosen
  if (typeof __tylixLoadSsr === 'function') __tylixLoadSsr()
  const ssr = typeof window !== 'undefined' && window.__TYLIX_PAGE_SSR__
  const fromServer = ssr && ssr.locale ? __tylixMatchLocale(ssr.locale, locales) : null
  if (fromServer) return fromServer
  const fromCookie = __tylixMatchLocale(__tylixLocaleCookie(), locales)
  if (fromCookie) return fromCookie
  const langs = typeof navigator !== 'undefined' ? (navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language]) : []
  for (const lang of langs) {
    const found = __tylixMatchLocale(lang, locales)
    if (found) return found
  }
  return config.default || locales[0]
}

// A server-rendered page: the browser keeps the locale it rendered with.
function __tylixI18nAdopt(locale) {
  const config = __tylixI18n.config
  const found = config ? __tylixMatchLocale(locale, config.locales) : null
  if (!found) return
  __tylixI18n.locale = found
  try {
    document.documentElement.lang = found
  } catch {}
}

function __tylixCurrentLocale() {
  if (__tylixI18n.locale === null) {
    __tylixI18n.locale = __tylixPickLocale()
    try {
      if (__tylixI18n.config && typeof document !== 'undefined' && document.documentElement) document.documentElement.lang = __tylixI18n.locale
    } catch {}
  }
  return __tylixI18n.locale
}

export function getLocale() {
  track(__tylixI18n.holder, 'v')
  return __tylixCurrentLocale()
}

// Switches every t() on the page at once, and keeps the choice for the
// next visits (and the server's renders) in a cookie.
export function setLocale(locale) {
  const config = __tylixI18n.config
  if (!config) throw new Error('setLocale: the app has no translations (app/lang/<locale>.json)')
  const found = __tylixMatchLocale(locale, config.locales)
  if (!found) throw new Error(`setLocale: "${locale}" is not one of the app's locales (${config.locales.join(', ')})`)
  try {
    document.cookie = `tylix_locale=${encodeURIComponent(found)}; path=/; max-age=31536000; samesite=lax`
  } catch {}
  if (found === __tylixCurrentLocale()) return found
  // i18n.prefix: the locale lives in the URL, so go to this page's URL in it.
  if (config.prefix && typeof location !== 'undefined') {
    const target = __tylixLocalizePath(__tylixStripLocale(location.pathname), found) + location.search + location.hash
    if (typeof navigateTo === 'function') navigateTo(target)
    else location.assign(target)
    return found
  }
  __tylixI18n.locale = found
  try {
    document.documentElement.lang = found
    window.dispatchEvent(new CustomEvent('tylix:locale', { detail: { locale: found } }))
  } catch {}
  trigger(__tylixI18n.holder, 'v', 'set')
  return found
}

function __tylixLookup(locale, key) {
  const messages = __tylixI18n.config.messages[locale]
  return messages && Object.prototype.hasOwnProperty.call(messages, key) ? messages[key] : undefined
}

function __tylixFormat(value, locale) {
  try {
    if (typeof value === 'number') {
      if (!__tylixI18n.numbers.has(locale)) __tylixI18n.numbers.set(locale, new Intl.NumberFormat(locale))
      return __tylixI18n.numbers.get(locale).format(value)
    }
    if (value instanceof Date) {
      if (!__tylixI18n.dates.has(locale)) __tylixI18n.dates.set(locale, new Intl.DateTimeFormat(locale))
      return __tylixI18n.dates.get(locale).format(value)
    }
  } catch {}
  return value === null || value === undefined ? '' : String(value)
}

// The plural form of a message object for `n`: "=N" first, then the
// locale's category (one, few, many, ...), then "other".
function __tylixPluralForm(message, n, locale) {
  if (Object.prototype.hasOwnProperty.call(message, `=${n}`)) return message[`=${n}`]
  let category = 'other'
  try {
    if (!__tylixI18n.plurals.has(locale)) __tylixI18n.plurals.set(locale, new Intl.PluralRules(locale))
    category = __tylixI18n.plurals.get(locale).select(n)
  } catch {}
  return message[category] !== undefined ? message[category] : message.other
}

export function t(key, values) {
  track(__tylixI18n.holder, 'v')
  const config = __tylixI18n.config
  if (!config) return String(key)
  const locale = __tylixCurrentLocale()
  let message = __tylixLookup(locale, key)
  let used = locale
  if (message === undefined && locale !== config.default) {
    message = __tylixLookup(config.default, key)
    used = config.default
    if (message !== undefined) __tylixI18nWarn(`${locale}: ${key}`, `t("${key}"): no "${locale}" translation; using "${config.default}"`)
  }
  if (message === undefined) {
    __tylixI18nWarn(key, `t("${key}"): no such message in app/lang/${config.default}.json`)
    return String(key)
  }
  const vars = values && typeof values === 'object' ? values : {}
  if (message !== null && typeof message === 'object') {
    let n = vars.count
    if (typeof n !== 'number') n = vars.n
    if (typeof n !== 'number') n = Object.values(vars).find((v) => typeof v === 'number')
    message = __tylixPluralForm(message, typeof n === 'number' ? n : 0, used)
    if (message === undefined) return String(key)
  }
  return String(message).replace(/\{([A-Za-z_$][\w$]*)\}/g, (whole, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? __tylixFormat(vars[name], used) : whole,
  )
}

function __tylixI18nWarn(id, text) {
  if (__tylixI18n.warned.has(id)) return
  __tylixI18n.warned.add(id)
  if (__tylixI18n.config && __tylixI18n.config.warn) console.warn(`[tylix] ${text}`)
}

// The server render: the locale it used, for the browser to adopt.
function __tylixRenderedLocale() {
  return __tylixI18n.config ? __tylixCurrentLocale() : null
}

// Members every instance gets (unless it has its own with that name), so
// templates can write {{ t("key") }}.
const __tylixI18nHelpers = { t, setLocale, getLocale }
