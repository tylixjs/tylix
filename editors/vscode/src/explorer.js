// The Tylix view: pages, components, capabilities, features and API
// routes of the workspace's apps, each route with the places that call it.
// What it shows comes from the language server (tylix/graph).
const vscode = require('vscode')
const { LANGUAGES } = require('./languages.js')
const { statusFor, TEXT } = require('./languageTools.js')

const REFRESH_MS = 1000

function openAt(entry) {
  const at = new vscode.Position(entry.line, 0)
  return { command: 'vscode.open', title: 'Open', arguments: [vscode.Uri.parse(entry.uri), { selection: new vscode.Range(at, at), preview: true }] }
}

const place = (e) => `${e.file}:${e.line + 1}`

const leaf = (label, entry, icon, description = entry.file) => ({ label, description, icon, command: openAt(entry), tooltip: place(entry) })

function group(label, icon, children, extra) {
  return { label, icon, description: String(children.length), children, ...extra }
}

function routeNode(r) {
  return {
    label: `${r.method} ${r.path}`,
    description: r.calls.length === 0 ? 'no callers' : r.calls.length === 1 ? '1 caller' : `${r.calls.length} callers`,
    icon: 'symbol-method',
    tooltip: `${r.action ? `${r.action}\n` : ''}${place(r)}`,
    command: openAt(r),
    children: r.calls.map((c) => leaf(c.file.split('/').at(-1), c, 'references', place(c))),
  }
}

// One app from tylix/graph as tree nodes.
function projectNodes(p) {
  const named = (list, icon) => [...list].sort((a, b) => a.file.localeCompare(b.file)).map((e) => leaf(e.name, e, icon))
  const byPath = [...p.routes].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method))
  const features = p.features.map((f) => ({
    ...leaf(f.name, f, 'package'),
    children: byPath.filter((r) => r.feature === f.name || (f.table && (r.path === `/api/${f.table}` || r.path.startsWith(`/api/${f.table}/`)))).map(routeNode),
  }))
  return [
    group('Pages', 'browser', named(p.pages, 'file')),
    group('Components', 'symbol-class', named(p.components, 'symbol-class')),
    group('Capabilities', 'symbol-namespace', named(p.capabilities, 'symbol-namespace')),
    group('Features', 'package', features),
    group('API routes', 'symbol-method', byPath.map(routeNode)),
    group('Calls without a route', 'question', p.unanswered.map((c) => leaf(`${c.method} ${c.path}`, c, 'question', place(c))), {
      tooltip: 'API calls that no route in this app’s source answers. A plugin’s routes are not in the source.',
    }),
  ].filter((g) => g.children.length > 0)
}

function languageNodes() {
  return LANGUAGES.map((l) => ({ language: l, status: statusFor(l) }))
    .filter(({ language, status }) => language.stack || status.state !== 'missing')
    .map(({ language, status }) => ({
      label: language.name,
      description: TEXT[status.state](status, language),
      icon: status.state === 'missing' ? 'circle-outline' : 'check',
      command: status.extension ? { command: 'extension.open', title: 'Show extension', arguments: [status.extension] } : undefined,
    }))
}

function createExplorer(context, loadGraph) {
  const changed = new vscode.EventEmitter()
  let loaded = null
  let timer = null

  const provider = {
    onDidChangeTreeData: changed.event,
    getTreeItem(node) {
      const state = vscode.TreeItemCollapsibleState
      const item = new vscode.TreeItem(node.label, node.children?.length ? (node.expanded ? state.Expanded : state.Collapsed) : state.None)
      Object.assign(item, { description: node.description, tooltip: node.tooltip, command: node.command })
      if (node.icon) item.iconPath = new vscode.ThemeIcon(node.icon)
      return item
    },
    async getChildren(node) {
      if (node) return node.children ?? []
      loaded ??= loadGraph()
      const projects = await loaded
      if (projects.length === 0) return [] // the view's welcome text
      const languages = group('Language tools', 'tools', languageNodes(), { description: undefined })
      if (projects.length === 1) return [...projectNodes(projects[0]), languages]
      return [...projects.map((p) => ({ label: p.name, icon: 'root-folder', tooltip: p.root, expanded: true, children: projectNodes(p) })), languages]
    },
  }

  const view = vscode.window.createTreeView('tylix.explorer', { treeDataProvider: provider, showCollapseAll: true })
  let stale = false
  const refresh = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      // Hidden: read again when it is next looked at.
      if (!view.visible) {
        stale = true
        return
      }
      stale = false
      loaded = null
      changed.fire()
    }, REFRESH_MS)
  }
  context.subscriptions.push(
    changed,
    view,
    view.onDidChangeVisibility((e) => e.visible && stale && refresh()),
    vscode.extensions.onDidChange(refresh),
    { dispose: () => clearTimeout(timer) },
  )
  return { refresh, provider }
}

module.exports = { createExplorer, projectNodes }
