import { detectLanguage, loadConfig } from '@tylix/shared'
import {
  createAdapter,
  ConnectionManager,
  ensureDatabaseExists,
} from '@tylix/orm'

export async function bootstrapDatabase(cwd = process.cwd()) {
  const language = await detectLanguage(cwd)
  const config = await loadConfig(cwd, language)
  await ensureDatabaseExists(config.database)
  const adapter = createAdapter(config.database)
  await adapter.connect()
  ConnectionManager.setAdapter(adapter)
  return adapter
}

// Closes what bootstrapDatabase opened. A one-off command calls it when it
// is done: an open MySQL or PostgreSQL pool would keep the process running.
export async function closeDatabase() {
  let adapter
  try {
    adapter = ConnectionManager.getAdapter()
  } catch {
    return // nothing was opened
  }
  await Promise.resolve(adapter.close?.()).catch(() => {})
  ConnectionManager.reset()
}
