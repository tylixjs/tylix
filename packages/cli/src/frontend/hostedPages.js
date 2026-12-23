// The pages of a hosted frontend that routes with the Tylix router
// (frontend.router: "tylix" in tylix.config): app/views/pages, by the same
// folder rules as native pages (pageTable() in @tylix/router/match). The
// browser builds the same table from import.meta.glob, so the server and
// the app agree on every URL.
//
// What the server does with it (contract/frontend/README.md, "Pages"):
//   - protects the paths of pages whose `meta` says auth: true or lists
//     permissions (guests go to the login page, as frontend.protected);
//   - with router.strictNotFound, answers a URL no page has with 404;
//   - tylix routes lists the pages.
import fs from 'node:fs/promises'
import path from 'node:path'
import { pageTable } from '@tylix/router/match'
import { normalizeSearchRules } from '@tylix/router'
import { resolveViewsDir } from '@tylix/shared'

const PAGE_FILE = /\.(jsx|tsx|js|ts|vue|svelte)$/

// Is this app's frontend routed by the Tylix router?
export function usesTylixRouter(config) {
  return config?.frontend?.router === 'tylix'
}

async function walk(dir, base = dir) {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const files = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...(await walk(full, base)))
    else if (PAGE_FILE.test(entry.name) && !/\.(test|spec|d)\.[jt]sx?$/.test(entry.name)) files.push(path.relative(base, full).split(path.sep).join('/'))
  }
  return files
}

// { pages: [{ id, path, file, alias?, meta, search }], layouts, notFound,
//   errors, problems: [{ file, message }] } for the app at baseDir. `file`
// is relative to app/views/pages; `search` is the page's search rules,
// normalized (@tylix/router's normalizeSearchRules), or null.
export async function hostedPageTable(baseDir) {
  const pagesDir = path.join(resolveViewsDir(baseDir), 'pages')
  const table = pageTable(await walk(pagesDir))
  const problems = []
  const read = new Map()
  for (const page of table.pages) {
    if (read.has(page.file)) continue
    let source = ''
    try {
      source = await fs.readFile(path.join(pagesDir, page.file), 'utf8')
    } catch (err) {
      problems.push({ file: page.file, message: err.message })
    }
    let meta = null
    let search = null
    try {
      meta = readPageMeta(source)
    } catch (err) {
      problems.push({ file: page.file, message: err.message })
    }
    try {
      const spec = readPageExport(source, 'search')
      if (spec !== null) {
        const normalized = normalizeSearchRules(spec)
        for (const p of normalized.problems) problems.push({ file: page.file, message: p.message })
        search = normalized.rules
      }
    } catch (err) {
      problems.push({ file: page.file, message: err.message })
    }
    read.set(page.file, { meta: meta ?? {}, search })
  }
  return { ...table, pages: table.pages.map((p) => ({ ...p, ...read.get(p.file) })), problems }
}

// The layouts that show inside the one above them (`meta.nested: true`).
export async function nestedLayouts(pagesDir, layouts) {
  const nested = new Set()
  for (const file of layouts) {
    const source = await fs.readFile(path.join(pagesDir, file), 'utf8').catch(() => '')
    try {
      if (readPageMeta(source)?.nested === true) nested.add(file)
    } catch {
      // Not plain data: only the browser knows. Its parent isn't linked.
    }
  }
  return nested
}

// The path patterns the server protects for these pages: every page whose
// meta has `auth: true` or `permissions`. ":param" segments match any one
// segment (contract/frontend/README.md, "protected patterns").
export function protectedPagePaths(pages) {
  const out = []
  for (const page of pages ?? []) {
    const meta = page.meta ?? {}
    const guarded = meta.auth === true || (Array.isArray(meta.permissions) && meta.permissions.length > 0)
    if (guarded && !out.includes(page.path)) out.push(page.path)
  }
  return out
}

// ---- `export const meta = { ... }`, `export const search = { ... }` ----
//
// A page's meta and search rules are plain data next to its component,
// read here without running the file (which is JSX, a .vue or .svelte
// file, TypeScript): strings, numbers, true, false, null, arrays and
// objects, comments and trailing commas allowed; a TypeScript type, `as
// const` or `satisfies ...` after it is fine. Anything else (a variable, a
// call) is an error naming the page, so a value the server can't read is
// never ignored. Returns null when the file has no such export.
export function readPageMeta(source) {
  return readPageExport(source, 'meta')
}

export function readPageExport(source, name) {
  const start = new RegExp(`export\\s+const\\s+${name}\\s*(?::\\s*[A-Za-z_$][\\w$.<>, ]*)?=\\s*`).exec(source)
  if (!start) return null
  const parser = literalParser(source, start.index + start[0].length, name)
  const value = parser.value()
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`\`export const ${name}\` must be an object of plain values`)
  return value
}

