// VS Code client for the Tylix language server (bundled as
// dist/server.cjs from packages/language-server). What a .tyx file means is
// the server's to say; this side is VS Code: the client, HTML and CSS from
// VS Code's own providers, the Tylix view and commands.
const path = require('node:path')
const vscode = require('vscode')
const { LanguageClient, TransportKind } = require('vscode-languageclient/node')
const { createBackend } = require('./backend.js')
const { createCommands } = require('./commands.js')
const { createEmbedded } = require('./embedded.js')
const { createExplorer } = require('./explorer.js')
const { pickLanguageTool, suggestLanguageTools } = require('./languageTools.js')

const SOURCES = '**/{app,server,plugins}/**/*.{tyx,ts,js,mjs,tsx,jsx,vue,svelte,rs,go,json}'
const CONFIG = '**/tylix.config.{js,ts,mjs}'

let client = null

function createClient(context, middleware, watcher) {
  const serverModule = context.asAbsolutePath(path.join('dist', 'server.cjs'))
  const config = vscode.workspace.getConfiguration('tylix')
  const serverOptions = {
    run: { module: serverModule, transport: TransportKind.ipc },
    debug: {
      module: serverModule,
      transport: TransportKind.ipc,
      options: { execArgv: ['--nolazy', '--inspect=6029'] },
    },
  }
  const clientOptions = {
    documentSelector: [
      { scheme: 'file', language: 'tyx' },
      { scheme: 'untitled', language: 'tyx' },
    ],
    initializationOptions: {
      // Untrusted folders never get their own @tylix/compiler loaded.
      trusted: vscode.workspace.isTrusted,
      typecheck: config.get('typecheck', 'auto'),
      lint: config.get('diagnostics.unknownNames', true),
      formatMarkup: config.get('format.markup', 'auto'),
    },
    synchronize: { configurationSection: 'tylix', fileEvents: watcher },
    middleware,
  }
  return new LanguageClient('tylix', 'Tylix', serverOptions, clientOptions)
}

async function activate(context) {
  const embedded = createEmbedded(context)
  const watcher = vscode.workspace.createFileSystemWatcher(SOURCES)
  context.subscriptions.push(watcher)

  const restart = async () => {
    if (client) await client.stop().catch(() => {})
    client = createClient(context, embedded, watcher)
    await client.start()
  }

  const folders = () => (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath)
  const loadGraph = async () => {
    if (!client?.isRunning()) return []
    return client.sendRequest('tylix/graph', { folders: folders() })
  }

  // The view and its commands are only there with a Tylix app open.
  const lookForApps = async () => {
    const found = await vscode.workspace.findFiles(CONFIG, '**/node_modules/**', 1)
    await vscode.commands.executeCommand('setContext', 'tylix.hasApp', found.length > 0)
    return found.length > 0
  }
  const inTylixApp = async (uri) => {
    const folder = vscode.workspace.getWorkspaceFolder(uri)
    return Boolean(folder) && (await vscode.workspace.findFiles(new vscode.RelativePattern(folder, CONFIG), '**/node_modules/**', 1)).length > 0
  }

  const explorer = createExplorer(context, loadGraph)
  const backend = createBackend(context, { log: (text) => client?.outputChannel.appendLine(text) })
  const { indexProject } = createCommands(context, { client: () => client, loadGraph, backend })
  const configs = vscode.workspace.createFileSystemWatcher(CONFIG)
  context.subscriptions.push(
    vscode.commands.registerCommand('tylix.restartServer', () => restart().then(explorer.refresh)),
    vscode.commands.registerCommand('tylix.showOutput', () => client?.outputChannel.show()),
    vscode.commands.registerCommand('tylix.languageTools', pickLanguageTool),
    vscode.commands.registerCommand('tylix.indexProject', () => indexProject().then(explorer.refresh)),
    // Trust changes which compiler the server may load.
    vscode.workspace.onDidGrantWorkspaceTrust(() => client && restart()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => lookForApps().then(explorer.refresh)),
    configs,
    configs.onDidCreate(lookForApps),
    configs.onDidDelete(lookForApps),
    watcher.onDidChange(explorer.refresh),
    watcher.onDidCreate(explorer.refresh),
    watcher.onDidDelete(explorer.refresh),
  )
  // VS Code also starts the extension for a .cns file (Common Sense), which
  // needs no language server: outside an app, that waits for a .tyx file.
  const open = (id) => vscode.workspace.textDocuments.some((d) => d.languageId === id)
  const app = lookForApps()
  if (open('cns') && !open('tyx') && !(await app)) {
    context.subscriptions.push(
      vscode.workspace.onDidOpenTextDocument((d) => {
        if (d.languageId === 'tyx' && !client) restart().then(explorer.refresh)
      }),
    )
  } else {
    await Promise.all([restart(), app])
  }
  explorer.refresh()
  suggestLanguageTools(context, inTylixApp)
  return { client: () => client, loadGraph, explorer: explorer.provider }
}

async function deactivate() {
  if (client) await client.stop()
}

module.exports = { activate, deactivate }
