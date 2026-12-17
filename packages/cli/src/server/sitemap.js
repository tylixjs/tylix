// sitemap.xml and robots.txt from the route table (RT10; contract/router
// README.md, "Sitemap"):
//
//   sitemap: true                                   or
//   sitemap: { baseUrl: 'https://acme.dev', exclude: ['/drafts/**'], robots: true }
//
//   export: {
//     paths: { 'posts.$id': async () => (await Post.all()).map((p) => ({ id: p.id })) },
//   }
//
// Public pages are listed: no `permissions`, no `meta auth`, no `meta
// sitemap false`. A page with params is listed once per entry of its
// `export.paths` (by route ID or path); `meta priority` and `meta
// changefreq` go on its entries. `tylix build` writes the files into
// .tylix/public, which every backend serves after public/; `tylix dev`
// makes them on each request. A file of the app's own in public/ wins.
import fs from 'node:fs/promises'
import path from 'node:path'
import { buildPath } from '@tylix/router/match'
import { rulePathMatches } from '@tylix/router/rules'
import { localePrefixSettings, localizePath } from '@tylix/router/locales'
import { loadTranslations } from './i18n.js'

export const GENERATED_PUBLIC_DIR = path.join('.tylix', 'public')
// The sitemap protocol's limit per file; past it, sitemap.xml is an index.
export const MAX_URLS = 50_000
const CHANGEFREQ = new Set(['always', 'hourly', 'daily', 'weekly', 'monthly', 'yearly', 'never'])

// tylix.config's sitemap -> settings, or null when it is off.
export function sitemapSettings(config) {
  const raw = config?.sitemap
  if (!raw) return null
  const o = raw === true ? {} : raw
  return {
    baseUrl: typeof o.baseUrl === 'string' ? o.baseUrl : (config.app?.url ?? null),
    exclude: Array.isArray(o.exclude) ? o.exclude : [],
    robots: o.robots === undefined ? true : o.robots,
    // Set by withLocales from app/lang (i18n.prefix).
    locales: Array.isArray(o.locales) ? o.locales : null,
  }
}

const xml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')

function excluded(pathname, patterns) {
  return patterns.some((p) => (p instanceof RegExp ? p.test(pathname) : typeof p === 'string' && rulePathMatches(p, pathname)))
}

// A page anyone may see, that asks to be listed.
export function isListedPage(route) {
  const meta = route.meta ?? {}
  if (route.permissions?.length || route.auth === true || meta.auth === true) return false
  if (meta.sitemap === false || meta.noindex === true) return false
  return true
}

// export.paths as { routeId or path: () => params[] }: the values each
// page with params is listed (and exported) with. An array or function
// (the older form, URLs) gives no per-route params.
async function routeParams(config, pages) {
  const spec = config?.export?.paths
  const out = new Map() // route path -> [params]
  const problems = []
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return { out, problems }
  for (const [key, value] of Object.entries(spec)) {
    const route = pages.find((r) => !r.alias && (r.id === key || r.path === key))
    if (!route) {
      problems.push(`export.paths: no page has the route ID or path "${key}"`)
      continue
    }
    let list = typeof value === 'function' ? await value({ route: { id: route.id, path: route.path, params: route.params } }) : value
    if (!Array.isArray(list)) {
      problems.push(`export.paths["${key}"]: give a list of params ({ ${route.params.map((p) => `${p}: ...`).join(', ')} })`)
      continue
    }
    const params = []
    for (const item of list) {
      // A single-param page may list plain values: ['a', 'b'].
      const values = item !== null && typeof item === 'object' ? item : route.params.length === 1 ? { [route.params[0]]: item } : null
      if (!values) {
        problems.push(`export.paths["${key}"]: ${JSON.stringify(item)} is not an object of params`)
        continue
      }
      params.push(values)
    }
    out.set(route.path, params)
  }
  return { out, problems }
}

// The URL paths of an export or a sitemap, from export.paths in its
// per-route form: [{ path, route }], and problems as text.
export async function routePaths(config, pages) {
  const { out, problems } = await routeParams(config, pages)
  const paths = []
  for (const route of pages) {
    const list = out.get(route.path)
    if (!list) continue
    for (const params of list) {
      try {
        paths.push({ path: buildPath(route.path, params), route })
      } catch (err) {
        problems.push(`export.paths["${route.id}"]: ${err.message}`)
      }
    }
  }
  return { paths, problems }
}

