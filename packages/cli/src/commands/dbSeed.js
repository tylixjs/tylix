import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { detectLanguage } from '@tylix/shared'
import { bootstrapDatabase, closeDatabase } from '../bootstrap.js'

// Runs the app's seeders. In an app with backend: 'rust', the ones its
// binary registers with App::seeders() run first (`--class Name` runs just
// that one), then app/seeders/DatabaseSeeder.{ts,js} if the app still has
// it (apps made before 2.4, make:permissions' PermissionSeeder).
export async function dbSeed({ only = null } = {}) {
  const baseDir = process.cwd()
  const language = await detectLanguage(baseDir)
  const ext = language === 'typescript' ? 'ts' : 'js'
  const seederPath = path.join(baseDir, 'app', 'seeders', `DatabaseSeeder.${ext}`)
  const exists = await fs
    .access(seederPath)
    .then(() => true)
    .catch(() => false)

  const { hasRustBackend } = await import('../server/rustBackend.js')
  if (hasRustBackend(baseDir)) {
    const { rustBackendApp, runRustCommand } = await import('../server/rustBackend.js')
    const rust = await rustBackendApp(baseDir)
    const names = rust?.description.seeders ?? []
    if (names.length) {
      const code = await runRustCommand(baseDir, rust.bin, ['db:seed', ...(only ? ['--class', only] : [])])
      if (code !== 0) process.exit(code)
      if (only || !exists) return
    } else if (rust && !exists) {
      console.error('No seeders: register them with App::seeders() in server/src/main.rs (see server/src/seeders/mod.rs).')
      process.exit(1)
    }
  }

  if (!exists) {
    console.error(`No seeder found at app/seeders/DatabaseSeeder.${ext}`)
    process.exit(1)
  }
  if (only) {
    console.error(`--class picks one of the seeders a Rust backend registers; app/seeders/DatabaseSeeder.${ext} runs as a whole.`)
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
