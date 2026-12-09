import fs from 'node:fs/promises'
import path from 'node:path'
import { detectLanguage } from '@tylix/shared'
import { makeRustService, rustCrate } from './makeRust.js'

export async function makeService(name) {
  const baseDir = process.cwd()
  // backend: "rust": a Rust module in server/src/services/.
  const crate = await rustCrate(baseDir)
  if (crate) return makeRustService(name, { baseDir, crate })
  // backend: "go": a Go package in server/services/.
  const { goApp, makeGoService } = await import('./makeGo.js')
  const server = await goApp(baseDir)
  if (server) return makeGoService(name, { baseDir, server })
  const servicesDir = path.join(baseDir, 'app', 'services')
  await fs.mkdir(servicesDir, { recursive: true })

  const language = await detectLanguage(baseDir)
  const ext = language === 'typescript' ? 'ts' : 'js'
  const isTs = language === 'typescript'

  const className = `${name}Service`
  const filePath = path.join(servicesDir, `${className}.${ext}`)

  const source = isTs
    ? `export class ${className} {
  constructor() {}
}
`
    : `export class ${className} {
  constructor() {}
}
`

  await fs.writeFile(filePath, source)

  console.log(`\n✔ Service created: ${path.relative(baseDir, filePath)}\n`)
}
