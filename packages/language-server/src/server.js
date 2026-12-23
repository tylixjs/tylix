// Tylix language server: diagnostics, completion, hover, signature help,
// go to definition, references, rename, quick fixes, formatting and
// symbols for .tyx files, over LSP. It knows nothing about any editor.
//
// Three requests of its own serve an editor's project view:
//   tylix/graph    { folders: [path] } -> [project] (see describeProject)
//   tylix/related  { uri, position } -> the other side of an API call:
//                  from a page its routes, from a backend file its callers
//   tylix/index    {} -> reads every project again, { projects, files }
//
// Diagnostics come from @tylix/compiler's diagnoseTyx: syntax errors as
// you type, then (in TypeScript projects) a typecheck shortly after you
// stop typing. Files that don't start with `page`, `component` or
// `capability` (generator templates and other .tyx text) get none.
//
// initializationOptions:
//   trusted    false keeps the server on its bundled compiler instead of
//              loading the project's (default true)
//   typecheck  'auto' (TypeScript projects) | 'always' | 'never'
//   lint       false turns the unknown name and component warnings off
//   formatMarkup  'auto' | 'nested' | 'flush' (format.js)
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import lsp from 'vscode-languageserver/node'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { apiCallAt, completions, definition, documentSymbols, hover, offsetAt, positionAt, resolveImportItem } from './analysis.js'
import { componentRegistry, packageComponents } from './components.js'
import { formatTyx } from './format.js'
import { callsIn, createProjectGraph, lineOf } from './graph.js'
import { closestName, importEdit, lintTyx, stateEdit } from './lint.js'
import { referencesTo, renameEdits, renameTarget, targetAt, toRange } from './references.js'
import { createTypeService } from './types.js'
import {
  createCapabilityIndex,
  findProjectRoot,
  findProjects,
  isTypeScriptProject,
  loadCompiler,
  readApiHelpers,
  readCompilerOptions,
  readRouteIndex,
  resolveImport,
} from './project.js'

const {
  createConnection,
  DiagnosticSeverity,
  ProposedFeatures,
  ResponseError,
  TextDocuments,
  TextDocumentSyncKind,
} = lsp

// Routes Tylix serves itself (createApp in the CLI): not in an app's source.
const BUILT_IN_API = /^\/api\/(?:_tylix\/|auth\/|(?:login|register|me)$)/

const MARKUP = ['auto', 'nested', 'flush']

const SYNTAX_DELAY_MS = 120
const TYPECHECK_DELAY_MS = 600

function toDiagnostic(d) {
  return {
    range: {
      start: { line: d.line - 1, character: d.column - 1 },
      end: { line: d.endLine - 1, character: d.endColumn - 1 },
    },
    severity: d.severity === 'warning' ? DiagnosticSeverity.Warning : DiagnosticSeverity.Error,
    source: 'tylix',
    code: d.origin,
    message: d.message,
  }
}

