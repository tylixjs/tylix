// npm run test:vscode: installs nothing, opens a small app in the VS Code on
// this machine with an empty profile of its own, runs suite.cjs in it and
// closes it. Build first. VSCODE_BIN is VS Code's program itself, not the
// `code` command, which returns before the window is done.
//
// Headless by default; HEADED=1 shows the window.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

function findVsCode() {
  if (process.env.VSCODE_BIN) return process.env.VSCODE_BIN
  const known = {
    linux: ['/usr/share/code/code', '/opt/visual-studio-code/code', '/snap/code/current/usr/share/code/code'],
    darwin: ['/Applications/Visual Studio Code.app/Contents/MacOS/Electron', '/Applications/Visual Studio Code.app/Contents/MacOS/Code'],
    win32: [path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code', 'Code.exe')],
  }
  const found = (known[process.platform] ?? []).find((f) => fs.existsSync(f))
  if (!found) throw new Error('VS Code was not found: set VSCODE_BIN to its program.')
  return found
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-vscode-'))
const app = path.join(tmp, 'app-under-test')
const files = {
  'package.json': '{"type":"module"}',
  'tylix.config.js': 'export default { backend: "go" }\n',
  'server/go.mod': 'module app\n\ngo 1.21\n',
  'server/go.sum': '',
  'server/main.go': 'package main\n\nfunc main() {\n\tmissing()\n}\n',
  'app/routes/posts.js': 'export default (router) => {\n  router.get("/api/posts", (req, res) => res.json([]))\n}\n',
  'app/pages/components/Card.tyx': 'component Card\n\nprops\n  title: string\n\ntemplate\n  <b>{{ title }}</b>\n',
  'app/pages/Index.tyx':
    'page Index\n\ntype Row = { id: number, title: string }\n\nstate\n  rows(Row[]): []\n\nload\n  posts: GET "/api/posts"\n\ntemplate\n  <Crad title="x" />\n{{#each row in rows}}<p >{{ row.id }}</p>{{/each}}\n\nstyle scoped\np { color: ; }\n',
}
for (const [rel, text] of Object.entries(files)) {
  fs.mkdirSync(path.dirname(path.join(app, rel)), { recursive: true })
  fs.writeFileSync(path.join(app, rel), text)
}

// The app's own `tylix`: this repository's.
const PACKAGES = path.resolve(HERE, '..', '..', '..', '..', 'packages')
fs.mkdirSync(path.join(app, 'node_modules', '@tylix'), { recursive: true })
fs.mkdirSync(path.join(app, 'node_modules', '.bin'))
for (const name of fs.readdirSync(PACKAGES)) fs.symlinkSync(path.join(PACKAGES, name), path.join(app, 'node_modules', '@tylix', name), 'junction')
fs.writeFileSync(path.join(app, 'node_modules', '.bin', 'tylix'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(PACKAGES, 'cli', 'src', 'index.js')}" "$@"\n`, { mode: 0o755 })

const args = [
  app,
  `--extensionDevelopmentPath=${path.resolve(HERE, '..', '..')}`,
  `--extensionTestsPath=${path.join(HERE, 'suite.cjs')}`,
  `--user-data-dir=${path.join(tmp, 'user')}`,
  `--extensions-dir=${path.join(tmp, 'extensions')}`,
  '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-updates', '--disable-telemetry', '--disable-gpu', '--no-sandbox',
  ...(process.env.HEADED ? [] : ['--ozone-platform=headless']),
]
// Started from a terminal inside VS Code, its variables would reach the
// window that is already open.
const hasGo = process.platform !== 'win32' && spawnSync('go', ['version']).status === 0
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('VSCODE_') && k !== 'ELECTRON_RUN_AS_NODE'))
const child = spawn(findVsCode(), args, { env: { ...env, TYLIX_TEST_GO: hasGo ? '1' : '' }, stdio: ['ignore', 'pipe', 'pipe'] })
let output = ''
for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => (output += d))
const timer = setTimeout(() => child.kill(), 60_000)
const code = await new Promise((resolve) => child.on('close', resolve))
clearTimeout(timer)
const ran = output.split('\n').filter((l) => /^(ok|not ok) - /.test(l))
console.log(process.env.VERBOSE || !ran.length ? output.slice(-6000) : ran.join('\n'))
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
process.exit(code === 0 && ran.length > 0 ? 0 : 1)
