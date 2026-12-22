import { spawnSync } from 'node:child_process'
import module from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Re-importing the app's files. Node keeps every module it has imported, by
// URL, so an edited file (or one it imports) is only read again under a new
// URL: after refresh(), every file under app/ gets a new ?v=.
//   Node before 22.15 has no hook for that; only the file asked for is
//   read again there.
let version = 0
let hooked = false

export function refreshAppModules(baseDir) {
  version++
  if (hooked || typeof module.registerHooks !== 'function') return
  hooked = true
  const root = `${pathToFileURL(path.join(baseDir, 'app')).href}/`
  module.registerHooks({
    resolve(specifier, context, next) {
      const found = next(specifier, context)
      if (!found.url?.startsWith(root) || found.url.includes('/node_modules/')) return found
      const url = new URL(found.url)
      url.searchParams.set('v', version)
      return { ...found, url: url.href }
    },
  })
}

// The URL to import a file of the app from.
export function appModuleUrl(file) {
  const { href } = pathToFileURL(file)
  return version > 0 ? `${href}?v=${version}` : href
}

// Where in the app an import error happened, as "app/models/Post.js:3", or
// null. `file` is the file that was being imported.
export function errorPlace(err, file, baseDir) {
  const inApp = (target, line) => {
    const relative = path.relative(baseDir, target)
    return relative.startsWith('..') || path.isAbsolute(relative) || relative.includes('node_modules') ? null : `${relative}:${line}`
  }
  // Node's syntax errors don't say where in a form code can read;
  // `node --check` prints it.
  if (err instanceof SyntaxError && /\.m?js$/.test(file)) {
    const { stderr } = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', timeout: 5000 })
    const line = /:(\d+)\s*$/m.exec(String(stderr).split('\n')[0])
    if (line) return inApp(file, line[1])
  }
  // A stack frame, or esbuild's "/path/Post.ts:3:8: ERROR: ..." (TypeScript).
  for (const text of [err?.stack, err?.message]) {
    for (const m of String(text ?? '').matchAll(/(file:\/\/[^\s():]+|(?:[A-Za-z]:)?[\\/][^\s():?]+)(?:\?[^\s():]*)?:(\d+)/g)) {
      let target = m[1]
      try {
        if (target.startsWith('file:')) target = fileURLToPath(target.replace(/\?.*$/, ''))
      } catch {
        continue
      }
      const place = inApp(target, m[2])
      if (place) return place
    }
  }
  return null
}
