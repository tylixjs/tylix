import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { loadTypescript, typescriptVersion } from './loadTypescript.js'

// Transpiles a single .ts source file to plain, browser-runnable JS.
// Used for app/useApi/*.ts helpers, which get concatenated as raw
// text into the page's inline <script> and executed directly in the
// browser -- unlike pages themselves (which go through
// generatePage/generateTemplate), these files are handed to the
// browser close to verbatim, so any TypeScript syntax in them (type
// annotations, etc.) has to be stripped before they can run there.
//
// transpileModule (not the full typecheckSource/checker path) is
// deliberate here: these are simple, single-file helper functions
// with no cross-file type information to check against, and the
// project's own typecheckPage already covers .tyx pages -- this is
// purely a syntax-stripping step, not a second typechecking pass.
//
// Results are cached on disk (node_modules/.cache/tylix/ts, keyed by the
// source and the TypeScript version), so a server start whose helpers
// haven't changed never loads the TypeScript compiler at all.
const CACHE_DIR = path.join(process.cwd(), 'node_modules', '.cache', 'tylix', 'ts')
let version

function cacheFile(source) {
  version ??= typescriptVersion()
  const hash = crypto.createHash('sha256').update(version).update('\0').update(source).digest('hex')
  return path.join(CACHE_DIR, `${hash.slice(0, 32)}.js`)
}

export function transpileTsToJs(source) {
  const file = cacheFile(source)
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {}

  const ts = loadTypescript()
  const result = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
  })

  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true })
    // Write then rename, so a crash never leaves half a file behind.
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, result.outputText)
    fs.renameSync(tmp, file)
  } catch {
    // Read-only node_modules, full disk: still correct, just not cached.
  }
  return result.outputText
}
