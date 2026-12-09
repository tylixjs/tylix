// Writes packages/cli/renderer/documents.js: the document renderer
// (packages/cli/src/documents/renderer.js) with `@tylix/pdf`,
// `@tylix/excel` and `@tylix/charts` in one plain script, no imports, so
// every host loads the same file: Node's stdio worker (D1), the queued job
// (D3) and embedded engines such as goja or GraalJS (D5).
// docs/roadmap/BACKENDS.md §3.
//
//   node scripts/bundle-renderer.mjs          rewrite the file
//   node scripts/bundle-renderer.mjs --check  fail if it is out of date
//
// It is a small bundler for these packages' own style, not a general one:
// `import { a, b as c } from '...'`, `import * as x from '...'`,
// `export function|async function|class|const`, `export { ... }` and
// `export { ... } from '...'`. Anything else fails the build.
//
// Each module becomes a function run once, the first time it is imported.
// Its exports object (getters over its bindings) is in place before its
// body runs, as in ESM. The packages have import cycles (pdf's
// layout/build.js and layout/table.js): a module imported back while it is
// still running has only its function declarations ready, as in ESM, so an
// import along a cycle may only take function declarations (checked here).
//
// A dynamic `import('node:...')` becomes a host hook that refuses unless
// the host provides it, so a description naming a file instead of sending
// its bytes gets the packages' own "pass bytes" message in every engine.
// `import('@tylix/charts')` gets the bundled module.

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const entry = path.join(root, 'packages', 'cli', 'src', 'documents', 'renderer.js')
const out = path.join(root, 'packages', 'cli', 'renderer', 'documents.js')

const PACKAGES = {
  '@tylix/pdf': 'packages/pdf/src/index.js',
  '@tylix/excel': 'packages/excel/src/index.js',
  '@tylix/charts': 'packages/charts/src/index.js',
}

const rel = (file) => path.relative(path.join(root, 'packages'), file).split(path.sep).join('/')

function resolve(from, spec) {
  if (PACKAGES[spec]) return path.join(root, PACKAGES[spec])
  if (spec.startsWith('.')) return path.resolve(path.dirname(from), spec)
  throw new Error(`${rel(from)}: can't bundle an import of "${spec}"`)
}

// "a, b as c" -> [["a", "a"], ["b", "c"]] (the module's name, the local or exported name)
function names(list, file) {
  return list
    .replace(/\/\/.*$/gm, '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const m = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(s)
      if (!m) throw new Error(`${rel(file)}: can't read the import/export item "${s}"`)
      return [m[1], m[2] ?? m[1]]
    })
}

