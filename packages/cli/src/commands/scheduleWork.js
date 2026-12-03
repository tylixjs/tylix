import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Scheduler } from '@tylix/core'
import { detectLanguage, loadConfig } from '@tylix/shared'
import { bootstrapDatabase } from '../bootstrap.js'
import { configureObservability } from '../server/observability.js'
import { openStore } from '../server/store.js'
import { preparePlugins } from '../server/plugins.js'

// Runs the app's scheduled tasks: in an app with backend: 'rust', the ones
// its binary registers with App::schedule(), else app/schedule.{ts,js}.
export async function scheduleWork() {
  const baseDir = process.cwd()

  const language = await detectLanguage(baseDir)
  const ext = language === 'typescript' ? 'ts' : 'js'
  const schedulePath = path.join(baseDir, 'app', `schedule.${ext}`)

  const exists = await fs
    .access(schedulePath)
    .then(() => true)
    .catch(() => false)

  const { hasRustBackend } = await import('../server/rustBackend.js')
  if (hasRustBackend(baseDir)) {
    const { rustBackendApp, runRustCommand } = await import('../server/rustBackend.js')
    const rust = await rustBackendApp(baseDir)
    if (rust?.description.schedule?.length) {
      if (exists) console.log(`Scheduled tasks come from the Rust backend; app/schedule.${ext} is not run.`)
      process.exit(await runRustCommand(baseDir, rust.bin, ['schedule:work']))
    }
    if (rust && !exists) {
      console.error('Nothing is scheduled: register tasks with App::schedule() in server/src/main.rs (see server/src/schedule.rs).')
      process.exit(1)
    }
  }

  if (!exists) {
    console.error(
      `No app/schedule.${ext} found at ${schedulePath}. Create one exporting an async "schedule(scheduler)" function.`,
    )
    process.exit(1)
  }

  const mod = await import(pathToFileURL(schedulePath).href)
  if (typeof mod.schedule !== 'function') {
    console.error(
      `app/schedule.${ext} must export an async function named "schedule(scheduler)".`,
    )
    process.exit(1)
  }

  await bootstrapDatabase()
  const config = await loadConfig(baseDir, language)
  await preparePlugins(baseDir, config)
  configureObservability(config)
  // Tasks may use the cache or broadcast() to channels: both go through the
  // app's store (STORE_DRIVER), which the web server, queue workers and
  // channel servers share. Without this, they would use a store private to
  // this process.
  await openStore(config, { role: 'schedule' })

  const scheduler = new Scheduler()
  await mod.schedule(scheduler)

  console.log('Scheduler running — checking every 30s for due tasks...\n')
  setInterval(() => scheduler.runDue(), 30_000)
}
