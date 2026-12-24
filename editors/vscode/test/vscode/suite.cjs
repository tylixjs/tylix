// Runs inside VS Code (test/vscode/run.mjs): the extension as a user has
// it, with VS Code's own HTML and CSS features beside it.
const assert = require('node:assert/strict')
const path = require('node:path')
const vscode = require('vscode')

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(what, read, timeout = 15000) {
  const end = Date.now() + timeout
  for (;;) {
    const value = await read()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await wait(100)
  }
}
const labels = (list) => list.items.map((i) => (typeof i.label === 'string' ? i.label : i.label.label))

const checks = {
  async 'activates in an app and knows its commands'({ api, extension }) {
    assert.ok(extension.isActive)
    const have = new Set(await vscode.commands.getCommands(true))
    for (const c of extension.packageJSON.contributes.commands) assert.ok(have.has(c.command), c.command)
    assert.ok(api.client().isRunning())
  },

  async 'CSS completes in style, HTML in the template, neither in {{ }}'({ document, at, complete }) {
    // VS Code's CSS and HTML extensions start with the first request.
    const css = await until('CSS colours in style', async () => {
      const found = labels(await complete(at('color: ', 7)))
      return found.includes('red') && found
    })
    assert.ok(!css.includes('computed'), 'no Tylix sections in CSS')
    await until('HTML attributes', async () => labels(await complete(at('<p ', 3))).includes('class'))
    const html = labels(await complete(at('<p ', 3)))
    assert.ok(html.includes('class') || html.includes('id'), 'an HTML attribute')
    assert.ok(html.includes('bind:value'), 'a Tylix directive')
    const inside = labels(await complete(at('{{ row.id', 3)))
    assert.ok(inside.includes('rows') && !inside.includes('div'))
    assert.equal(document.isDirty, false)
  },

  async 'types complete and rename works'({ document, at, complete }) {
    const members = labels(await complete(at('row.id', 4)))
    assert.deepEqual(members.filter((m) => m === 'id' || m === 'title').sort(), ['id', 'title'])
    const edit = await vscode.commands.executeCommand('vscode.executeDocumentRenameProvider', document.uri, at('rows(', 1), 'list')
    assert.equal(edit.get(document.uri).length, 2)
  },

  async 'a component that does not exist is a warning with fixes'({ document }) {
    const [d] = await until('a warning', () => {
      const found = vscode.languages.getDiagnostics(document.uri).filter((x) => x.code === 'unknown-component')
      return found.length && found
    })
    assert.equal(d.severity, vscode.DiagnosticSeverity.Warning)
    const actions = await vscode.commands.executeCommand('vscode.executeCodeActionProvider', document.uri, d.range)
    assert.ok(actions.some((a) => a.title === 'Change to <Card>'))
  },

  async 'Format Document lays the file out, and undo brings it back'({ document }) {
    const before = document.getText()
    await vscode.commands.executeCommand('editor.action.formatDocument')
    await until('the formatted text', () => document.getText() !== before)
    assert.match(document.getText(), /\n {2}\{\{#each row in rows\}\}<p >/)
    assert.match(document.getText(), /\n {2}p \{ color: ; \}\n$/)
    await vscode.commands.executeCommand('undo')
    assert.equal(document.getText(), before)
  },

  async 'a .cns file is Common Sense, and Toggle Line Comment knows it'({ root }) {
    const file = vscode.Uri.file(path.join(root, 'main.cns'))
    await vscode.workspace.fs.writeFile(file, Buffer.from('fn main() {}\n'))
    const cns = await vscode.workspace.openTextDocument(file)
    assert.equal(cns.languageId, 'cns')
    await vscode.window.showTextDocument(cns)
    await vscode.commands.executeCommand('editor.action.commentLine')
    assert.equal(cns.getText(), '// fn main() {}\n')
    await vscode.commands.executeCommand('undo')
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor')
  },

  async 'the view lists the app and links routes to their callers'({ api }) {
    const groups = await api.explorer.getChildren()
    assert.deepEqual(groups.map((g) => g.label), ['Pages', 'Components', 'API routes', 'Language tools'])
    const [route] = groups[2].children
    assert.equal(route.label, 'GET /api/posts')
    assert.equal(route.children.length, 1)
    assert.ok(api.explorer.getTreeItem(route).command)
  },

  async 'a Go backend shows its errors, and a save checks again'({ root }) {
    if (!process.env.TYLIX_TEST_GO) return
    const file = await vscode.workspace.openTextDocument(path.join(root, 'server', 'main.go'))
    const errors = () => vscode.languages.getDiagnostics(file.uri).filter((d) => d.source === 'tylix (go)')
    const [d] = await until('the error', () => errors().length && errors(), 30000)
    assert.deepEqual([d.message, d.range.start.line, d.range.start.character, d.severity], ['undefined: missing', 3, 1, vscode.DiagnosticSeverity.Error])
    // "Check Project" does not show it a second time.
    await vscode.commands.executeCommand('tylix.checkProject')
    assert.equal(vscode.languages.getDiagnostics(file.uri).length, 1)
    const edit = new vscode.WorkspaceEdit()
    edit.replace(file.uri, new vscode.Range(3, 0, 3, 10), '\tprintln(1)')
    await vscode.workspace.applyEdit(edit)
    await file.save()
    await until('no error', () => errors().length === 0, 30000)
  },

  async 'goes from the page to its route and back'({ at, editor }) {
    editor.selection = new vscode.Selection(at('"/api/posts"', 3), at('"/api/posts"', 3))
    await vscode.commands.executeCommand('tylix.goToRelated')
    const route = await until('the route file', () => vscode.window.activeTextEditor?.document.fileName.endsWith('posts.js') && vscode.window.activeTextEditor)
    assert.equal(route.selection.active.line, 1)
    await vscode.commands.executeCommand('tylix.goToRelated')
    await until('the page', () => vscode.window.activeTextEditor?.document.fileName.endsWith('Index.tyx'))
  },
}

exports.run = async function run() {
  const extension = vscode.extensions.getExtension('tylix.tyx-language')
  const api = await extension.activate()
  const root = vscode.workspace.workspaceFolders[0].uri.fsPath
  const document = await vscode.workspace.openTextDocument(path.join(root, 'app', 'pages', 'Index.tyx'))
  const editor = await vscode.window.showTextDocument(document)
  const at = (needle, plus = 0) => {
    const i = document.getText().indexOf(needle)
    assert.notEqual(i, -1, needle)
    return document.positionAt(i + plus)
  }
  const complete = (position) => vscode.commands.executeCommand('vscode.executeCompletionItemProvider', document.uri, position)
  let failed = 0
  for (const [name, check] of Object.entries(checks)) {
    try {
      await check({ api, root, extension, document, editor, at, complete })
      console.log(`ok - ${name}`)
    } catch (err) {
      failed++
      console.log(`not ok - ${name}: ${err.stack.replace(/\n\s*/g, ' | ')}`)
    }
  }
  if (failed) throw new Error(`${failed} failed`)
}
