import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { detectLanguage } from '@tylix/shared'
import { bootstrapDatabase, closeDatabase } from '../bootstrap.js'

export async function dbSeed() {
  const baseDir = process.cwd()
  await bootstrapDatabase()

  const language = await detectLanguage(baseDir)
  const ext = language === 'typescript' ? 'ts' : 'js'
  const seederPath = path.join(
    baseDir,
    'app',
    'seeders',
    `DatabaseSeeder.${ext}`,
  )
  const exists = await fs
    .access(seederPath)
    .then(() => true)
    .catch(() => false)
  if (!exists) {
    console.error(`No seeder found at app/seeders/DatabaseSeeder.${ext}`)
    process.exit(1)
  }

  const mod = await import(pathToFileURL(seederPath).href)
  try {
    await mod.seed()
  } finally {
    await closeDatabase()
  }
  console.log('✔ Database seeded')
}
