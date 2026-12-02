import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

// TypeScript is a ~9 MB CommonJS file that takes ~400 ms to load. It is
// required on first use instead of imported at the top of a module, so
// `tylix dev`, `tylix start` and every CLI command that never checks or
// transpiles anything start without it.
export function loadTypescript() {
  return require('typescript')
}

// The installed version, read without loading the compiler (cache keys).
export function typescriptVersion() {
  try {
    return require('typescript/package.json').version
  } catch {
    return 'unknown'
  }
}
