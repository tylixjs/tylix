// What the server knows about the app a .tyx file belongs to.
//
// The project root is the nearest folder above the file that has a
// tylix.config.{js,ts,mjs} (or, failing that, a package.json). Nothing
// in the project is executed: compiler options are read from the config
// text, and the project's own @tylix/compiler is only loaded when the
// editor says the workspace is trusted.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { pageTable } from '@tylix/router/match'

const CONFIG_NAMES = ['tylix.config.ts', 'tylix.config.js', 'tylix.config.mjs']

export function findProjectRoot(file) {
  let dir = path.dirname(file)
  let fallback = null
  for (;;) {
    if (CONFIG_NAMES.some((n) => fs.existsSync(path.join(dir, n)))) return dir
    if (!fallback && fs.existsSync(path.join(dir, 'package.json'))) fallback = dir
    const parent = path.dirname(dir)
    if (parent === dir) return fallback ?? path.dirname(file)
    dir = parent
  }
}

// The Tylix apps in a folder: itself, or up to three folders down (a
// monorepo's apps/*).
export function findProjects(folder) {
  const out = []
  const look = (dir, depth) => {
    if (CONFIG_NAMES.some((n) => fs.existsSync(path.join(dir, n)))) {
      out.push(dir)
      return
    }
    if (depth === 0) return
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.') && !/^(node_modules|dist|build|target|vendor)$/.test(e.name)) look(path.join(dir, e.name), depth - 1)
    }
  }
  look(folder, 3)
  return out
}

// `compiler: { not: 'loose' }` read out of the config text.
export function readCompilerOptions(root) {
  const routeRules = readRouteRules(root)
  const withRules = (options) => (routeRules ? { ...options, routeRules } : options)
  for (const name of CONFIG_NAMES) {
    let text
    try {
      text = fs.readFileSync(path.join(root, name), 'utf-8')
    } catch {
      continue
    }
    const block = /compiler\s*:\s*\{([^}]*)\}/.exec(text)
    const not = block && /\bnot\s*:\s*['"`](loose|tight)['"`]/.exec(block[1])
    return withRules(not ? { not: not[1] } : {})
  }
  return withRules({})
}

// app/types/api.rules.json (tylix dev writes it): the routes' rules that
// `form signup from POST /api/signup` takes its fields from. Re-read when
// it changes.
const rulesCache = new Map()
export function readRouteRules(root) {
  const file = path.join(root, 'app', 'types', 'api.rules.json')
  let stat
  try {
    stat = fs.statSync(file)
  } catch {
    return null
  }
  const hit = rulesCache.get(file)
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.rules
  let rules = null
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'))
    if (parsed && typeof parsed.routes === 'object') rules = parsed
  } catch {
    rules = null
  }
  rulesCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, rules })
  return rules
}

export function isTypeScriptProject(root) {
  return (
    fs.existsSync(path.join(root, 'tsconfig.json')) ||
    fs.existsSync(path.join(root, 'tylix.config.ts'))
  )
}

// app/useApi/*.ts with module syntax blanked, and the app's page types
// (app/types/router.d.ts, for href() and navigateTo()), for the
// typechecker (the same input `tylix dev` gives it).
export function readApiHelpers(root) {
  const dir = path.join(root, 'app', 'useApi')
  let entries = []
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    entries = []
  }
  const sources = entries
    .filter((e) => e.isFile() && e.name.endsWith('.ts'))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((e) =>
      fs
        .readFileSync(path.join(dir, e.name), 'utf-8')
        .replace(/^[ \t]*import\s[^\n]*$/gm, '')
        .replace(/^([ \t]*)export\s+(default\s+)?/gm, '$1'),
    )
  try {
    sources.push(fs.readFileSync(path.join(root, 'app', 'types', 'router.d.ts'), 'utf-8'))
  } catch {
    // No page types yet: route IDs are not checked.
  }
  return sources.join('\n\n')
}

