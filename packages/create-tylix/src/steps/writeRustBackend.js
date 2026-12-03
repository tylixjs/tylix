import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const TEMPLATES = path.resolve(__dirname, '..', 'templates', 'rust')
const MONOREPO_CRATES = path.resolve(__dirname, '..', '..', '..', '..', 'crates')
const REPOSITORY = 'https://github.com/tylixjs/tylix'

const FILES = ['build.rs', 'src/main.rs', 'src/routes/mod.rs', 'src/routes/posts.rs', 'src/routes/uploads.rs']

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
// TYLIX_LOCAL=1), else from the repository: they are not on crates.io yet.
function dependency(crate) {
  const local = process.env.TYLIX_LOCAL === '1' || process.env.TYLIX_RUST_PATH
  if (local) {
    const dir = process.env.TYLIX_RUST_PATH ?? MONOREPO_CRATES
    return `{ path = ${JSON.stringify(path.join(dir, crate))} }`
  }
  return `{ git = "${REPOSITORY}", branch = "main" }`
}

// server/: the app's API in Rust (backend: "rust" in tylix.config). It
// serves the same routes the Node starter has (auth, posts, uploads), so
// the starter's pages work on it unchanged.
export async function writeRustBackend(config) {
  const targetDir = path.join(process.cwd(), config.projectName)
  const serverDir = path.join(targetDir, 'server')
  await fs.mkdir(path.join(serverDir, 'src', 'routes'), { recursive: true })

  const manifest = (await fs.readFile(path.join(TEMPLATES, 'Cargo.toml.template'), 'utf8'))
    .replace('__CRATE__', crateName(config.projectName))
    .replace('__TYLIX__', dependency('tylix'))
    .replace('__TYLIX_PAGES__', dependency('tylix-pages'))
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

// The Node API code an app with backend: "rust" never runs: createApp
// skips app/routes and app/Features when the API is the Rust binary. The
// starter's generators (make:auth, the Post feature) still write these
// next to the models and migrations the Rust app does use, so they are
// removed once those have run. app/models, app/jobs, app/mail, seeders
// and migrations stay: tylix migrate, db:seed, tinker and the Node queue
// worker (SendWelcomeEmail) run them for both backends.
export const NODE_API_PATHS = ['app/routes', 'app/controllers', 'app/validators', 'app/middleware', 'app/Features', 'tests']

export async function pruneNodeApi(config) {
  const targetDir = path.join(process.cwd(), config.projectName)
  for (const relative of NODE_API_PATHS) {
    await fs.rm(path.join(targetDir, relative), { recursive: true, force: true })
  }
}