// [{ loc, priority, changefreq }] for the pages, in route order.
export async function sitemapUrls(config, pages, settings = sitemapSettings(config)) {
  const problems = []
  const base = String(settings?.baseUrl ?? '').replace(/\/+$/, '')
  if (!/^https?:\/\/[^/]/.test(base)) {
    problems.push('sitemap: set app.url (or sitemap.baseUrl) to the site\'s address, such as "https://acme.dev": a sitemap lists absolute URLs')
    return { urls: [], problems }
  }
  // Home.tyx is served at /home and again at / (the alias): list / alone.
  const aliased = new Set(pages.filter((r) => r.alias).map((r) => r.alias))
  const seen = new Set()
  const urls = []
  // i18n.prefix: every page once per locale (/about, /fr/about).
  // `exclude` names app paths, so it leaves a page out in every locale.
  const prefix = settings.locales ? localePrefixSettings(config.i18n, settings.locales) : null
  const add = (path, route) => {
    if (excluded(path, settings.exclude)) return
    for (const pathname of prefix ? prefix.locales.map((l) => localizePath(prefix, path, l)) : [path]) addOne(pathname, route)
  }
  const addOne = (pathname, route) => {
    if (seen.has(pathname)) return
    seen.add(pathname)
    const meta = route?.meta ?? {}
    const entry = { loc: base + pathname }
    if (typeof meta.priority === 'number' && meta.priority >= 0 && meta.priority <= 1) entry.priority = meta.priority
    if (typeof meta.changefreq === 'string' && CHANGEFREQ.has(meta.changefreq)) entry.changefreq = meta.changefreq
    urls.push(entry)
  }
  const expanded = await routePaths(config, pages)
  problems.push(...expanded.problems)
  for (const route of pages) {
    if (!isListedPage(route)) continue
    if (route.params?.length) {
      for (const p of expanded.paths) if (p.route === route) add(p.path, route)
      continue
    }
    if (aliased.has(route.id) && !route.alias) continue
    add(route.path, route)
  }
  return { urls, problems }
}

function urlset(urls) {
  const rows = urls.map((u) => {
    const parts = [`<loc>${xml(u.loc)}</loc>`]
    if (u.changefreq) parts.push(`<changefreq>${u.changefreq}</changefreq>`)
    if (u.priority !== undefined) parts.push(`<priority>${u.priority.toFixed(1)}</priority>`)
    return `  <url>${parts.join('')}</url>`
  })
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${rows.join('\n')}${rows.length ? '\n' : ''}</urlset>\n`
}

// { 'sitemap.xml': text, ... }: one file, or an index and its parts past
// MAX_URLS.
export function sitemapFiles(urls, baseUrl) {
  if (urls.length <= MAX_URLS) return { 'sitemap.xml': urlset(urls) }
  const files = {}
  const base = String(baseUrl).replace(/\/+$/, '')
  const parts = []
  for (let i = 0; i * MAX_URLS < urls.length; i++) {
    const name = `sitemap-${i + 1}.xml`
    files[name] = urlset(urls.slice(i * MAX_URLS, (i + 1) * MAX_URLS))
    parts.push(`  <sitemap><loc>${xml(`${base}/${name}`)}</loc></sitemap>`)
  }
  files['sitemap.xml'] = `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${parts.join('\n')}\n</sitemapindex>\n`
  return files
}

// robots.txt: everyone may crawl but the API, and the sitemap's address.
// `robots` may be the file's own text; the Sitemap line is added to it.
export function robotsTxt(settings) {
  if (settings.robots === false) return null
  const sitemap = `Sitemap: ${String(settings.baseUrl).replace(/\/+$/, '')}/sitemap.xml\n`
  if (typeof settings.robots === 'string') {
    const own = settings.robots.endsWith('\n') ? settings.robots : `${settings.robots}\n`
    return /^sitemap:/im.test(own) ? own : `${own}\n${sitemap}`
  }
  return `User-agent: *\nDisallow: /api/\n\n${sitemap}`
}

// Every file for the config and pages: { files: { name: text }, problems }.
export async function seoFiles(config, pages) {
  const settings = sitemapSettings(config)
  if (!settings) return { files: {}, problems: [] }
  const { urls, problems } = await sitemapUrls(config, pages, settings)
  if (problems.some((p) => p.startsWith('sitemap: set app.url'))) return { files: {}, problems }
  const files = sitemapFiles(urls, settings.baseUrl)
  const robots = robotsTxt(settings)
  if (robots) files['robots.txt'] = robots
  return { files, problems, count: urls.length }
}

// The app's locales (app/lang), for a sitemap with i18n.prefix.
export function withLocales(baseDir, config) {
  const settings = sitemapSettings(config)
  if (!settings || !config.i18n?.prefix) return config
  try {
    const translations = loadTranslations(baseDir, config.i18n)
    return translations ? { ...config, i18n: { ...config.i18n, default: translations.default }, sitemap: { ...(config.sitemap === true ? {} : config.sitemap), locales: translations.locales } } : config
  } catch {
    return config
  }
}

// tylix build: writes them into .tylix/public (cleared first). Files the
// app has in public/ itself are left out, since those win anyway.
export async function writeSeoFiles(baseDir, config, pages) {
  const dir = path.join(baseDir, GENERATED_PUBLIC_DIR)
  await fs.rm(dir, { recursive: true, force: true })
  const { files, problems, count } = await seoFiles(withLocales(baseDir, config), pages)
  const written = []
  for (const [name, text] of Object.entries(files)) {
    const own = await fs.access(path.join(baseDir, 'public', name)).then(() => true, () => false)
    if (own) continue
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, name), text)
    written.push(name)
  }
  if (written.length) await fs.writeFile(path.join(baseDir, '.tylix', '.gitignore'), '*\n')
  return { written, problems, count: count ?? 0 }
}
