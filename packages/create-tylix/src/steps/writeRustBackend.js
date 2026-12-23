import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const TEMPLATES = path.resolve(__dirname, '..', 'templates', 'rust')
const MONOREPO_CRATES = path.resolve(__dirname, '..', '..', '..', '..', 'crates')
const REPOSITORY = 'https://github.com/tylixjs/tylix'

const FILES = [
  'build.rs',
  'src/main.rs',
  'src/routes/mod.rs',
  'src/routes/posts.rs',
  'src/routes/uploads.rs',
  'src/jobs/mod.rs',
  'src/jobs/send_welcome_email.rs',
  'src/seeders/mod.rs',
  'src/schedule.rs',
  'src/tests.rs',
]

// A Cargo package name from the project name: lowercase letters, digits,
// "-" and "_", starting with a letter.
export function crateName(projectName) {
  const name = String(projectName)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/-+$/, '')
  return name || 'app'
}

// The tylix crates from this checkout when create-tylix runs from it (or
// TYLIX_LOCAL=1), else from the repository at this version's tag: the npm
// packages and the crates are released together and have one version
// (scripts/release.mjs publishes only once the tag is there).
async function dependency(crate) {
  const local = process.env.TYLIX_LOCAL === '1' || process.env.TYLIX_RUST_PATH
  if (local) {
    const dir = process.env.TYLIX_RUST_PATH ?? MONOREPO_CRATES
    return `{ path = ${JSON.stringify(path.join(dir, crate))} }`
  }
  const { version } = JSON.parse(await fs.readFile(path.resolve(__dirname, '..', '..', 'package.json'), 'utf8'))
  return `{ git = "${REPOSITORY}", tag = "v${version}" }`
}

// server/: the app's API in Rust (backend: "rust" in tylix.config). It
// serves the same routes the Node starter has (auth, posts, uploads), so
// the starter's pages work on it unchanged.
export async function writeRustBackend(config) {
  const targetDir = path.join(process.cwd(), config.projectName)
  const serverDir = path.join(targetDir, 'server')
  for (const dir of ['routes', 'jobs', 'seeders']) {
    await fs.mkdir(path.join(serverDir, 'src', dir), { recursive: true })
  }

  const manifest = (await fs.readFile(path.join(TEMPLATES, 'Cargo.toml.template'), 'utf8'))
    .replace('__CRATE__', crateName(config.projectName))
    .replace('__TYLIX__', await dependency('tylix'))
    .replace('__TYLIX_PAGES__', await dependency('tylix-pages'))
  await fs.writeFile(path.join(serverDir, 'Cargo.toml'), manifest)
  for (const file of FILES) {
    await fs.copyFile(path.join(TEMPLATES, file), path.join(serverDir, file))
  }

  const gitignore = path.join(targetDir, '.gitignore')
  const current = await fs.readFile(gitignore, 'utf8').catch(() => '')
  if (!current.includes('server/target')) {
    await fs.writeFile(gitignore, `${current.replace(/\n*$/, '\n')}\n# Rust build output\nserver/target/\n`)
  }
  return serverDir
}

// The Node code an app with backend: "rust" never runs. Its API, jobs,
// seeders, scheduled tasks and mail are in server/; createApp skips
// app/routes and app/Features when the API is the Rust binary. The
// starter's generators (make:auth, the Post feature) and the shared
// project structure still write these, so they are removed once those have
// run. Migrations stay: `tylix migrate` runs them for both backends.
export const NODE_API_PATHS = ['app/routes', 'app/controllers', 'app/validators', 'app/middleware', 'app/Features', 'tests']
export const NODE_ONLY_PATHS = [
  ...NODE_API_PATHS,
  'app/models',
  'app/observers',
  'app/traits',
  'app/jobs',
  'app/mail',
  'app/seeders',
  'app/schedule.ts',
  'app/schedule.js',
]

// A hosted frontend's login, register and password pages import their
// form rules from app/validators/AuthValidator (the same rules the API
// applies), so that one file stays.
const FRONTEND_KEEPS = /^AuthValidator\.(ts|js)$/

export async function pruneNodeApi(config) {
  const targetDir = path.join(process.cwd(), config.projectName)
  const hosted = config.frontend && config.frontend !== 'tylix'
  for (const relative of NODE_ONLY_PATHS) {
    const full = path.join(targetDir, relative)
    if (hosted && relative === 'app/validators') {
      const entries = await fs.readdir(full).catch(() => [])
      for (const name of entries) {
        if (!FRONTEND_KEEPS.test(name)) await fs.rm(path.join(full, name), { recursive: true, force: true })
      }
      continue
    }
    await fs.rm(full, { recursive: true, force: true })
  }
}
