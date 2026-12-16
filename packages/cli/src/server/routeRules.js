// app/types/api.rules.json: every validated route's rules, written by
// writeRouteClient (tylix dev, tylix routes:types, tylix build). Pages
// with `form signup from POST /api/signup` compile their fields from it,
// so the compiler gets it as the `routeRules` language option.
import fs from 'node:fs'
import path from 'node:path'
import { ROUTE_RULES_FILE } from '../commands/routesTypes.js'

const cache = new Map() // file -> { mtimeMs, size, rules }

// The file's rules, re-read when it changes; null while there is none
// (or it isn't valid JSON: the next write fixes it).
export function readRouteRules(baseDir) {
  const file = path.join(baseDir, ROUTE_RULES_FILE)
  let stat
  try {
    stat = fs.statSync(file)
  } catch {
    cache.delete(file)
    return null
  }
  const hit = cache.get(file)
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.rules
  let rules = null
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && parsed.routes && typeof parsed.routes === 'object') rules = parsed
  } catch {
    rules = null
  }
  cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, rules })
  return rules
}

// The compiler options with `routeRules` read from the file each time
// they are used, so dev picks up a backend's new rules without a restart.
export function withRouteRules(compilerOptions, baseDir) {
  const options = { ...(compilerOptions ?? {}) }
  Object.defineProperty(options, 'routeRules', {
    enumerable: true,
    configurable: true,
    get: () => readRouteRules(baseDir) ?? undefined,
  })
  return options
}