// One module's source -> { imports, functions, body }: body is its wrapper
// function's body (export getters, then the code), imports [{ target,
// names }] the static imports, functions the exported names that are
// function declarations (ready even while the module is running).
function transform(file, source) {
  const imports = []
  const lazy = [] // dynamic imports: resolved when called, never part of a cycle
  const exports = [] // [exported name, expression]
  let temp = 0
  const dep = (spec, taken) => {
    const target = resolve(file, spec)
    imports.push({ target, names: taken })
    return JSON.stringify(rel(target))
  }
  let code = source
  // export { a, b as c } from './x.js'
  code = code.replace(/^export\s*\{([^}]*)\}\s*from\s*(['"])([^'"]+)\2;?[ \t]*$/gm, (_, list, __, spec) => {
    const v = `__reexport${temp++}`
    const listed = names(list, file)
    for (const [name, as] of listed) exports.push([as, `${v}.${name}`])
    return `var ${v} = __req(${dep(spec, listed.map(([name]) => name))});`
  })
  // import { a, b as c } from './x.js'
  code = code.replace(/^import\s*\{([^}]*)\}\s*from\s*(['"])([^'"]+)\2;?[ \t]*$/gm, (_, list, __, spec) => {
    const listed = names(list, file)
    const parts = listed.map(([name, local]) => (name === local ? name : `${name}: ${local}`))
    return `const { ${parts.join(', ')} } = __req(${dep(spec, listed.map(([name]) => name))});`
  })
  // import * as x from './x.js' (takes the whole module: no cycles allowed)
  code = code.replace(/^import\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*(['"])([^'"]+)\2;?[ \t]*$/gm, (_, local, __, spec) => `const ${local} = __req(${dep(spec, ['*'])});`)
  // export { a, b as c }
  code = code.replace(/^export\s*\{([^}]*)\};?[ \t]*$/gm, (_, list) => {
    for (const [name, as] of names(list, file)) exports.push([as, name])
    return ''
  })
  // export function|async function|class|const|let
  code = code.replace(/^export\s+(async\s+function\*?|function\*?|class|const|let)\s+([A-Za-z_$][\w$]*)/gm, (_, kind, name) => {
    exports.push([name, name])
    return `${kind} ${name}`
  })
  code = code.replace(/\bimport\(\s*(['"])([^'"]+)\1\s*\)/g, (_, __, spec) => {
    if (spec.startsWith('node:')) return `__host.importNode(${JSON.stringify(spec)})`
    const target = resolve(file, spec)
    lazy.push(target)
    return `Promise.resolve().then(() => __req(${JSON.stringify(rel(target))}))`
  })
  const left = /^\s*(import|export)\b.*$/m.exec(code)
  if (left) throw new Error(`${rel(file)}: can't bundle "${left[0].trim()}"`)
  if (/\bimport\.meta\b/.test(code)) throw new Error(`${rel(file)}: import.meta can't be bundled`)
  const declared = new Set([...code.matchAll(/^(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]))
  const functions = new Set(exports.filter(([, expr]) => declared.has(expr)).map(([name]) => name))
  const getters = exports.map(([name, expr]) => `  ${JSON.stringify(name)}: { enumerable: true, get: () => ${expr} },`)
  const body = `Object.defineProperties(__exports, {\n${getters.join('\n')}\n})\n${code.trim()}`
  return { imports, lazy, functions, body }
}

export async function bundle() {
  const modules = new Map() // file -> transform()
  const order = []
  const state = new Map() // file -> 'running' | 'done'
  const backEdges = [] // { file, target, names, chain }
  async function visit(file, chain) {
    state.set(file, 'running')
    const mod = transform(file, await fs.readFile(file, 'utf8'))
    modules.set(file, mod)
    for (const { target, names: taken } of mod.imports) {
      if (state.get(target) === 'running') backEdges.push({ file, target, names: taken, chain: [...chain, file, target] })
      else if (!state.has(target)) await visit(target, [...chain, file])
    }
    for (const target of mod.lazy) if (!state.has(target)) await visit(target, [])
    state.set(file, 'done')
    order.push(file)
  }
  await visit(entry, [])
  for (const { file, target, names: taken, chain } of backEdges) {
    const early = taken.filter((name) => !modules.get(target).functions.has(name))
    if (early.length) {
      throw new Error(`${rel(file)} imports ${early.join(', ')} from ${rel(target)} along an import cycle (${chain.map(rel).join(' -> ')}): only function declarations are ready there`)
    }
  }

  const indent = (text) => text.replace(/^(?=.)/gm, '    ')
  let text =
    '// Generated by scripts/bundle-renderer.mjs from packages/cli/src/documents/renderer.js,\n' +
    '// @tylix/pdf, @tylix/excel and @tylix/charts. Do not edit: run the script.\n' +
    '// Sets globalThis.TylixDocuments = { version, handle } (see renderer.js).\n' +
    '(function (global) {\n' +
    "  'use strict'\n" +
    '  const __defs = Object.create(null)\n' +
    '  const __done = Object.create(null)\n' +
    "  // A module's exports exist before its body runs, so a module imported\n" +
    '  // back along a cycle finds its function declarations (as in ESM).\n' +
    '  function __req(id) {\n' +
    '    let exports = __done[id]\n' +
    '    if (!exports) {\n' +
    '      exports = __done[id] = Object.create(null)\n' +
    '      __defs[id](exports)\n' +
    '    }\n' +
    '    return exports\n' +
    '  }\n' +
    '  // Files by path: a host that can read them sets\n' +
    '  // globalThis.TylixDocumentsHost = { importNode(name) }.\n' +
    '  const __host = {\n' +
    '    importNode(name) {\n' +
    '      const host = global.TylixDocumentsHost\n' +
    "      if (host && typeof host.importNode === 'function') return host.importNode(name)\n" +
    "      return Promise.reject(new Error(name + ' is not available to the document renderer'))\n" +
    '    },\n' +
    '  }\n'
  for (const file of order) {
    text += `\n  // ${rel(file)}\n  __defs[${JSON.stringify(rel(file))}] = function (__exports) {\n${indent(modules.get(file).body)}\n  }\n`
  }
  text += `\n  const renderer = __req(${JSON.stringify(rel(entry))})\n  global.TylixDocuments = { version: renderer.version, handle: renderer.handle }\n})(globalThis)\n`
  return { text, modules: order.length }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { text, modules } = await bundle()
  if (process.argv.includes('--check')) {
    const committed = await fs.readFile(out, 'utf8').catch(() => '')
    if (committed !== text) {
      console.error('packages/cli/renderer/documents.js is out of date: run node scripts/bundle-renderer.mjs')
      process.exit(1)
    }
    console.log(`✔ packages/cli/renderer/documents.js is up to date (${modules} modules)`)
  } else {
    await fs.mkdir(path.dirname(out), { recursive: true })
    await fs.writeFile(out, text)
    console.log(`Wrote ${path.relative(root, out)}: ${modules} modules, ${Math.round(text.length / 1024)} KB`)
  }
}
