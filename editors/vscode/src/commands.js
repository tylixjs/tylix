// Commands that run the app's own `tylix` CLI, so nothing it does is done
// again here, and the ones that walk the project graph.
const { spawn } = require('node:child_process')
const path = require('node:path')
const vscode = require('vscode')
const { FIELDS, NAME, readCheck } = require('./cli.js')

// `tylix check` typechecks every page: give a large app time.
const CHECK_TIMEOUT_MS = 5 * 60 * 1000

function runInTerminal(root, args) {
  const name = `Tylix: ${path.basename(root)}`
  const terminal = vscode.window.terminals.find((t) => t.name === name && t.exitStatus === undefined) ?? vscode.window.createTerminal({ name, cwd: root })
  terminal.show(true)
  terminal.sendText(`npx --no-install tylix ${args}`)
}

function createCommands(context, { client, loadGraph }) {
  const problems = vscode.languages.createDiagnosticCollection('tylix check')
  context.subscriptions.push(problems)

  // The app a command is for: the active file's, the only one, or a pick.
  async function pickProject() {
    const projects = await loadGraph()
    if (projects.length === 0) {
      void vscode.window.showWarningMessage('No Tylix app in this workspace: no folder has a tylix.config file.')
      return null
    }
    const active = vscode.window.activeTextEditor?.document.uri.fsPath
    const own = active && projects.find((p) => active.startsWith(p.root + path.sep))
    if (own || projects.length === 1) return own ?? projects[0]
    const picked = await vscode.window.showQuickPick(projects.map((p) => ({ label: p.name, description: p.root, project: p })), { title: 'Which app?' })
    return picked?.project ?? null
  }

  const ask = (title, prompt, placeHolder, pattern, problem) =>
    vscode.window.showInputBox({ title, prompt, placeHolder, validateInput: (v) => (pattern.test(v.trim()) ? null : problem) }).then((v) => v?.trim())

  async function make(what, prompt, placeHolder) {
    const project = await pickProject()
    if (!project) return
    const name = await ask(`New ${what}`, prompt, placeHolder, NAME, 'Letters, digits and _, starting with a letter; / for folders.')
    if (name) runInTerminal(project.root, `make:${what} ${name}`)
  }

  async function makeFeature() {
    const project = await pickProject()
    if (!project) return
    const name = await ask('New feature', 'Its model’s name', 'Post', /^[A-Za-z][A-Za-z0-9_]*$/, 'One word, starting with a letter.')
    if (!name) return
    const fields = await ask('New feature', 'Its fields, as name:type', 'title:string body:text', FIELDS, 'Like: title:string body:text')
    if (fields) runInTerminal(project.root, `make:feature ${name} ${fields}`)
  }

  async function migrate() {
    const project = await pickProject()
    if (!project) return
    const run = 'Run migrations'
    const answer = await vscode.window.showWarningMessage(`Run the new migrations of ${project.name}?`, { modal: true, detail: 'They change the database that the app’s .env file names.' }, run)
    if (answer === run) runInTerminal(project.root, 'migrate')
  }

  // `tylix check` on the whole app, its findings in Problems. Files that
  // are open have the language server's own.
  async function checkProject() {
    const project = await pickProject()
    if (!project) return
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `tylix check: ${project.name}`, cancellable: true }, async (_, token) => {
      const result = await run('npx --no-install tylix check --format=json', project.root, token)
      if (token.isCancellationRequested) return
      const found = readCheck(result.stdout)
      if (!found) {
        client()?.outputChannel.appendLine(`tylix check: ${result.stderr || result.stdout}`)
        const answer = await vscode.window.showErrorMessage('tylix check could not run. Are the app’s packages installed?', 'Show output')
        if (answer) client()?.outputChannel.show()
        return
      }
      problems.clear()
      const byFile = new Map()
      for (const d of found) {
        const uri = vscode.Uri.file(path.resolve(project.root, d.file ?? 'tylix.config.ts'))
        const line = Math.max(0, (d.line ?? 1) - 1)
        const column = Math.max(0, (d.column ?? 1) - 1)
        const range = new vscode.Range(line, column, Math.max(line, (d.endLine ?? line + 1) - 1), Math.max(0, (d.endColumn ?? column + 2) - 1))
        const item = new vscode.Diagnostic(range, d.message, d.severity === 'warning' ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Error)
        item.source = `tylix check${d.origin ? ` (${d.origin})` : ''}`
        const key = uri.toString()
        if (!byFile.has(key)) byFile.set(key, [uri, []])
        byFile.get(key)[1].push(item)
      }
      const open = new Set(vscode.workspace.textDocuments.filter((d) => d.languageId === 'tyx').map((d) => d.uri.toString()))
      for (const [key, [uri, items]] of byFile) if (!open.has(key)) problems.set(uri, items)
      if (found.length === 0) void vscode.window.showInformationMessage(`${project.name}: no problems.`)
      else {
        await vscode.commands.executeCommand('workbench.actions.view.problems')
        void vscode.window.showWarningMessage(`${project.name}: ${found.length} ${found.length === 1 ? 'problem' : 'problems'}.`)
      }
    })
  }

  async function openFeature() {
    const projects = await loadGraph()
    const items = projects.flatMap((p) => p.features.map((f) => ({ label: f.name, description: f.file, entry: f, project: p })))
    if (items.length === 0) return void vscode.window.showInformationMessage('No features here yet: “Tylix: New Feature” makes one.')
    const picked = await vscode.window.showQuickPick(items, { title: 'Open feature', matchOnDescription: true })
    if (picked) await open(picked.entry.uri, new vscode.Range(0, 0, 0, 0))
  }

  // From a page to the routes it calls, from a backend file to its callers.
  async function goToRelated() {
    const editor = vscode.window.activeTextEditor
    if (!editor || !client()) return
    const found = await client().sendRequest('tylix/related', { uri: editor.document.uri.toString(), position: { line: editor.selection.active.line, character: editor.selection.active.character } })
    if (found.length === 0) return void vscode.window.showInformationMessage('Nothing in this app’s source is linked to this file by an API route.')
    const picked = found.length === 1 ? found[0] : await vscode.window.showQuickPick(found, { title: 'Related code', matchOnDescription: true })
    if (picked) await open(picked.uri, client().protocol2CodeConverter.asRange(picked.range))
  }

  const open = (uri, selection) => vscode.window.showTextDocument(vscode.Uri.parse(uri), { selection })

  async function indexProject() {
    const result = await client()?.sendRequest('tylix/index', {})
    if (result) vscode.window.setStatusBarMessage(`Tylix: ${result.files} files read`, 4000)
  }

  const register = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, fn))
  register('tylix.makePage', () => make('page', 'The page’s name; its route follows it', 'Dashboard'))
  register('tylix.makeComponent', () => make('component', 'The component’s name, which is its tag', 'Card'))
  register('tylix.makeFeature', makeFeature)
  register('tylix.migrate', migrate)
  register('tylix.checkProject', checkProject)
  register('tylix.openFeature', openFeature)
  register('tylix.goToRelated', goToRelated)

  // An opened .tyx file gets live errors instead.
  context.subscriptions.push(vscode.workspace.onDidOpenTextDocument((d) => d.languageId === 'tyx' && problems.delete(d.uri)))
  return { indexProject }
}

// A fixed command line, through a shell because npx is a script on Windows.
function run(command, cwd, token) {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd, shell: true, timeout: CHECK_TIMEOUT_MS })
    const out = { stdout: '', stderr: '' }
    child.stdout.on('data', (d) => (out.stdout += d))
    child.stderr.on('data', (d) => (out.stderr += d))
    token.onCancellationRequested(() => child.kill())
    child.on('error', (err) => resolve({ ...out, stderr: err.message }))
    child.on('close', () => resolve(out))
  })
}

module.exports = { createCommands }
