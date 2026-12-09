import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const TEMPLATES = path.resolve(__dirname, '..', 'templates', 'go')
const MONOREPO_GO = path.resolve(__dirname, '..', '..', '..', '..', 'go')
export const TYLIX_GO = 'github.com/tylixjs/tylix/go'

const FILES = ['main.go', 'main_test.go', 'routes/routes.go', 'routes/posts.go', 'routes/uploads.go', 'jobs/jobs.go', 'jobs/send_welcome_email.go', 'seeders/seeders.go', 'schedule/schedule.go']

// A Go module path from the project name: lowercase letters, digits, "-"
// and "_", starting with a letter. It is also the binary's name.
export function moduleName(projectName) {
  const name = String(projectName)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/-+$/, '')
  return name || 'app'
}

// The tylix Go module from this checkout when create-tylix runs from it
// (TYLIX_LOCAL=1, or TYLIX_GO_PATH), else null: fetchGoModules gets it
// from the repository (it is not tagged yet).
function localModule() {
  if (process.env.TYLIX_GO_PATH) return path.resolve(process.env.TYLIX_GO_PATH)
  if (process.env.TYLIX_LOCAL === '1') return MONOREPO_GO
  return null
}

// What `tylix-pack --empty` writes: the pack a development build embeds
// (main.go's //go:embed needs the file before the first build, for go vet,
// go test and the editor too).
export function emptyPack() {
  const index = Buffer.from('{"version":1,"dictionary":null,"files":{},"mounts":[]}')
  const head = Buffer.alloc(16)
  head.write('TYLIXPK\x01', 0, 'latin1')
  head.writeBigUInt64LE(BigInt(index.length), 8)
  return Buffer.concat([head, index])
}

// server/: the app's API in Go (backend: "go" in tylix.config). It serves
// the same routes the Node starter has (auth, posts, uploads), so the
// starter's pages work on it unchanged.
export async function writeGoBackend(config) {
  const targetDir = path.join(process.cwd(), config.projectName)
  const serverDir = path.join(targetDir, 'server')
  for (const dir of ['routes', 'jobs', 'seeders', 'schedule']) await fs.mkdir(path.join(serverDir, dir), { recursive: true })

  const module = moduleName(config.projectName)
  const local = localModule()
  const require = local
    ? `\nrequire ${TYLIX_GO} v0.0.0\n\nreplace ${TYLIX_GO} => ${JSON.stringify(local)}\n`
    : ''
  const manifest = (await fs.readFile(path.join(TEMPLATES, 'go.mod.template'), 'utf8'))
    .replace('__MODULE__', module)
    .replace('__REQUIRE__\n', require)
  await fs.writeFile(path.join(serverDir, 'go.mod'), manifest)
  for (const file of FILES) {
    const text = await fs.readFile(path.join(TEMPLATES, file), 'utf8')
    await fs.writeFile(path.join(serverDir, file), text.replaceAll('__MODULE__', module))
  }
  await fs.writeFile(path.join(serverDir, 'tylix.pack'), emptyPack())

  const gitignore = path.join(targetDir, '.gitignore')
  const current = await fs.readFile(gitignore, 'utf8').catch(() => '')
  if (!current.includes('server/bin')) {
    await fs.writeFile(gitignore, `${current.replace(/\n*$/, '\n')}\n# Go build output\nserver/bin/\nserver/tylix.pack\n`)
  }
  return serverDir
}

// Fetches the tylix module (from the repository unless it is local) and
// writes go.sum. Needs Go and, for the repository, the network; when it
// fails the first `tylix dev` runs go mod tidy instead.
export async function fetchGoModules(config) {
  const serverDir = path.join(process.cwd(), config.projectName, 'server')
  const go = (args) => {
    const result = spawnSync('go', args, { cwd: serverDir, encoding: 'utf8' })
    if (result.error) throw new Error('Go was not found. Install Go 1.26 or newer from https://go.dev/dl.')
    if (result.status !== 0) throw new Error((result.stderr || result.stdout).trim())
  }
  if (!localModule()) go(['get', `${TYLIX_GO}@main`])
  go(['mod', 'tidy'])
}

export function fetchGoModulesHint(config) {
  const get = localModule() ? '' : `go get ${TYLIX_GO}@main && `
  return `The Go modules were not fetched. Run "cd ${config.projectName}/server && ${get}go mod tidy".`
}
