import { normalizeDatabaseError } from './adapters/DatabaseError.js'
import { mysqlConnectionOptions } from './adapters/mysqlConnection.js'

// Database drivers are imported when they are first used, so an app only
// loads the one it is configured for (loading pg, mysql2 and mongodb on
// every boot cost ~300 ms of startup).
const loadPg = async () => (await import('pg')).default
const loadMysql = async () => (await import('mysql2/promise')).default

export async function ensureDatabaseExists(databaseConfig) {
  const { driver, readOnly } = databaseConfig
  // Read-only: nothing may be created. A missing database fails on connect.
  if (readOnly) return
  if (driver === 'postgres') {
    await ensurePostgresDatabase(databaseConfig)
  } else if (driver === 'cockroach') {
    await ensureCockroachDatabase(databaseConfig)
  } else if (driver === 'mysql' || driver === 'mariadb') {
    await ensureMysqlDatabase(databaseConfig)
  }
  // sqlite: the file is created automatically on connect, nothing to do here.
  // mongodb: databases/collections are created lazily on first write, nothing to do here.
}

async function ensurePostgresDatabase({
  connectionString,
  host,
  port,
  user,
  password,
  database,
}) {
  // A connection string can already point at a specific target db and
  // may not even include a "postgres" admin database to fall back to --
  // safest to skip auto-create rather than guess at rewriting it.
  if (connectionString) return

  const pg = await loadPg()
  const adminPool = new pg.Pool({
    host,
    port,
    user,
    password,
    database: 'postgres',
  })
  try {
    const { rows } = await adminPool.query(
      'SELECT 1 FROM pg_database WHERE datname = $1',
      [database],
    )
    if (rows.length === 0) {
      // Postgres doesn't support "CREATE DATABASE IF NOT EXISTS", and
      // database names can't be parameterized -- quote defensively.
      await adminPool.query(`CREATE DATABASE "${database.replace(/"/g, '""')}"`)
    }
  } finally {
    await adminPool.end()
  }
}

async function ensureMysqlDatabase({ driver, database, ...config }) {
  const mysql = await loadMysql()
  const options = await mysqlConnectionOptions(config)
  const connection = await mysql.createConnection(options).catch((err) => {
    throw normalizeDatabaseError(driver, err)
  })
  try {
    await connection.query(
      `CREATE DATABASE IF NOT EXISTS \`${database.replace(/`/g, '``')}\``,
    )
  } finally {
    await connection.end()
  }
}

// CockroachDB has CREATE DATABASE IF NOT EXISTS, and every cluster has a
// "defaultdb" to connect to first.
async function ensureCockroachDatabase({ connectionString, host, port = 26257, user = 'root', password, database, ssl }) {
  if (connectionString || !database) return
  const pg = await loadPg()
  const client = new pg.Client({ host, port, user, password, database: 'defaultdb', ...(ssl !== undefined ? { ssl } : {}) })
  await client.connect()
  try {
    await client.query(`CREATE DATABASE IF NOT EXISTS "${database.replace(/"/g, '""')}"`)
  } finally {
    await client.end()
  }
}
