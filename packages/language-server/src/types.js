// What TypeScript knows inside a .tyx file: members of any expression
// (post.data.|), local variables, the type of what is under the cursor,
// and the arguments a call takes.
//
// The TypeScript text is the one @tylix/compiler checks the page as
// (virtualPage). It is generated, so its positions are not the file's.
// Instead of mapping them, a marker name is written at the cursor before
// the page is turned into TypeScript, and TypeScript is asked about the
// place where the marker comes out.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { virtualPage } from '@tylix/compiler/src/typecheckPage.js'
import { extractImports } from '@tylix/compiler/src/imports/extractImports.js'
import { loadTypescript } from '@tylix/compiler/src/typecheck/loadTypescript.js'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import { stringEnd } from './regions.js'

const MARK = '__tyxCursor__'
const PAGE = '/__tyx_page.ts'
const HELPERS = '/__tyx_helpers.ts'

// Next to the bundled server in the VS Code extension, else in the
// compiler package.
function globalsFile() {
  const bundled = fileURLToPath(new URL('./tylix-globals.d.ts', import.meta.url))
  if (fs.existsSync(bundled)) return bundled
  const compiler = createRequire(import.meta.url).resolve('@tylix/compiler')
  return path.join(path.dirname(compiler), 'typecheck', 'tylix-globals.d.ts')
}

// Loop variables come out as `of (list as any[])`, which is right for
// checking and says nothing to complete: take the list's own type.
const EACH = /^(\s*for \(const .+? of )\((.*) as any\[\]\)\) \{$/gm
const EACH_HELPER = '\ndeclare function __tyxEach<T>(list: Iterable<T> | ArrayLike<T> | null | undefined): T[];\n'

export function createTypeService() {
  let ts = null
  let service = null
  let page = { text: '', version: 0 }
  let helpers = { text: '', version: 0 }

  function start() {
    ts = loadTypescript()
    const globals = globalsFile()
    const disk = new Map()
    const snapshot = (text) => ts.ScriptSnapshot.fromString(text)
    service = ts.createLanguageService({
      getCompilationSettings: () => ({ strict: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, noEmit: true, skipLibCheck: true, types: [] }),
      getScriptFileNames: () => [PAGE, HELPERS, globals],
      getScriptVersion: (f) => (f === PAGE ? `${page.version}` : f === HELPERS ? `${helpers.version}` : '1'),
      getScriptSnapshot: (f) => {
        if (f === PAGE) return snapshot(page.text)
        if (f === HELPERS) return snapshot(helpers.text)
        if (!disk.has(f)) {
          const text = ts.sys.readFile(f)
          disk.set(f, text === undefined ? undefined : snapshot(text))
        }
        return disk.get(f)
      },
      getCurrentDirectory: () => '/',
      getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
      fileExists: ts.sys.fileExists,
      readFile: ts.sys.readFile,
    })
  }

  // Puts the marker over text[from, to), builds the page and returns where
  // the marker is in it, or null when the page doesn't parse around it.
  function ask({ text, kind, language, apiHelpers = '' }, from, to) {
    if (kind !== 'page' && kind !== 'component') return null
    let source
    try {
      const marked = text.slice(0, from) + MARK + text.slice(to)
      const clean = extractImports(marked).source
      const asPage = kind === 'component' ? clean.replace(/^(\s*)component(\s)/, '$1page     $2') : clean
      // A block is typed before its end: {{#each post in posts}}{{ post. }}
      source = virtualPage(asPage, { ...language, openBlocks: true }).source
    } catch {
      return null
    }
    source = source.replace(EACH, '$1__tyxEach($2)) {') + EACH_HELPER
    const at = source.indexOf(MARK)
    if (at === -1) return null
    if (!service) start()
    page = { text: source, version: page.version + 1 }
    if (helpers.text !== apiHelpers) helpers = { text: apiHelpers, version: helpers.version + 1 }
    return at
  }

  const plain = (parts) => ts.displayPartsToString(parts ?? [])
  const isInternal = (name) => name.startsWith('__')

  return {
    // The members after a dot at `offset`, or with `locals`, the variables
    // and helpers in scope: [{ name, kind, method }].
    completions(doc, start, end, { locals = false } = {}) {
      const at = ask(doc, start, end)
      if (at === null) return []
      const found = service.getCompletionsAtPosition(PAGE, at, { includeCompletionsWithInsertText: false })
      if (!found || (!locals && !found.isMemberCompletion)) return []
      return found.entries
        .filter((e) => !isInternal(e.name) && e.name !== MARK && e.kind !== 'warning')
        .filter((e) => !locals || (/^(const|let|parameter|local var|local function|function)$/.test(e.kind) && !/\bdeclare\b/.test(e.kindModifiers ?? '')))
        .map((e) => ({ name: e.name, kind: e.kind, sortText: e.sortText }))
    },

    // { signature, documentation } of the name at [start, end), or null.
    describe(doc, start, end) {
      const name = doc.text.slice(start, end)
      const at = ask(doc, start, end)
      if (at === null) return null
      const d = service.getCompletionEntryDetails(PAGE, at, name, {}, undefined, {}, undefined)
      if (!d) return null
      return { signature: plain(d.displayParts), documentation: plain(d.documentation) }
    },

    // LSP's SignatureHelp for the call around `offset`, or null.
    signature(doc, offset) {
      const arg = argumentAt(doc.text, offset)
      if (!arg) return null
      const at = ask(doc, arg.start, arg.end)
      if (at === null) return null
      const help = service.getSignatureHelpItems(PAGE, at, undefined)
      if (!help) return null
      return {
        activeSignature: help.selectedItemIndex,
        activeParameter: help.argumentIndex,
        signatures: help.items.map((item) => ({
          label: plain(item.prefixDisplayParts) + item.parameters.map((p) => plain(p.displayParts)).join(plain(item.separatorDisplayParts)) + plain(item.suffixDisplayParts),
          documentation: plain(item.documentation),
          parameters: item.parameters.map((p) => ({ label: plain(p.displayParts), documentation: plain(p.documentation) })),
        })),
      }
    },

    dispose() {
      service?.dispose()
      service = null
    },
  }
}

// The call argument the cursor is in: { start, end } in `text`, or null
// outside a call. Looks back at most 2,000 characters.
export function argumentAt(text, offset) {
  let depth = 0
  let open = -1
  for (let i = offset - 1; i >= Math.max(0, offset - 2000); i--) {
    const c = text[i]
    if (c === ')' || c === ']' || c === '}') depth++
    else if (c === '(' || c === '[' || c === '{') {
      if (depth > 0) depth--
      else if (c !== '(') return null
      else {
        open = i
        break
      }
    }
  }
  if (open === -1) return null
  const before = text.slice(Math.max(0, open - 20), open)
  if (!/[\w$)\]>]\s*$/.test(before) || /\b(?:if|for|while|switch|catch)\s*$/.test(before)) return null
  // Forward from the bracket, so commas inside strings don't count.
  let start = open + 1
  let i = start
  depth = 0
  while (i < text.length) {
    const c = text[i]
    if (c === '"' || c === "'" || c === '`') {
      const close = stringEnd(text, i)
      if (close !== -1) {
        i = close
        continue
      }
    }
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return c === ')' && i >= offset ? { start, end: i } : null
      depth--
    } else if (c === ',' && depth === 0) {
      if (i >= offset) return { start, end: i }
      start = i + 1
    }
    i++
  }
  return null
}
