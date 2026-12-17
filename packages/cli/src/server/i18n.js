// Translations for native .tyx pages: app/lang/<locale>.json.
//
//   app/lang/en.json   { "posts": { "title": "Posts",
//                                    "count": { "=0": "No posts", "one": "{count} post", "other": "{count} posts" } } }
//   app/lang/fr.json   { "posts": { "title": "Articles", ... } }
//
// Nested objects become dotted keys ("posts.title"); an object whose keys
// are plural forms (zero, one, two, few, many, other, =N) with "other" is
// one plural message. tylix.config can name the default and the order:
//   i18n: { default: "en", locales: ["en", "fr"] }
// Otherwise every file is a locale, and the default is "en" when there is
// one, else the first.
import fs from 'node:fs'
import path from 'node:path'

export const LANG_DIR = path.join('app', 'lang')
const PLURAL_KEY = /^(zero|one|two|few|many|other|=\d+)$/
const LOCALE_NAME = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/

export function isPluralMessage(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const keys = Object.keys(value)
  return keys.length > 0 && keys.includes('other') && keys.every((k) => PLURAL_KEY.test(k) && typeof value[k] === 'string')
}

// { posts: { title: "x" } } -> { "posts.title": "x" }
export function flattenMessages(tree, file, prefix = '', out = {}) {
  if (!tree || typeof tree !== 'object' || Array.isArray(tree)) throw new Error(`${file}: a message file is a JSON object of messages`)
  for (const [key, value] of Object.entries(tree)) {
    const name = prefix ? `${prefix}.${key}` : key
    if (typeof value === 'string') out[name] = value
    else if (isPluralMessage(value)) out[name] = value
    else if (value && typeof value === 'object' && !Array.isArray(value)) flattenMessages(value, file, name, out)
    else throw new Error(`${file}: "${name}" is ${Array.isArray(value) ? 'a list' : typeof value}; a message is a string, a plural object ({ "one": "...", "other": "..." }), or an object of messages`)
  }
  return out
}

const cache = new Map() // file -> { mtimeMs, size, messages }

function readLocale(file) {
  const stat = fs.statSync(file)
  const hit = cache.get(file)
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.messages
  let tree
  try {
    tree = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    throw new Error(`${path.relative(process.cwd(), file) || file}: not valid JSON (${err.message})`)
  }
  const messages = flattenMessages(tree, path.basename(file))
  cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, messages })
  return messages
}

// { default, locales, messages } from app/lang, or null without it.
export function loadTranslations(baseDir, i18nConfig = undefined) {
  const dir = path.join(baseDir, LANG_DIR)
  let files
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
  } catch {
    return null
  }
  if (files.length === 0) return null
  const messages = {}
  for (const file of files) {
    const locale = file.slice(0, -'.json'.length)
    if (!LOCALE_NAME.test(locale)) throw new Error(`${path.join(LANG_DIR, file)}: the file name is the locale, like en.json or pt-BR.json`)
    messages[locale] = readLocale(path.join(dir, file))
  }
  const found = Object.keys(messages)
  const wanted = Array.isArray(i18nConfig?.locales) && i18nConfig.locales.length ? i18nConfig.locales : null
  if (wanted) {
    const missing = wanted.filter((l) => !messages[l])
    if (missing.length) throw new Error(`tylix.config i18n.locales: no ${missing.map((l) => `${LANG_DIR}/${l}.json`).join(', ')}`)
  }
  const locales = wanted ?? found
  const fallback = i18nConfig?.default ?? (locales.includes('en') ? 'en' : locales[0])
  if (!locales.includes(fallback)) throw new Error(`tylix.config i18n.default: "${fallback}" is not one of the locales (${locales.join(', ')})`)
  // The default first: it is the one every other falls back to.
  const ordered = [fallback, ...locales.filter((l) => l !== fallback)]
  // i18n.prefix: page URLs carry the locale (/fr/about; "all": /en/about too).
  const prefix = i18nConfig?.prefix ? (i18nConfig.prefix === 'all' ? 'all' : 'except-default') : null
  return { default: fallback, locales: ordered, ...(prefix ? { prefix } : {}), messages: Object.fromEntries(ordered.map((l) => [l, messages[l]])) }
}

// For tylix check: keys the other locales lack (they fall back to the
// default) and keys only they have.
export function translationGaps(translations) {
  if (!translations) return []
  const base = translations.messages[translations.default]
  const gaps = []
  for (const locale of translations.locales.slice(1)) {
    const own = translations.messages[locale]
    const missing = Object.keys(base).filter((k) => !(k in own))
    const extra = Object.keys(own).filter((k) => !(k in base))
    if (missing.length || extra.length) gaps.push({ locale, missing, extra })
  }
  return gaps
}

// t("key") / t('key') / t(`key`) with a literal key, and where: for
// tylix check's unknown-key errors.
export function messageKeysUsed(source) {
  const used = []
  const re = /(?<![\w$.])t\(\s*(["'`])([^"'`$\\\n]+)\1/g
  let m
  while ((m = re.exec(source))) {
    const at = m.index + m[0].indexOf(m[1]) + 1 // the key, after the quote
    const before = source.slice(0, at)
    used.push({ key: m[2], offset: at, line: before.split('\n').length, column: at - before.lastIndexOf('\n') })
  }
  return used
}
