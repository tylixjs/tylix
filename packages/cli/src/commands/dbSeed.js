import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { detectLanguage } from '@tylix/shared'
import { bootstrapDatabase, closeDatabase } from '../bootstrap.js'

// Runs the app's seeders. In an app with a compiled backend (Rust, Go,
// Java), the ones its binary registers (Rust: App::seeders()) run first
// (`--class Name` runs just that one), then app/seeders/DatabaseSeeder.
// {ts,js} if the app still has it (apps made before 2.4, make:permissions'
// PermissionSeeder).
export async function dbSeed({ only = null } = {}) {
  const baseDir = process.cwd()
  const language = await detectLanguage(baseDir)
  const ext = language === 'typescript' ? 'ts' : 'js'
  const seederPath = path.join(baseDir, 'app', 'seeders', `DatabaseSeeder.${ext}`)
  const exists = await fs
    .access(seederPath)
    .then(() => true)
    .catch(() => false)

  const { backendApp, runBinary } = await import('../server/backends/compiled.js')
  const backend = await backendApp(baseDir)
  if (backend) {
    const names = backend.description.seeders ?? []
    if (names.length) {
      const code = await runBinary(baseDir, backend.bin, ['db:seed', ...(only ? ['--class', only] : [])])
      if (code !== 0) process.exit(code)
      if (only || !exists) return
    } else if (!exists) {
      console.error(`No seeders: ${backend.driver.hints.seeders}.`)
      process.exit(1)
    }
  }

  if (!exists) {
    console.error(`No seeder found at app/seeders/DatabaseSeeder.${ext}`)
    process.exit(1)
  }
  if (only) {
    console.error(`--class picks one of the seeders a compiled backend (Rust, Go, Java) registers; app/seeders/DatabaseSeeder.${ext} runs as a whole.`)
    process.exit(1)
  }

  await bootstrapDatabase()
  const mod = await import(pathToFileURL(seederPath).href)
  try {
    await mod.seed()
  } finally {
    await closeDatabase()
  }
  console.log('✔ Database seeded')
}
