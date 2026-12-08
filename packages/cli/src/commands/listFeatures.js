import fs from 'node:fs/promises'
import path from 'node:path'

// A compiled backend (Rust, Go, Java) has no app/Features: its features are
// the routes its binary registers (make:feature writes one route file per
// resource), grouped by the first segment after /api.
export function groupRoutes(routes) {
  const groups = new Map()
  for (const route of routes) {
    const [, first = '', second = ''] = route.pattern.split('/')
    const name = first === 'api' ? second.replace(/^:.*/, '') || '/' : `/${first}`
    if (!groups.has(name)) groups.set(name, [])
    groups.get(name).push(route)
  }
  return groups
}

async function listBackendFeatures(backend) {
  const groups = groupRoutes(backend.description.routes)
  const { label } = backend.driver
  if (groups.size === 0) {
    console.log(`\nNo routes: the ${label} backend registers none yet.\n`)
    return
  }
  console.log(`\nFeatures (${groups.size}, from the ${label} backend's routes):\n`)
  for (const [name, routes] of groups) {
    console.log(`  ${name}`)
    const width = Math.max(...routes.map((r) => r.pattern.length))
    for (const r of routes) {
      const notes = [r.permission ? `🔑 ${r.permission}` : r.auth ? '🔒 auth' : '', r.body ? `body: ${r.body}` : '', r.response && r.response !== 'unknown' ? `-> ${r.response}` : '']
      console.log(`    ${r.method.padEnd(6)} ${r.pattern.padEnd(width)}  ${notes.filter(Boolean).join('  ')}`.trimEnd())
    }
    console.log()
  }
}

export async function listFeatures() {
  const baseDir = process.cwd()
  const { compiledDrivers } = await import('../server/backends/index.js')
  if (compiledDrivers().some((d) => d.present(baseDir))) {
    const { backendApp } = await import('../server/backends/compiled.js')
    const backend = await backendApp(baseDir)
    if (backend) return listBackendFeatures(backend)
  }

  const featuresDir = path.join(baseDir, 'app', 'Features')

  let entries
  try {
    entries = await fs.readdir(featuresDir, { withFileTypes: true })
  } catch (err) {
    if (err.code === 'ENOENT') {
      console.log('\nNo features found (app/Features does not exist yet).\n')
      return
    }
    throw err
  }

  const featureDirs = entries.filter((e) => e.isDirectory())

  if (featureDirs.length === 0) {
    console.log('\nNo features found.\n')
    return
  }

  const manifests = []
  for (const dir of featureDirs) {
    const manifestPath = path.join(featuresDir, dir.name, 'feature.json')
    try {
      const raw = await fs.readFile(manifestPath, 'utf-8')
      manifests.push(JSON.parse(raw))
    } catch {
      manifests.push({ name: dir.name, table: '(no manifest)', fields: [] })
    }
  }

  console.log(`\nFeatures (${manifests.length}):\n`)
  for (const m of manifests) {
    console.log(`  ${m.name}`)
    console.log(`    table:      ${m.table}`)
    console.log(`    controller: ${m.controller ?? '-'}`)
    console.log(`    validator:  ${m.validator ?? '-'}`)
    console.log(`    language:   ${m.language ?? '-'}`)
    console.log(`    auth:       ${Boolean(m.auth)}`)
    console.log(
      `    fields:     ${(m.fields ?? []).map((f) => f.name).join(', ') || '-'}`,
    )
    console.log()
  }
}