function literalParser(text, at, name) {
  let i = at
  const fail = (what) => {
    const line = text.slice(0, i).split('\n').length
    throw new Error(`\`export const ${name}\` line ${line}: ${what}; ${name} holds plain values only (strings, numbers, booleans, arrays, objects)`)
  }
  const skip = () => {
    for (;;) {
      while (i < text.length && /\s/.test(text[i])) i++
      if (text.startsWith('//', i)) {
        while (i < text.length && text[i] !== '\n') i++
      } else if (text.startsWith('/*', i)) {
        const end = text.indexOf('*/', i + 2)
        i = end === -1 ? text.length : end + 2
      } else return
    }
  }
  const string = () => {
    const quote = text[i++]
    let out = ''
    while (i < text.length && text[i] !== quote) {
      if (quote === '`' && text.startsWith('${', i)) fail('a template string with ${}')
      if (text[i] === '\\') {
        const next = text[i + 1]
        out += { n: '\n', t: '\t', r: '\r' }[next] ?? next
        i += 2
      } else out += text[i++]
    }
    if (text[i] !== quote) fail('an unterminated string')
    i++
    return out
  }
  const value = () => {
    skip()
    const ch = text[i]
    if (ch === '{') {
      i++
      const out = {}
      for (;;) {
        skip()
        if (text[i] === '}') {
          i++
          return out
        }
        let key
        if (text[i] === '"' || text[i] === "'") key = string()
        else {
          const m = /^[A-Za-z_$][\w$]*/.exec(text.slice(i))
          if (!m) fail(`an unexpected "${text[i] ?? 'end'}"`)
          key = m[0]
          i += key.length
        }
        skip()
        if (text[i] !== ':') fail(`"${key}" without a value`)
        i++
        out[key] = value()
        skip()
        if (text[i] === ',') i++
        else if (text[i] !== '}') fail(`an unexpected "${text[i] ?? 'end'}"`)
      }
    }
    if (ch === '[') {
      i++
      const out = []
      for (;;) {
        skip()
        if (text[i] === ']') {
          i++
          return out
        }
        out.push(value())
        skip()
        if (text[i] === ',') i++
        else if (text[i] !== ']') fail(`an unexpected "${text[i] ?? 'end'}"`)
      }
    }
    if (ch === '"' || ch === "'" || ch === '`') return string()
    const word = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)(?![\w$])/i.exec(text.slice(i))
    if (word) {
      i += word[0].length
      if (word[0] === 'true') return true
      if (word[0] === 'false') return false
      if (word[0] === 'null') return null
      return Number(word[0])
    }
    fail(`a value that isn't plain data ("${text.slice(i, i + 20).split('\n')[0]}")`)
  }
  return { value }
}

// ---- what the server serves from it ----
//
// The routing part of the frontend manifest, from tylix.config and the
// pages: { pages, strictNotFound, redirects, protected, problems }.
//   pages           [{ id, path }] in match order, or null when the app
//                   routes itself (frontend.router isn't "tylix")
//   table           hostedPageTable()'s result behind `pages`, or null
//   strictNotFound  router.strictNotFound: a URL no page has answers 404
//   redirects       router.redirects, `to` resolved to a path
//   protected       frontend.protected plus the guarded pages' paths
// Redirects apply to every hosted app; route IDs in `to` need the pages.
export async function hostedRouting(baseDir, config, { resolveRedirects } = {}) {
  const own = Array.isArray(config?.frontend?.protected) ? config.frontend.protected : []
  const out = { pages: null, table: null, strictNotFound: false, redirects: [], protected: [...own], problems: [] }
  let table = null
  if (usesTylixRouter(config)) {
    table = out.table = await hostedPageTable(baseDir)
    out.pages = table.pages.map((p) => ({ id: p.id, path: p.path }))
    out.strictNotFound = config?.router?.strictNotFound === true
    for (const p of protectedPagePaths(table.pages)) if (!out.protected.includes(p)) out.protected.push(p)
    out.problems.push(...table.problems.map((p) => ({ severity: 'error', message: `app/views/pages/${p.file}: ${p.message}` })))
  }
  const list = config?.router?.redirects
  if (list?.length && resolveRedirects) {
    const { redirects, problems } = resolveRedirects(list, table ? table.pages : [])
    out.redirects = redirects.map(({ from, to, status }) => ({ from, to, status }))
    out.problems.push(...problems)
  }
  return out
}

// Answers for one request, from hostedRouting()'s result (or the
// manifest's same fields).
export async function createHostedRouter({ pages, strictNotFound, redirects, protected: patterns }) {
  const { createMatcher, createRedirects } = await import('@tylix/router/match')
  const { isProtectedPath } = await import('./session.js')
  const matcher = pages ? createMatcher(pages.map((p) => ({ path: p.path, links: p.links }))) : null
  const table = redirects?.length ? createRedirects(redirects) : null
  return {
    protected: patterns ?? [],
    isProtected: (pathname) => isProtectedPath(patterns ?? [], pathname),
    // With strictNotFound: does any page have this (raw) path?
    notFound: (pathname) => Boolean(strictNotFound && matcher && !matcher.match(pathname)),
    // The <link> tags of the page at this (raw) path.
    links: (pathname) => matcher?.match(pathname)?.route.links ?? '',
    redirect: (pathname, search) => (table ? table.match(pathname, search) : null),
  }
}
