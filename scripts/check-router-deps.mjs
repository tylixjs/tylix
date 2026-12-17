// The router's dependency policy (docs/roadmap/ROUTER.md, section 3):
// nothing third-party in what the router ships.
//
// Checks:
// - packages/router has no dependencies, optional dependencies or bundled
//   dependencies. Only peer dependencies on the frameworks its adapters
//   bind to (React, Vue, Svelte, Angular) are allowed.
// - Its source imports only relative files, node: built-ins and @tylix/*
//   packages.
// - The tools in the policy's scope (DevTools, the VS Code extension, the
//   language server) use no third-party package beyond the known ones
//   listed below. Those are waiting for gate RG10, which decides whether
//   each one is removed or kept as an exception.
//
//   node scripts/check-router-deps.mjs

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const problems = []
const read = (rel) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'))

// ---- packages/router ----
const FRAMEWORKS = new Set(['react', 'react-dom', 'vue', 'svelte', '@angular/core', '@angular/common'])
const router = read('packages/router/package.json')
for (const key of ['dependencies', 'optionalDependencies', 'bundleDependencies', 'bundledDependencies']) {
  const names = Object.keys(router[key] ?? {})
  if (names.length) problems.push(`packages/router: "${key}" must be empty, has ${names.join(', ')}`)
}
for (const name of Object.keys(router.peerDependencies ?? {})) {
  if (!FRAMEWORKS.has(name)) problems.push(`packages/router: peer dependency "${name}" is not a framework an adapter binds to`)
}

const IMPORT = /(?:^|[\s;])(?:import|export)\s[^'"`]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s+['"]([^'"]+)['"]/gm
function* sources(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) yield* sources(full)
    else if (/\.(m?js|ts)$/.test(entry.name) && !/\.test\.m?js$/.test(entry.name)) yield full
  }
}
for (const file of sources(path.join(root, 'packages/router/src'))) {
  const text = fs.readFileSync(file, 'utf8')
  for (const m of text.matchAll(IMPORT)) {
    const spec = m[1] ?? m[2] ?? m[3]
    // A framework's subpath ('svelte/store', 'vue/jsx') is the framework.
    const pkg = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]
    const allowed = spec.startsWith('.') || spec.startsWith('node:') || spec.startsWith('@tylix/') || FRAMEWORKS.has(pkg)
    if (!allowed) problems.push(`${path.relative(root, file)}: imports "${spec}"`)
  }
}

// ---- tools in scope ----
// Known third-party packages, awaiting RG10 (keep or replace each).
const KNOWN = {
  'devtools/extension': [],
  'editors/vscode': ['@vscode/vsce', 'esbuild', 'vscode-languageclient', 'vscode-oniguruma', 'vscode-textmate'],
  'packages/language-server': ['vscode-languageserver', 'vscode-languageserver-textdocument'],
}
for (const [dir, known] of Object.entries(KNOWN)) {
  const pkg = read(`${dir}/package.json`)
  const all = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]
  for (const name of all) {
    if (name.startsWith('@tylix/') || name.startsWith('@types/') || known.includes(name)) continue
    problems.push(`${dir}: "${name}" is new third-party code (an exception needs an RFC addendum)`)
  }
}

if (problems.length) {
  console.error(`Router dependency policy: ${problems.length} problem(s)\n  ${problems.join('\n  ')}`)
  process.exit(1)
}
const pending = Object.values(KNOWN).flat().length
console.log(`router dependency policy: packages/router has no third-party code; ${pending} known tool dependencies await RG10`)
