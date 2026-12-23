// Which file a component tag means. A page can use, without importing it:
// every .tyx file under app/pages/components by its file name (loadComponents
// in the CLI), and what those components import. An import in the file
// itself comes first.
import fs from 'node:fs'
import path from 'node:path'

const pascal = (s) => s.split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join('')

// name -> file. Of files with one name the shallowest has it; when two are
// equally deep neither does, and each is also there with its folders in
// front: admin/Card.tyx is AdminCard.
export function componentRegistry(root, files) {
  const dir = path.join(root, 'app', 'pages', 'components') + path.sep
  const groups = new Map()
  for (const file of files) {
    if (!file.startsWith(dir) || !file.endsWith('.tyx')) continue
    const segments = file.slice(dir.length).split(path.sep)
    const base = segments.pop().replace(/\.tyx$/, '')
    if (!groups.has(base)) groups.set(base, [])
    groups.get(base).push({ file, segments })
  }
  const out = new Map()
  for (const [base, group] of groups) {
    group.sort((a, b) => a.segments.length - b.segments.length || a.file.localeCompare(b.file))
    if (group.length === 1 || group[1].segments.length > group[0].segments.length) out.set(base, group[0].file)
  }
  for (const [base, group] of groups) {
    if (group.length < 2) continue
    for (const g of group) {
      const name = g.segments.map(pascal).join('') + base
      if (g.segments.length && !out.has(name)) out.set(name, g.file)
    }
  }
  return out
}

// name -> { specifier, file } for the component packages the app depends
// on (a tylix-components.json at the package's root), such as tylix-icons.
const packageCache = new Map() // root -> { key, components }
export function packageComponents(root) {
  let text
  try {
    text = fs.readFileSync(path.join(root, 'package.json'), 'utf-8')
  } catch {
    return new Map()
  }
  const hit = packageCache.get(root)
  if (hit?.text === text) return hit.components
  const components = new Map()
  let names = []
  try {
    const pkg = JSON.parse(text)
    names = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })
  } catch {
    return hit?.components ?? components
  }
  for (const specifier of names) {
    const dir = packageDir(specifier, root)
    if (!dir) continue
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'tylix-components.json'), 'utf-8'))
      for (const [name, rel] of Object.entries(manifest)) {
        if (typeof rel === 'string' && !components.has(name)) components.set(name, { specifier, file: path.join(dir, rel) })
      }
    } catch {
      // Not a component package.
    }
  }
  packageCache.set(root, { text, components })
  return components
}

function packageDir(name, from) {
  let dir = from
  for (;;) {
    const candidate = path.join(dir, 'node_modules', name)
    if (fs.existsSync(path.join(candidate, 'tylix-components.json'))) return candidate
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}
