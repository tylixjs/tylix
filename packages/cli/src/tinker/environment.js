import path from 'node:path'
import { loadConfig, loadEnv } from '@tylix/shared'

// Which app and database a Tinker session is on, and what it may do there
// (docs/roadmap/TINKER.md, T1 and T2):
//
//   tylix tinker                         development: reads and writes
//   tylix tinker --read-only             the database refuses writes
//   tylix tinker --production            production, read-only
//   tylix tinker --production --write    production, asks before deletes
//   --connection <url>                   another database (or a user with
//   TINKER_DATABASE_URL                  fewer rights) than the app's

const SQL_PORTS = { mysql: '3306', mariadb: '3306', postgres: '5432', cockroach: '26257' }

// The DATABASE_* variables for a URL. Set in the environment, they count
// for everything this session opens: the app, and a Rust or Go backend.
// `current` is the app's driver: MariaDB and CockroachDB take mysql:// and
// postgresql:// URLs too.
export function connectionVariables(url, current, baseDir = process.cwd()) {
  const sqlite = /^(?:sqlite|file):(?:\/\/)?(.+)$/i.exec(url)
  if (sqlite) return { DATABASE_DRIVER: 'sqlite', DATABASE_FILENAME: path.resolve(baseDir, sqlite[1]) }
  let u
  try {
    u = new URL(url)
  } catch {
    // Never print the URL: it may hold a password.
    throw new Error('The connection must be a URL, such as postgresql://user:password@host/name or sqlite:copy.sqlite.')
  }
  const scheme = u.protocol.slice(0, -1).toLowerCase()
  const name = decodeURIComponent(u.pathname.slice(1))
  if (scheme === 'mongodb' || scheme === 'mongodb+srv') {
    return { DATABASE_DRIVER: 'mongodb', DATABASE_URL: url, ...(name ? { DATABASE_NAME: name } : {}) }
  }
  if (['postgres', 'postgresql', 'cockroach', 'cockroachdb'].includes(scheme)) {
    const driver = scheme.startsWith('cockroach') || current === 'cockroach' ? 'cockroach' : 'postgres'
    return { DATABASE_DRIVER: driver, DATABASE_URL: url.replace(/^[^:]+/, 'postgresql') }
  }
  if (scheme === 'mysql' || scheme === 'mariadb') {
    const driver = scheme === 'mariadb' || current === 'mariadb' ? 'mariadb' : 'mysql'
    if (!u.hostname || !name) throw new Error(`A ${scheme}:// connection needs a host and a database name: ${scheme}://user:password@host/name.`)
    return {
      DATABASE_DRIVER: driver,
      DATABASE_HOST: u.hostname,
      DATABASE_PORT: u.port || SQL_PORTS[driver],
      DATABASE_USER: decodeURIComponent(u.username),
      DATABASE_PASSWORD: decodeURIComponent(u.password),
      DATABASE_NAME: name,
    }
  }
  throw new Error(`Tinker can't connect to a ${scheme}:// database. Use sqlite, mysql, mariadb, postgresql, cockroach or mongodb.`)
}

// "db.example.com/shop", or the SQLite file. Never a password.
export function databaseLabel(database, baseDir = process.cwd()) {
  if (database.driver === 'sqlite') {
    const relative = path.relative(baseDir, path.resolve(baseDir, database.filename))
    return relative.startsWith('..') ? database.filename : relative
  }
  const url = database.connectionString ?? (database.driver === 'mongodb' ? database.url : null)
  if (!url) return `${database.host}/${database.database}`
  const place = /^[^:]+:\/\/(?:[^@/]*@)?([^/?]*)(?:\/([^?]*))?/.exec(url)
  const host = (place?.[1] ?? '').replace(new RegExp(`:${SQL_PORTS[database.driver]}$`), '')
  return `${host}/${place?.[2] || database.database || ''}`
}

// Reads the settings, applies --connection and decides what this session
// may do. Throws before anything connects.
export async function resolveSession(options, { baseDir, language }) {
  if (options.readOnly && options.write) throw new Error('Choose one: --read-only or --write.')
  await loadEnv(baseDir)
  const url = options.connection ?? process.env.TINKER_DATABASE_URL
  if (url) {
    const { database } = await loadConfig(baseDir, language)
    Object.assign(process.env, connectionVariables(url, database.driver, baseDir))
  }
  let config = await loadConfig(baseDir, language)
  const environment = config.app.env
  const production = environment === 'production'
  const label = databaseLabel(config.database, baseDir)

  if (production && !options.production && !options.readOnly) {
    throw new Error(
      `This is the production database (${label}). Run \`tylix tinker --production\` to continue, or \`--read-only\` to inspect it safely.`,
    )
  }
  const readOnly = Boolean(options.readOnly || config.database.readOnly || (production && !options.write))
  if (readOnly && !config.database.readOnly) {
    // Read by every connection opened from here on, Rust and Go included.
    process.env.TYLIX_DB_READ_ONLY = '1'
    config = await loadConfig(baseDir, language)
  }
  return {
    config,
    environment,
    production,
    readOnly,
    database: label,
    safe: !readOnly && Boolean(options.safe || production),
    // How to get a session that can write, for refusals.
    writeHint: production ? 'Run `tylix tinker --production --write` to change data.' : 'Start Tinker without --read-only to change data.',
  }
}
