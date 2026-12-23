// Errors of a Rust or Go backend, in Problems: the app's own
// `tylix check --backend` (cargo check, go vet) when one of its files is
// opened the first time and each time one is saved. With rust-analyzer or
// the Go extension there, those show them and this stays quiet, unless
// `tylix.diagnostics.backend` says "always".
const fs = require('node:fs')
const path = require('node:path')
const vscode = require('vscode')
const { backendErrors, readCheck } = require('./cli.js')
const { languageFor } = require('./languages.js')
const { statusFor } = require('./languageTools.js')
const { run } = require('./run.js')

// The first check compiles every dependency.
const TIMEOUT_MS = 15 * 60 * 1000
const DELAY_MS = 300
const MANIFESTS = { 'Cargo.toml': 'rust', 'go.mod': 'go' }

// The app a file belongs to: the nearest folder above with a Tylix config.
function appOf(file) {
  let dir = path.dirname(file)
  for (;;) {
    if (['js', 'ts', 'mjs'].some((ext) => fs.existsSync(path.join(dir, `tylix.config.${ext}`)))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

function createBackend(context, { log }) {
  const problems = vscode.languages.createDiagnosticCollection('tylix backend')
  const apps = new Map() // root -> { files, timer, running, again, warned }
  context.subscriptions.push(problems)

  const backendLanguage = (document) => {
    const id = MANIFESTS[path.basename(document.fileName)] ?? document.languageId
    const language = languageFor(id)
    return document.uri.scheme === 'file' && language?.backend ? language : null
  }
  const wanted = (language) => {
    const mode = vscode.workspace.getConfiguration('tylix').get('diagnostics.backend', 'auto')
    return vscode.workspace.isTrusted && (mode === 'always' || (mode === 'auto' && statusFor(language).state !== 'installed'))
  }

  // Shows what a check found, in place of the last one's.
  function publish(root, errors) {
    const app = apps.get(root)
    for (const uri of app.files) problems.delete(uri)
    const byFile = new Map()
    for (const e of errors) {
      const file = path.resolve(root, e.file)
      const line = Math.max(0, (e.line ?? 1) - 1)
      const column = Math.max(0, (e.column ?? 1) - 1)
      // An empty range is drawn under the word there.
      const range = new vscode.Range(line, column, Math.max(line, (e.endLine ?? line + 1) - 1), Math.max(0, (e.endColumn ?? column + 1) - 1))
      const item = new vscode.Diagnostic(range, e.message, vscode.DiagnosticSeverity.Error)
      item.source = `tylix (${e.origin})`
      byFile.set(file, [...(byFile.get(file) ?? []), item])
    }
    app.files = [...byFile.keys()].map((f) => vscode.Uri.file(f))
    for (const [file, items] of byFile) problems.set(vscode.Uri.file(file), items)
  }

  async function check(root) {
    const app = apps.get(root)
    if (app.running) {
      app.again = true
      return
    }
    app.running = true
    try {
      do {
        app.again = false
        const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Tylix: checking the backend of ${path.basename(root)}` }, () =>
          run('npx --no-install tylix check --backend --format=json', root, { timeout: TIMEOUT_MS }))
        // The setting changed meanwhile: this answer isn't wanted any more.
        if (apps.get(root) !== app) return
        const found = readCheck(result.stdout)
        if (found) {
          publish(root, backendErrors(found))
          continue
        }
        log(`tylix check --backend in ${root}: ${result.stderr || result.stdout || 'no answer'}`)
        if (!app.warned) {
          app.warned = true
          void vscode.window.showWarningMessage(`Tylix could not check the backend of ${path.basename(root)}. Are its packages and its compiler installed?`, 'Show output').then((answer) => answer && vscode.commands.executeCommand('tylix.showOutput'))
        }
      } while (app.again)
    } finally {
      app.running = false
    }
  }

  function look(document, { saved }) {
    const language = backendLanguage(document)
    if (!language || !wanted(language)) return
    const root = appOf(document.fileName)
    // Only the app's own code: not a crate in target/ or a module elsewhere.
    if (!root || /[\\/](?:target|node_modules|vendor)[\\/]/.test(document.fileName.slice(root.length))) return
    const first = !apps.has(root)
    if (first) apps.set(root, { files: [], timer: null, running: false, again: false, warned: false })
    if (!first && !saved) return
    const app = apps.get(root)
    clearTimeout(app.timer)
    app.timer = setTimeout(() => void check(root), DELAY_MS)
  }

  const lookAtOpen = () => {
    for (const d of vscode.workspace.textDocuments) look(d, { saved: false })
  }
  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument((d) => look(d, { saved: false })),
    vscode.workspace.onDidSaveTextDocument((d) => look(d, { saved: true })),
    vscode.workspace.onDidGrantWorkspaceTrust(lookAtOpen),
    // Another setting, or a language's extension came or went.
    ...[vscode.workspace.onDidChangeConfiguration, vscode.extensions.onDidChange].map((on) =>
      on((e) => {
        if (e && !e.affectsConfiguration('tylix.diagnostics.backend')) return
        for (const app of apps.values()) clearTimeout(app.timer)
        apps.clear()
        problems.clear()
        lookAtOpen()
      })),
    { dispose: () => [...apps.values()].forEach((app) => clearTimeout(app.timer)) },
  )
  lookAtOpen()

  return {
    // "Check Project" found these: true when they are shown here, false when
    // this isn't watching the app.
    take(root, found) {
      if (!apps.has(root)) return false
      publish(root, backendErrors(found))
      return true
    },
  }
}

module.exports = { createBackend }