export function startServer(connection = createConnection(ProposedFeatures.all)) {
  const documents = new TextDocuments(TextDocument)
  const projects = new Map() // root -> Promise<project>
  const analyses = new Map() // uri -> { version, text, kind, symbols, imports, file }
  const timers = new Map() // uri -> timeout
  let settings = { trusted: true, typecheck: 'auto', lint: true, markup: 'auto' }
  let canCreateFiles = false
  const types = createTypeService()

  const fileOf = (uri) => (uri.startsWith('file:') ? fileURLToPath(uri) : null)

  function openText(file) {
    const doc = documents.get(pathToFileURL(file).href)
    return doc ? doc.getText() : null
  }

  function projectFor(file) {
    const root = findProjectRoot(file)
    if (!projects.has(root)) {
      projects.set(
        root,
        loadCompiler(root, { trusted: settings.trusted }).then(({ compiler, source }) => {
          connection.console.log(`[tylix] ${root}: using compiler ${source}`)
          const diagnoseTyx = (text) => compiler.diagnoseTyx(text, { language: readCompilerOptions(root) })
          const graph = createProjectGraph(root, { diagnoseTyx, openText })
          return {
            root,
            compiler,
            diagnoseTyx,
            capabilities: createCapabilityIndex(root, compiler.diagnoseTyx, openText),
            graph,
            // The app's files, read in the background.
            ready: graph.warm(),
          }
        }),
      )
    }
    return projects.get(root)
  }

  // What one request sees of the app. Read when asked for, once.
  function projectView(project, doc) {
    const once = (read) => {
      let value
      let done = false
      return () => {
        if (!done) {
          value = read()
          done = true
        }
        return value
      }
    }
    const rel = (f) => path.relative(project.root, f).split(path.sep).join('/')
    const capabilities = once(project.capabilities)
    const files = once(project.graph.files)
    const components = once(() => componentRegistry(project.root, project.graph.paths()))
    const packages = once(() => packageComponents(project.root))
    const routes = once(() => readRouteIndex(project.root).map((r) => ({ ...r, relative: rel(r.file) })))
    const api = once(() =>
      project.graph.graph().routes.map((r) => {
        const text = project.graph.entry(r.file)?.text ?? ''
        return { ...r, relative: rel(r.file), get range() { return toRange(text, r) } }
      }),
    )
    const typeDoc = once(() => ({ text: doc.text, kind: doc.kind, language: readCompilerOptions(project.root), apiHelpers: readApiHelpers(project.root) }))
    return {
      get capabilities() { return capabilities() },
      resolveImport: (specifier) => resolveImport(doc.file, specifier),
      get routes() { return routes() },
      get api() { return api() },
      get components() { return components() },
      get packages() { return packages() },
      files,
      component: (file) => project.graph.entry(file),
      componentFile(from, tag) {
        for (const i of from.imports ?? []) {
          const name = i.names.find((n) => n.local === tag)
          if (!name) continue
          return i.kind === 'local' ? resolveImport(from.file, i.specifier) : packages().get(name.imported)?.file ?? null
        }
        return components().get(tag) ?? null
      },
      types: {
        completions: (start, end, options) => types.completions(typeDoc(), start, end, options),
        describe: (start, end) => types.describe(typeDoc(), start, end),
        signature: (offset) => types.signature(typeDoc(), offset),
      },
    }
  }

  // The same as references.js reads it: capabilities as a function.
  const referenceView = (view) => ({ files: view.files, componentFile: view.componentFile, capabilities: () => view.capabilities })

  // Names nothing declares and components that don't exist, as warnings.
  async function lint(doc, project) {
    if (!settings.lint) return []
    const found = lintTyx(doc, { capabilities: new Set(project.capabilities().keys()), components: new Set(componentRegistry(project.root, project.graph.paths()).keys()) })
    if (!found.some((f) => f.code === 'unknown-component')) return found
    // What another component imports is there for every page that has it.
    await project.ready
    const inherited = new Set(project.graph.files().flatMap((f) => (f.imports ?? []).flatMap((i) => i.names.map((n) => n.local))))
    return found.filter((f) => f.code !== 'unknown-component' || !inherited.has(f.name))
  }

  // Parses the document (syntax only), keeps the outline for completion
  // and publishes; then queues a typecheck when the project wants one.
  async function analyse(doc, { typecheck }) {
    const file = fileOf(doc.uri) ?? path.join(process.cwd(), 'untitled.tyx')
    const project = await projectFor(file)
    const text = doc.getText()
    const version = doc.version
    const language = readCompilerOptions(project.root)
    const wantTypes =
      settings.typecheck === 'always' ||
      (settings.typecheck === 'auto' && isTypeScriptProject(project.root))

    const result = project.compiler.diagnoseTyx(text, {
      language,
      typecheck: typecheck && wantTypes,
      apiHelpersSource: typecheck && wantTypes ? readApiHelpers(project.root) : '',
    })
    if (documents.get(doc.uri)?.version !== version) return // stale

    // While the file doesn't parse, keep the last good outline so
    // completion still knows the names.
    const previous = analyses.get(doc.uri)
    const symbols =
      result.symbols.length === 0 && result.diagnostics.length > 0 && previous
        ? previous.symbols
        : result.symbols
    analyses.set(doc.uri, {
      version,
      text,
      file,
      kind: result.kind,
      symbols,
      imports: result.imports.length ? result.imports : previous?.imports ?? [],
    })
    // Not waited for: a completion that asked for this analysis goes first.
    publish(doc.uri, version, text, result, project).catch((err) => connection.console.error(`[tylix] ${err.stack ?? err}`))

    if (!typecheck && wantTypes && result.kind !== 'other' && result.kind !== 'capability' && result.diagnostics.length === 0) {
      schedule(doc, TYPECHECK_DELAY_MS, true)
    }
  }

  // Sends the file's diagnostics, unless a later analysis got there first.
  const published = new Map() // uri -> number of the last analysis
  async function publish(uri, version, text, result, project) {
    const turn = (published.get(uri) ?? 0) + 1
    published.set(uri, turn)
    const warnings = result.diagnostics.some((d) => d.origin !== 'typecheck') ? [] : await lint(analyses.get(uri), project)
    if (published.get(uri) !== turn || documents.get(uri)?.version !== version) return
    connection.sendDiagnostics({
      uri,
      version,
      // (A project's own, older compiler has no `warnings`.)
      diagnostics: [
        ...[...result.diagnostics, ...(result.warnings ?? [])].map(toDiagnostic),
        ...warnings.map((w) => ({ range: toRange(text, w), severity: DiagnosticSeverity.Warning, source: 'tylix', code: w.code, message: w.message, data: { name: w.name } })),
      ],
    })
  }

  function schedule(doc, delay, typecheck) {
    clearTimeout(timers.get(doc.uri))
    timers.set(
      doc.uri,
      setTimeout(() => {
        timers.delete(doc.uri)
        const current = documents.get(doc.uri)
        if (current) {
          analyse(current, { typecheck }).catch((err) =>
            connection.console.error(`[tylix] ${err.stack ?? err}`),
          )
        }
      }, delay),
    )
  }

  // Analysis of the document as it is now (completion can arrive
  // before the debounced pass has run).
  async function current(uri) {
    const doc = documents.get(uri)
    if (!doc) return null
    const cached = analyses.get(uri)
    if (cached && cached.version === doc.version) return cached
    await analyse(doc, { typecheck: false })
    return analyses.get(uri) ?? null
  }

  connection.onInitialize((params) => {
    const opts = params.initializationOptions ?? {}
    settings = {
      trusted: opts.trusted !== false,
      typecheck: ['auto', 'always', 'never'].includes(opts.typecheck) ? opts.typecheck : 'auto',
      lint: opts.lint !== false,
      markup: MARKUP.includes(opts.formatMarkup) ? opts.formatMarkup : 'auto',
    }
    canCreateFiles = params.capabilities?.workspace?.workspaceEdit?.resourceOperations?.includes('create') ?? false
    return {
      capabilities: {
        textDocumentSync: TextDocumentSyncKind.Incremental,
        // ":" and "/" are for the editor's own CSS and HTML completion.
        completionProvider: { triggerCharacters: ['.', '<', '{', '#', '"', "'", '`', ':', '/'], resolveProvider: true },
        hoverProvider: true,
        signatureHelpProvider: { triggerCharacters: ['(', ','] },
        definitionProvider: true,
        referencesProvider: true,
        renameProvider: { prepareProvider: true },
        codeActionProvider: { codeActionKinds: ['quickfix'] },
        documentSymbolProvider: true,
        documentFormattingProvider: true,
        documentRangeFormattingProvider: true,
        workspaceSymbolProvider: true,
      },
      serverInfo: { name: 'tylix-language-server' },
    }
  })

  connection.onDidChangeConfiguration((change) => {
    const t = change.settings?.tylix?.typecheck
    if (['auto', 'always', 'never'].includes(t)) settings.typecheck = t
    const l = change.settings?.tylix?.diagnostics?.unknownNames
    if (typeof l === 'boolean') settings.lint = l
    const m = change.settings?.tylix?.format?.markup
    if (MARKUP.includes(m)) settings.markup = m
    for (const doc of documents.all()) schedule(doc, SYNTAX_DELAY_MS, false)
  })

  documents.onDidOpen(({ document }) => schedule(document, 0, false))
  documents.onDidChangeContent(({ document }) => schedule(document, SYNTAX_DELAY_MS, false))
  documents.onDidSave(({ document }) => schedule(document, 0, false))
  documents.onDidClose(({ document }) => {
    clearTimeout(timers.get(document.uri))
    analyses.delete(document.uri)
    published.delete(document.uri)
    connection.sendDiagnostics({ uri: document.uri, diagnostics: [] })
  })

  // The open document with its app, or null for text that isn't Tylix.
  async function open(uri) {
    const doc = await current(uri)
    if (!doc || doc.kind === 'other') return null
    const project = await projectFor(doc.file)
    const view = projectView(project, doc)
    return { doc, project, view, offset: (position) => offsetAt(doc.text, position) }
  }

  const refuse = (message) => new ResponseError(-32803, message) // RequestFailed
  const uriOf = (file) => pathToFileURL(file).href

  connection.onCompletion(async ({ textDocument, position, context }) => {
    const at = await open(textDocument.uri)
    if (!at) return []
    const items = completions(at.doc, position, at.view, { trigger: context?.triggerCharacter })
    for (const item of items) if (item.data?.import) item.data.uri = textDocument.uri
    return items
  })

  connection.onCompletionResolve((item) => {
    const doc = item.data?.import && documents.get(item.data.uri)
    return doc ? resolveImportItem(item, doc.getText()) : item
  })

  connection.onHover(async ({ textDocument, position }) => {
    const at = await open(textDocument.uri)
    return at && hover(at.doc, position, at.view)
  })

  connection.onSignatureHelp(async ({ textDocument, position }) => {
    const at = await open(textDocument.uri)
    return at && at.view.types.signature(at.offset(position))
  })

  connection.onDefinition(async ({ textDocument, position }) => {
    const at = await open(textDocument.uri)
    if (!at) return null
    const found = definition(at.doc, position, at.view)
    if (found) return { uri: found.uri === 'self' ? textDocument.uri : uriOf(found.uri), range: found.range }
    // An attribute of a component: its prop.
    const target = targetAt(at.doc, position, referenceView(at.view))
    const home = target?.type === 'member' && referencesTo(target, referenceView(at.view)).find((r) => r.declaration)
    return home ? { uri: uriOf(home.file), range: toRange(at.view.component(home.file).text, home) } : null
  })

  connection.onReferences(async ({ textDocument, position, context }) => {
    const at = await open(textDocument.uri)
    if (!at) return null
    const locate = (r) => ({ uri: uriOf(r.file), range: toRange(at.view.component(r.file).text, r) })
    // An API URL: everything that calls the same route.
    const call = apiCallAt(at.doc.text, at.offset(position), at.view.api)
    if (call) {
      if (!call.route) return []
      return [...(context.includeDeclaration ? [call.route] : []), ...call.route.calls].map(locate)
    }
    const target = targetAt(at.doc, position, referenceView(at.view))
    if (!target) return []
    return referencesTo(target, referenceView(at.view)).filter((r) => context.includeDeclaration || !r.declaration).map(locate)
  })

  connection.onPrepareRename(async ({ textDocument, position }) => {
    const at = await open(textDocument.uri)
    if (!at) return null
    let found
    try {
      found = renameTarget(at.doc, position, referenceView(at.view))
    } catch (err) {
      return refuse(err.message)
    }
    const offset = at.offset(position)
    const use = referencesTo(found.target, referenceView(at.view)).find((r) => r.file === at.doc.file && offset >= r.start && offset <= r.end)
    return use ? { range: toRange(at.doc.text, use), placeholder: found.target.symbol.name } : refuse('This use can\u2019t be renamed.')
  })

  connection.onRenameRequest(async ({ textDocument, position, newName }) => {
    const at = await open(textDocument.uri)
    if (!at) return null
    // Every use has to be known.
    await at.project.ready
    try {
      const edits = renameEdits(at.doc, position, newName, referenceView(at.view), (text) => at.project.diagnoseTyx(text).diagnostics)
      const changes = {}
      for (const [file, list] of edits) {
        const { text } = at.view.component(file)
        changes[uriOf(file)] = list.map((e) => ({ range: toRange(text, e), newText: e.newText }))
      }
      return { changes }
    } catch (err) {
      return refuse(err.message)
    }
  })

  connection.onCodeAction(async ({ textDocument, context }) => {
    const ours = context.diagnostics.filter((d) => d.source === 'tylix')
    const at = ours.length ? await open(textDocument.uri) : null
    if (!at) return []
    const { doc, view, project } = at
    const actions = []
    const fix = (diagnostic, title, edits, preferred = false) =>
      actions.push({ title, kind: 'quickfix', diagnostics: [diagnostic], isPreferred: preferred, edit: { changes: { [textDocument.uri]: edits } } })
    const insert = (e) => ({ range: toRange(doc.text, e), newText: e.newText })

    for (const d of ours) {
      const name = d.data?.name ?? doc.text.slice(offsetAt(doc.text, d.range.start), offsetAt(doc.text, d.range.end))
      if (d.code === 'unknown-component') {
        const pkg = view.packages.get(name)
        if (pkg) fix(d, `Import ${name} from "${pkg.specifier}"`, [insert(importEdit(doc.text, name, pkg.specifier))], true)
        const close = closestName(name, [...view.components.keys(), ...doc.imports.flatMap((i) => i.names.map((n) => n.local))])
        if (close) fix(d, `Change to <${close}>`, [{ range: d.range, newText: close }], !pkg)
        const file = path.join(project.root, 'app', 'pages', 'components', `${name}.tyx`)
        if (!pkg && canCreateFiles && !fs.existsSync(file)) {
          const zero = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }
          actions.push({
            title: `Create app/pages/components/${name}.tyx`,
            kind: 'quickfix',
            diagnostics: [d],
            edit: {
              documentChanges: [
                { kind: 'create', uri: uriOf(file), options: { ignoreIfExists: true } },
                { textDocument: { uri: uriOf(file), version: null }, edits: [{ range: zero, newText: `component ${name}\n\ntemplate\n  <div>${name}</div>\n` }] },
              ],
            },
          })
        }
      } else if (d.code === 'unknown-name') {
        const close = closestName(name, [...doc.symbols.map((s) => s.name), ...view.capabilities.keys()])
        if (close) fix(d, `Change to "${close}"`, [{ range: d.range, newText: close }], true)
        fix(d, `Declare "${name}" in state`, [insert(stateEdit(doc.text, name))], !close)
      } else if (d.code === 'html') {
        const tag = doc.text.slice(offsetAt(doc.text, d.range.start), offsetAt(doc.text, d.range.end))
        const m = /^\{\{\s*@html\s+([\s\S]*?)\s*\}\}$/.exec(tag)
        if (m) fix(d, 'Clean the HTML with sanitizeHtml()', [{ range: d.range, newText: `{{@html sanitizeHtml(${m[1]})}}` }], true)
      }
    }
    return actions
  })

  connection.onDocumentSymbol(async ({ textDocument }) => {
    const doc = await current(textDocument.uri)
    return doc && doc.kind !== 'other' ? documentSymbols(doc) : []
  })

  // `only`: the lines asked for, or the whole file.
  async function format(uri, options, only = null) {
    const at = await open(uri)
    if (!at) return []
    const { text } = at.doc
    const result = formatTyx(text, { tabSize: options.tabSize, insertSpaces: options.insertSpaces, markup: settings.markup })
    if (!result.edits) {
      // The compiler's errors are in the editor already; what only the
      // formatter minds is not, such as an unclosed block in an app whose
      // own compiler is older than that error.
      const name = path.basename(at.doc.file)
      if (result.problem && at.project.diagnoseTyx(text).diagnostics.length === 0) connection.window.showWarningMessage(`${name} was not formatted: ${result.problem}.`)
      else connection.console.log(`[tylix] ${name} was not formatted: ${result.problem ?? 'it has errors'}`)
      return []
    }
    return result.edits
      .map((e) => ({ range: toRange(text, e), newText: e.newText }))
      .filter((e) => !only || (e.range.start.line >= only.start.line && e.range.start.line <= only.end.line))
  }
  connection.onDocumentFormatting(({ textDocument, options }) => format(textDocument.uri, options))
  connection.onDocumentRangeFormatting(({ textDocument, range, options }) => format(textDocument.uri, options, range))

  // Pages, components, capabilities and API routes, by name.
  connection.onWorkspaceSymbol(async ({ query }) => {
    const q = query.toLowerCase()
    const out = []
    const KIND = { page: 1, component: 5, capability: 2 } // File, Class, Module
    for (const project of await Promise.all(projects.values())) {
      const { files, routes } = project.graph.graph()
      for (const f of files) {
        if (!KIND[f.kind] || !f.name?.toLowerCase().includes(q)) continue
        out.push({ name: f.name, kind: KIND[f.kind], containerName: f.rel, location: { uri: uriOf(f.file), range: toRange(f.text, { start: 0, end: 0 }) } })
      }
      for (const r of routes) {
        const name = `${r.method} ${r.path}`
        if (q && name.toLowerCase().includes(q)) out.push({ name, kind: 12, containerName: path.relative(project.root, r.file), location: { uri: uriOf(r.file), range: toRange(project.graph.entry(r.file).text, r) } })
      }
    }
    return out.slice(0, 500)
  })

  connection.onDidChangeWatchedFiles(async () => {
    for (const project of await Promise.all(projects.values())) project.graph.invalidate()
  })

  // ------------------------------------------------- the project view

  function describeProject(project) {
    const { files, features, routes, calls } = project.graph.graph()
    const text = (file) => project.graph.entry(file)?.text ?? ''
    const at = (x) => ({ uri: uriOf(x.file), file: path.relative(project.root, x.file).split(path.sep).join('/'), line: lineOf(text(x.file), x.start ?? 0) })
    const list = (kind) => files.filter((f) => f.kind === kind).map((f) => ({ name: f.name, ...at(f) }))
    const route = (r) => ({ method: r.method, path: r.path, feature: r.feature ?? null, action: r.action ?? null, ...at(r), calls: r.calls.map(at) })
    return {
      root: project.root,
      name: path.basename(project.root),
      pages: list('page'),
      components: list('component'),
      capabilities: list('capability'),
      features: features.map((f) => ({ name: f.manifest.name ?? path.basename(path.dirname(f.file)), table: f.manifest.table ?? null, ...at(f) })),
      routes: routes.map(route),
      // Calls to this app's API that no route in its source answers.
      unanswered: calls.filter((c) => !c.route && c.path.startsWith('/api/') && !BUILT_IN_API.test(c.path)).map((c) => ({ method: c.method, path: c.path, ...at(c) })),
    }
  }

  connection.onRequest('tylix/graph', async ({ folders = [] }) => {
    const roots = [...new Set(folders.flatMap(findProjects))]
    const out = []
    for (const root of roots) {
      const project = await projectFor(path.join(root, 'package.json'))
      await project.ready
      out.push(describeProject(project))
    }
    return out
  })

  connection.onRequest('tylix/index', async () => {
    let files = 0
    for (const project of await Promise.all(projects.values())) {
      project.graph.invalidate()
      project.ready = project.graph.warm()
      await project.ready
      files += project.graph.graph().files.length
    }
    return { projects: projects.size, files }
  })

  connection.onRequest('tylix/related', async ({ uri, position }) => {
    const file = fileOf(uri)
    if (!file) return []
    const project = await projectFor(file)
    await project.ready
    project.graph.invalidate()
    const { routes } = project.graph.graph()
    const text = project.graph.entry(file)?.text
    if (text === undefined) return []
    const offset = offsetAt(text, position)
    const show = (x, label) => {
      const range = toRange(project.graph.entry(x.file)?.text ?? '', x)
      return { label, description: `${path.relative(project.root, x.file).split(path.sep).join('/')}:${range.start.line + 1}`, uri: uriOf(x.file), range }
    }
    // In a page: the routes its calls reach, the one under the cursor alone.
    const calls = callsIn(text)
    const under = calls.filter((c) => offset >= c.start && offset <= c.end)
    const wanted = under.length ? under : calls
    const reached = routes.filter((r) => r.calls.some((c) => c.file === file && wanted.some((w) => w.start === c.start)))
    if (reached.length) return reached.map((r) => show(r, `${r.method} ${r.path}`))
    // In the backend: who calls the route on the cursor's line, or
    // any of the file's.
    const own = routes.filter((r) => r.file === file)
    const line = lineOf(text, offset)
    const near = own.filter((r) => lineOf(text, r.start) === line)
    const list = near.length ? near : own
    return list.flatMap((r) => r.calls.map((c) => show(c, `${r.method} ${r.path}`)))
  })

  connection.onShutdown(() => types.dispose())

  documents.listen(connection)
  connection.listen()
  return connection
}
