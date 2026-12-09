#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { scaffold } from './scaffold.js'

// CLI value -> value scaffold.js uses internally.
const CHOICES = {
  language: {
    js: 'javascript',
    javascript: 'javascript',
    ts: 'typescript',
    typescript: 'typescript',
  },
  database: {
    sqlite: 'sqlite',
    mysql: 'mysql',
    mariadb: 'mariadb',
    postgres: 'postgres',
    cockroach: 'cockroach',
    cockroachdb: 'cockroach',
    mongodb: 'mongodb',
  },
  styling: {
    tailwind: 'tailwind',
    'css-modules': 'css-modules',
    sass: 'sass',
    'plain-css': 'plain-css',
  },
  frontend: { tylix: 'tylix', react: 'react', svelte: 'svelte', vue: 'vue', angular: 'angular' },
  'package-manager': { npm: 'npm', pnpm: 'pnpm' },
  backend: { node: 'node', rust: 'rust', go: 'go' },
}

function fail(message) {
  console.error(`Error: ${message}`)
  process.exit(1)
}

function parseCli(argv) {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        yes: { type: 'boolean', short: 'y' },
        language: { type: 'string' },
        database: { type: 'string' },
        'database-user': { type: 'string' },
        'database-password': { type: 'string' },
        auth: { type: 'string' },
        styling: { type: 'string' },
        template: { type: 'string' },
        frontend: { type: 'string' },
        'package-manager': { type: 'string' },
        'no-git': { type: 'boolean' },
        'no-install': { type: 'boolean' },
        pwa: { type: 'boolean' },
        backend: { type: 'string' },
      },
    })
  } catch (err) {
    fail(err.message)
  }

  const { values, positionals } = parsed
  const projectName = positionals[0]

  // Checked before the generic validation so the error says why.
  if (values.database === 'none') {
    fail('Every project includes authentication, which needs a database. Use --database sqlite (or another).')
  }

  const resolved = {}
  for (const [flag, map] of Object.entries(CHOICES)) {
    if (values[flag] === undefined) continue
    if (!Object.hasOwn(map, values[flag])) {
      fail(
        `Invalid --${flag} "${values[flag]}". Allowed: ${Object.keys(map).join(', ')}`,
      )
    }
    resolved[flag] = map[values[flag]]
  }

  // --template is kept so existing scripts still run; every project is
  // the Starter App now.
  if (values.template !== undefined) {
    if (!['starter', 'blank'].includes(values.template)) fail(`Invalid --template "${values.template}". Allowed: starter`)
    if (values.template === 'blank') console.warn('Note: the Blank template was removed; creating the Starter App (delete the pages you do not need).')
  }

  // --auth is kept so existing scripts still run; every project ships
  // with authentication now (the Starter App needs it).
  if (values.auth !== undefined) {
    if (!['yes', 'no'].includes(values.auth)) fail(`Invalid --auth "${values.auth}". Authentication is always included; drop the flag.`)
    if (values.auth === 'no') console.warn('Note: authentication is always included now; ignoring --auth no.')
  }

  const nonInteractive = Boolean(values.yes)
  if (nonInteractive && !projectName) fail('--yes requires a project name.')
  // The Rust backend (rfcs/0001-rust-backend.md) serves native .tyx pages
  // on the SQL databases (not MongoDB).
  if (resolved.backend === 'rust') {
    if (resolved.frontend && resolved.frontend !== 'tylix') fail('--backend rust works with the native .tyx frontend for now. Drop --frontend or use --frontend tylix.')
    if (resolved.database === 'mongodb') fail('--backend rust supports SQLite, PostgreSQL, MySQL, MariaDB and CockroachDB, not MongoDB. Use another --database or drop --backend rust.')
    resolved.frontend = 'tylix'
  }
  // The Go backend (rfcs/0002-go-and-java-backends.md): native .tyx pages,
  // SQLite until step G4 brings the other databases.
  if (resolved.backend === 'go') {
    if (resolved.frontend && resolved.frontend !== 'tylix') fail('--backend go works with the native .tyx frontend for now. Drop --frontend or use --frontend tylix.')
    if (resolved.database && resolved.database !== 'sqlite') fail('--backend go supports SQLite for now. Drop --database or use --database sqlite.')
    resolved.frontend = 'tylix'
    resolved.database = 'sqlite'
  }
  if (resolved.frontend === 'angular' && resolved.language === 'javascript') {
    fail('Angular projects are TypeScript-only (components need decorators). Drop --language or use --language ts.')
  }

  // Keys match the config object built in scaffold.js. Anything left
  // undefined is prompted for, or defaulted when --yes is set.
  const options = {
    nonInteractive,
    language: resolved.language,
    database: resolved.database,
    databaseUser: values['database-user'],
    databasePassword: values['database-password'],
    styling: resolved.styling,
    frontend: resolved.frontend,
    packageManager: resolved['package-manager'],
    gitInit: values['no-git'] ? false : undefined,
    installNow: values['no-install'] ? false : undefined,
    pwa: values.pwa ? true : undefined,
    backend: resolved.backend,
  }

  return { projectName, options }
}

const { projectName, options } = parseCli(process.argv.slice(2))

scaffold({ projectName, options })
  .then(() => {
    // The prompts leave stdin open, which keeps Node alive after a
    // successful scaffold. Exit explicitly so the command returns.
    process.exit(0)
  })
  .catch((err) => {
    console.error('Error:', err.message)
    process.exit(1)
  })