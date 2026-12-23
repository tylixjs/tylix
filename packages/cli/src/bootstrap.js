import { detectLanguage, loadConfig } from '@tylix/shared'
import {
  createAdapter,
  ConnectionManager,
  ensureDatabaseExists,
  useDatabase,
} from '@tylix/orm'

// `limits: false` leaves out DATABASE_QUERY_TIMEOUT_MS: a migration may take
// as long as it needs.
export async function bootstrapDatabase(cwd = process.cwd(), { limits = true } = {}) {
  const language = await detectLanguage(cwd)
  const config = await loadConfig(cwd, language)
  await ensureDatabaseExists(config.database)
  if (!limits) delete config.database.queryTimeoutMs
  const adapter = createAdapter(config.database)
  await adapter.connect()
  return useDatabase(adapter, config.database, createAdapter)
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
