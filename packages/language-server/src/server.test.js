// Drives the real binary over stdio, the way an editor does.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// TYLIX_LS_BIN runs the same test against a bundled server
// (editors/vscode/dist/server.cjs).
const BIN = process.env.TYLIX_LS_BIN ?? fileURLToPath(new URL('./bin.js', import.meta.url))

function startClient() {
  const child = spawn(process.execPath, [BIN, '--stdio'], { stdio: ['pipe', 'pipe', 'inherit'] })
  let buffer = Buffer.alloc(0)
  let nextId = 1
  const pending = new Map()
  const notifications = []
  const waiters = []

  child.stdout.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    for (;;) {
      const headerEnd = buffer.indexOf('\r\n\r\n')
      if (headerEnd === -1) return
      const length = Number(/Content-Length: (\d+)/i.exec(buffer.slice(0, headerEnd).toString())[1])
      if (buffer.length < headerEnd + 4 + length) return
      const msg = JSON.parse(buffer.slice(headerEnd + 4, headerEnd + 4 + length).toString())
      buffer = buffer.slice(headerEnd + 4 + length)
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg)
        pending.delete(msg.id)
      } else if (msg.method) {
        if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: null })
        notifications.push(msg)
        for (const w of [...waiters]) w()
      }
    }
  })

  function send(msg) {
    const body = Buffer.from(JSON.stringify(msg))
    child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`)
    child.stdin.write(body)
  }

  return {
    request(method, params) {
      const id = nextId++
      send({ jsonrpc: '2.0', id, method, params })
      return new Promise((resolve) => pending.set(id, (m) => resolve(m.result)))
    },
    notify(method, params) {
      send({ jsonrpc: '2.0', method, params })
    },
    // Resolves with the first notification matching `pred`, waiting
    // for one to arrive if needed.
    waitFor(pred, timeout = 10000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for notification')), timeout)
        const check = () => {
          const i = notifications.findIndex(pred)
          if (i > -1) {
            clearTimeout(timer)
            waiters.splice(waiters.indexOf(check), 1)
            resolve(notifications.splice(i, 1)[0])
          }
        }
        waiters.push(check)
        check()
      })
    },
    async close() {
      await this.request('shutdown')
      this.notify('exit')
      await new Promise((r) => child.on('exit', r))
    },
  }
}

function makeProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylix-ls-'))
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), text)
  }
  return dir
}

const diagnosticsFor = (uri) => (n) =>
  n.method === 'textDocument/publishDiagnostics' && n.params.uri === uri

test('language server: diagnostics, typecheck, completion, hover, definition, symbols', async () => {
  const dir = makeProject({
    'package.json': '{"type":"module"}',
    'tsconfig.json': '{}',
    'tylix.config.ts': 'export default { compiler: { not: "loose" } }\n',
    'app/capabilities/Auth.tyx': 'capability Auth\n\nstate\n  user: null\n\naction\n  logout() {\n    this.user = null\n  }\n',
  })
  const file = path.join(dir, 'app', 'pages', 'Index.tyx')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const uri = pathToFileURL(file).href
  const client = startClient()
  try {
    const init = await client.request('initialize', {
      processId: process.pid,
      rootUri: pathToFileURL(dir).href,
      capabilities: {},
      initializationOptions: { trusted: false },
    })
    assert.equal(init.capabilities.hoverProvider, true)
    client.notify('initialized', {})

    // 1. syntax error, positioned
    const broken = 'page Index\n\nstate\n  count(number): 0\n\ntemplate\n  <p>{{ count + }}</p>\n'
    client.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'tyx', version: 1, text: broken } })
    let diag = await client.waitFor(diagnosticsFor(uri))
    assert.equal(diag.params.diagnostics.length, 1)
    assert.deepEqual(diag.params.diagnostics[0].range.start, { line: 6, character: 15 })
    assert.equal(diag.params.diagnostics[0].code, 'syntax')

    // 2. fixed -> clean, then a type error arrives from the typecheck pass
    const typed = 'page Index\n\nstate\n  count(number): 0\n  items: []\n\ntemplate\n  <p>{{ count.toUpperCase() }} {{ not items has 1 }}</p>\n'
    client.notify('textDocument/didChange', {
      textDocument: { uri, version: 2 },
      contentChanges: [{ text: typed }],
    })
    diag = await client.waitFor((n) => diagnosticsFor(uri)(n) && n.params.version === 2 && n.params.diagnostics.length > 0)
    assert.equal(diag.params.diagnostics[0].code, 'typecheck')
    assert.equal(diag.params.diagnostics[0].range.start.line, 7)
    assert.match(diag.params.diagnostics[0].message, /toUpperCase/)

    // 3. completion inside {{ }}, including the project's capability
    const items = await client.request('textDocument/completion', {
      textDocument: { uri },
      position: { line: 7, character: 8 },
    })
    const labels = items.map((i) => i.label)
    assert.ok(labels.includes('count') && labels.includes('items') && labels.includes('Auth'))

    // 4. hover on `count` in the template
    const h = await client.request('textDocument/hover', {
      textDocument: { uri },
      position: { line: 7, character: 9 },
    })
    assert.match(h.contents.value, /\(state\) count: number/)

    // 5. definition of `count` -> its state line in the same file
    const def = await client.request('textDocument/definition', {
      textDocument: { uri },
      position: { line: 7, character: 9 },
    })
    assert.equal(def.uri, uri)
    assert.deepEqual(def.range.start, { line: 3, character: 2 })

    // 6. outline
    const symbols = await client.request('textDocument/documentSymbol', { textDocument: { uri } })
    assert.deepEqual(symbols.map((s) => s.name), ['count', 'items'])

    // 7. a generator template that happens to be .tyx: no diagnostics
    const gen = pathToFileURL(path.join(dir, 'gen.tyx')).href
    client.notify('textDocument/didOpen', {
      textDocument: { uri: gen, languageId: 'tyx', version: 1, text: '/** Generated */\nimport { {{Model}} } from "x"\n' },
    })
    diag = await client.waitFor(diagnosticsFor(gen))
    assert.deepEqual(diag.params.diagnostics, [])
  } finally {
    await client.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('language server: references, rename, quick fixes, signature help, types and the project graph', async () => {
  const dir = makeProject({
    'package.json': '{"type":"module"}',
    'tylix.config.js': 'export default {}\n',
    'app/routes/posts.js': 'export default (router) => {\n  router.get("/api/posts", (req, res) => res.json([]))\n}\n',
    'app/pages/components/Card.tyx': 'component Card\n\nprops\n  title: string\n\ntemplate\n  <b>{{ title }}</b>\n',
    'app/pages/Index.tyx':
      'page Index\n\nstate\n  rows(Row[]): []\n\ntype Row = { id: number }\n\nload\n  posts: GET "/api/posts"\n\naction\n  pick(id: number) {\n    this.rows = []\n  }\n\ntemplate\n  <Crad title="x" />\n  {{#each r in rows}}<Card title="{{ r.id }}" onclick="{{ pick(r.id) }}" />{{/each}}\n',
  })
  const uriOf = (rel) => pathToFileURL(path.join(dir, rel)).href
  const uri = uriOf('app/pages/Index.tyx')
  const text = fs.readFileSync(path.join(dir, 'app/pages/Index.tyx'), 'utf-8')
  const at = (needle, plus = 0) => {
    const before = text.slice(0, text.indexOf(needle) + plus).split('\n')
    return { textDocument: { uri }, position: { line: before.length - 1, character: before.at(-1).length } }
  }
  const client = startClient()
  try {
    await client.request('initialize', { processId: process.pid, rootUri: pathToFileURL(dir).href, capabilities: { workspace: { workspaceEdit: { resourceOperations: ['create'] } } }, initializationOptions: { trusted: false } })
    client.notify('initialized', {})
    client.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'tyx', version: 1, text } })
    const { params } = await client.waitFor((n) => diagnosticsFor(uri)(n) && n.params.diagnostics.length > 0)
    assert.deepEqual(params.diagnostics.map((d) => [d.code, d.severity]), [['unknown-component', 2]])

    const actions = await client.request('textDocument/codeAction', { textDocument: { uri }, range: params.diagnostics[0].range, context: { diagnostics: params.diagnostics } })
    assert.deepEqual(actions.map((a) => a.title), ['Change to <Card>', 'Create app/pages/components/Crad.tyx'])

    const refs = await client.request('textDocument/references', { ...at('rows('), context: { includeDeclaration: true } })
    assert.equal(refs.length, 3)
    const range = await client.request('textDocument/prepareRename', at('rows('))
    assert.equal(range.placeholder, 'rows')
    const edit = await client.request('textDocument/rename', { ...at('rows('), newName: 'list' })
    assert.equal(edit.changes[uri].length, 3)
    assert.equal(await client.request('textDocument/rename', { ...at('rows('), newName: 'pick' }), undefined) // an error

    const members = await client.request('textDocument/completion', at('r.id }}"', 2))
    assert.deepEqual(members.map((m) => m.label), ['id'])
    const help = await client.request('textDocument/signatureHelp', at('pick(r.id', 5))
    assert.match(help.signatures[0].label, /pick\(id: number\)/)

    // The API route, both ways.
    const route = await client.request('textDocument/definition', at('/api/posts', 3))
    assert.equal(route.uri, uriOf('app/routes/posts.js'))
    assert.equal(route.range.start.line, 1)
    const callers = await client.request('tylix/related', { uri: uriOf('app/routes/posts.js'), position: { line: 1, character: 4 } })
    assert.deepEqual(callers.map((c) => [c.label, c.uri]), [['GET /api/posts', uri]])
    const card = await client.request('textDocument/definition', at('<Card', 2))
    assert.equal(card.uri, uriOf('app/pages/components/Card.tyx'))

    const [project] = await client.request('tylix/graph', { folders: [dir] })
    assert.deepEqual([project.pages.length, project.components.length, project.routes.length, project.routes[0].calls.length, project.unanswered.length], [1, 1, 1, 1, 0])
    const symbols = await client.request('workspace/symbol', { query: 'card' })
    assert.deepEqual(symbols.map((s) => s.name), ['Card'])
  } finally {
    await client.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

const UNCLOSED = 'page B\n\ntemplate\n  <div>\n    {{#if a}}x\n  </div>\n'

test('language server: formats a file and a range, not one with errors', async () => {
  const dir = makeProject({ 'package.json': '{}', 'tylix.config.js': 'export default {}\n' })
  const client = startClient()
  const options = { tabSize: 2, insertSpaces: true }
  const open = (name, text) => {
    const uri = pathToFileURL(path.join(dir, 'app', 'pages', name)).href
    client.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'tyx', version: 1, text } })
    return { uri }
  }
  try {
    const init = await client.request('initialize', { processId: process.pid, rootUri: pathToFileURL(dir).href, capabilities: {}, initializationOptions: { trusted: false, formatMarkup: 'nested' } })
    assert.equal(init.capabilities.documentFormattingProvider, true)
    client.notify('initialized', {})
    const page = open('A.tyx', 'page A\n\nstate\na: 1\n\ntemplate\n<div>\n{{#if a}}\n<p>x</p>\n{{/if}}\n</div>\n')
    const edits = await client.request('textDocument/formatting', { textDocument: page, options })
    assert.deepEqual(edits.map((e) => [e.range.start.line, e.newText.length]), [[3, 2], [6, 2], [7, 4], [8, 6], [9, 4], [10, 2]])
    const range = { start: { line: 3, character: 0 }, end: { line: 3, character: 4 } }
    const some = await client.request('textDocument/rangeFormatting', { textDocument: page, range, options })
    assert.deepEqual(some.map((e) => e.range.start.line), [3])

    // An unclosed block is the compiler's error: it is in Problems already.
    const odd = open('B.tyx', UNCLOSED)
    assert.deepEqual(await client.request('textDocument/formatting', { textDocument: odd, options }), [])
    const { params } = await client.waitFor((n) => diagnosticsFor(odd.uri)(n) && n.params.diagnostics.length > 0)
    assert.equal(params.diagnostics[0].message, 'Unclosed block: {{#if a}} needs a {{/if}} before </div>')
    assert.deepEqual(params.diagnostics[0].range, { start: { line: 4, character: 4 }, end: { line: 4, character: 13 } })
  } finally {
    await client.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('language server: says why it can’t format what the app’s older compiler accepts', async () => {
  const dir = makeProject({
    'package.json': '{}',
    'tylix.config.js': 'export default {}\n',
    'node_modules/@tylix/compiler/package.json': '{ "name": "@tylix/compiler", "type": "module", "main": "index.js" }',
    'node_modules/@tylix/compiler/index.js': "export const diagnoseTyx = () => ({ kind: 'page', name: 'B', diagnostics: [], warnings: [], symbols: [], imports: [] })\n",
  })
  const client = startClient()
  try {
    await client.request('initialize', { processId: process.pid, rootUri: pathToFileURL(dir).href, capabilities: {}, initializationOptions: { trusted: true, typecheck: 'never' } })
    client.notify('initialized', {})
    const uri = pathToFileURL(path.join(dir, 'app', 'pages', 'B.tyx')).href
    client.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'tyx', version: 1, text: UNCLOSED } })
    assert.deepEqual(await client.request('textDocument/formatting', { textDocument: { uri }, options: { tabSize: 2, insertSpaces: true } }), [])
    const said = await client.waitFor((n) => n.method === 'window/showMessageRequest' || n.method === 'window/showMessage')
    assert.match(said.params.message, /B\.tyx was not formatted: line 5: \{\{#if\}\} is still open at <\/div> on line 6\./)
  } finally {
    await client.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