// The app's page routes for route IDs in the editor: [{ id, path, file }]
// (file absolute). app/types/router.d.ts has them exactly (meta ids, the
// route table), each with its page file in a comment; without it, the
// folder rules of app/pages give them (@tylix/router/match).
export function readRouteIndex(root) {
  try {
    const text = fs.readFileSync(path.join(root, 'app', 'types', 'router.d.ts'), 'utf-8')
    const routes = []
    for (const m of text.matchAll(/\/\*\* (\S[^*]*?) \*\/\s*\n\s*("(?:[^"\\]|\\.)*"|[\w$]+): \{ path: ("(?:[^"\\]|\\.)*")/g)) {
      const id = m[2].startsWith('"') ? JSON.parse(m[2]) : m[2]
      routes.push({ id, path: JSON.parse(m[3]), file: path.join(root, ...m[1].split('/')) })
    }
    if (routes.length) return routes
  } catch {
    // Not generated yet: the folders below.
  }
  const pagesDir = path.join(root, 'app', 'pages')
  const files = []
  const walk = (dir, prefix) => {
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.isDirectory()) walk(path.join(dir, e.name), `${prefix}${e.name}/`)
      else if (e.name.endsWith('.tyx')) files.push(prefix + e.name)
    }
  }
  walk(pagesDir, '')
  return pageTable(files).pages.filter((p) => !p.alias).map((p) => ({ id: p.id, path: p.path, file: path.join(pagesDir, ...p.file.split('/')) }))
}

// The project's own @tylix/compiler when trusted and new enough (so the
// editor parses exactly like the app's build), else the bundled one.
export async function loadCompiler(root, { trusted }) {
  if (trusted) {
    try {
      const req = createRequire(path.join(root, 'package.json'))
      const entry = req.resolve('@tylix/compiler')
      const mod = await import(pathToFileURL(entry).href)
      if (typeof mod.diagnoseTyx === 'function') return { compiler: mod, source: entry }
    } catch {
      // not installed, or too old to have diagnoseTyx
    }
  }
  // Just the diagnostics module: the package index also loads the page
  // renderer, which reads runtime files from disk as it loads (and
  // those are not inside the editor bundle).
  const mod = await import('@tylix/compiler/src/diagnostics/diagnose.js')
  return { compiler: mod, source: 'bundled' }
}

export function resolveImport(fromFile, specifier) {
  if (!specifier.startsWith('.')) return null
  const base = path.resolve(path.dirname(fromFile), specifier)
  for (const candidate of [base, `${base}.tyx`]) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {}
  }
  return null
}

// name -> { file, text, symbols } for app/capabilities/*.tyx, cached
// per file by modification time. `openText(file)` returns unsaved
// editor text for a file, if it is open.
export function createCapabilityIndex(root, diagnoseTyx, openText = () => null) {
  const cache = new Map() // file -> { mtimeMs, text, entry }
  return function capabilities() {
    const dir = path.join(root, 'app', 'capabilities')
    const out = new Map()
    let files = []
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.tyx'))
    } catch {
      return out
    }
    for (const f of files) {
      const file = path.join(dir, f)
      let text = openText(file)
      let entry
      if (text === null) {
        const mtimeMs = fs.statSync(file).mtimeMs
        const hit = cache.get(file)
        if (hit && hit.mtimeMs === mtimeMs) entry = hit.entry
        else {
          text = fs.readFileSync(file, 'utf-8')
          entry = analyseCapability(file, text, diagnoseTyx)
          cache.set(file, { mtimeMs, entry })
        }
      } else {
        entry = analyseCapability(file, text, diagnoseTyx)
      }
      if (entry) out.set(entry.name, entry)
    }
    return out
  }
}

function analyseCapability(file, text, diagnoseTyx) {
  const { kind, name, symbols } = diagnoseTyx(text)
  return kind === 'capability' ? { name, file, text, symbols } : null
}
