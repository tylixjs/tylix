// Which file a component tag means, and the components of packages.
import fs from 'node:fs'
import path from 'node:path'

export { componentRegistry } from '@tylix/compiler/src/diagnostics/lint.js'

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
