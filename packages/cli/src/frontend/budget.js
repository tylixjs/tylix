// `tylix build` says when a page loads more JavaScript than
// `build.budgetKb` in tylix.config (default 200 KB, compressed), and what
// it is made of. A warning: the build still passes.
import fs from 'node:fs/promises'
import path from 'node:path'
import zlib from 'node:zlib'

export const DEFAULT_BUDGET_KB = 200

const gzipped = (code) => zlib.gzipSync(code).length
export const kb = (bytes) => `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`

export function budgetBytes(config) {
  const value = config?.build?.budgetKb ?? DEFAULT_BUDGET_KB
  if (typeof value !== 'number' || !(value >= 0)) throw new Error(`tylix.config: build.budgetKb must be a number of kilobytes (0 turns the check off), got ${JSON.stringify(value)}`)
  return value * 1024
}

// A module's readable name: the package it is from, or its path in the app.
function moduleName(id, baseDir) {
  const clean = id.replace(/^\0/, '').split('?')[0]
  const inPackage = clean.lastIndexOf('/node_modules/')
  if (inPackage !== -1) return clean.slice(inPackage + '/node_modules/'.length).split('/').slice(0, clean.includes('/node_modules/@') ? 2 : 1).join('/')
  return path.isAbsolute(clean) ? path.relative(baseDir, clean).split(path.sep).join('/') : clean
}

// Vite's build output -> what each page loads: the entry, the page's own
// chunk, and everything they import. `modules` are sizes before
// compression, one package counted as one module.
export function hostedPageSizes(output, baseDir) {
  const chunks = new Map(output.filter((o) => o.type === 'chunk').map((chunk) => [chunk.fileName, chunk]))
  const size = new Map([...chunks].map(([name, chunk]) => [name, gzipped(chunk.code)]))
  const closure = (names) => {
    const all = new Set()
    const add = (name) => {
      if (all.has(name) || !chunks.has(name)) return
      all.add(name)
      chunks.get(name).imports.forEach(add)
    }
    names.forEach(add)
    return all
  }
  const entries = [...chunks.values()].filter((chunk) => chunk.isEntry).map((chunk) => chunk.fileName)
  const page = (name, files) => {
    const all = closure(files)
    const modules = new Map()
    for (const file of all) {
      for (const [id, { renderedLength }] of Object.entries(chunks.get(file).modules ?? {})) {
        const module = moduleName(id, baseDir)
        modules.set(module, (modules.get(module) ?? 0) + renderedLength)
      }
    }
    return { name, bytes: [...all].reduce((sum, file) => sum + size.get(file), 0), modules: [...modules].map(([module, bytes]) => ({ name: module, bytes })) }
  }
  const own = [...chunks.values()].filter((chunk) => chunk.isDynamicEntry && chunk.facadeModuleId && !chunk.facadeModuleId.includes('/node_modules/'))
  if (own.length === 0) return entries.length ? [page('every page', entries)] : []
  return own.map((chunk) => page(moduleName(chunk.facadeModuleId, baseDir), [...entries, chunk.fileName]))
}

// The page bundle's -> the same, from the script files each page loads.
export async function nativePageSizes(bundleDir, manifest) {
  const assets = manifest.assets ?? {}
  const sizes = new Map()
  for (const [url, { file, gzip }] of Object.entries(assets)) {
    const kind = path.basename(file).split('.')[0]
    const [compressed, plain] = await Promise.all([gzip ?? file, file].map(async (name) => (await fs.stat(path.join(bundleDir, name))).size))
    sizes.set(url, { compressed, plain, name: { runtime: 'the Tylix runtime', app: 'shared components (the app file)' }[kind] ?? "the page's own code" })
  }
  const pages = []
  for (const [file, { source }] of Object.entries(manifest.files ?? {})) {
    const html = await fs.readFile(path.join(bundleDir, file), 'utf-8')
    const used = [...sizes].filter(([url]) => html.includes(`src="${url}"`)).map(([, size]) => size)
    pages.push({ name: source, bytes: used.reduce((sum, s) => sum + s.compressed, 0), modules: used.map((s) => ({ name: s.name, bytes: s.plain })) })
  }
  return pages
}

// The lines to print, or none when there is no page or no budget.
export function budgetReport(pages, budget) {
  if (!(budget > 0) || pages.length === 0) return []
  const sorted = [...pages].sort((a, b) => b.bytes - a.bytes)
  const over = sorted.filter((page) => page.bytes > budget)
  if (over.length === 0) return [`✔ JavaScript per page: at most ${kb(sorted[0].bytes)} compressed (${sorted[0].name}).`]
  const lines = [`⚠ ${over.length} page${over.length === 1 ? ' loads' : 's load'} more than ${kb(budget)} of JavaScript (compressed; build.budgetKb in tylix.config):`]
  for (const page of over.slice(0, 5)) lines.push(`    ${kb(page.bytes).padStart(8)}  ${page.name}`)
  if (over.length > 5) lines.push(`    and ${over.length - 5} more`)
  lines.push(`  Largest in ${over[0].name} (before compression):`)
  for (const module of [...over[0].modules].sort((a, b) => b.bytes - a.bytes).slice(0, 5)) lines.push(`    ${kb(module.bytes).padStart(8)}  ${module.name}`)
  return lines
}
