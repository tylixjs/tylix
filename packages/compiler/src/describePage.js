// What a page declares about itself, without compiling it: the sections a
// route table needs (title, meta, permissions, needs, prefetch, loads,
// search).
// `tylix routes` and the page bundle's manifest read it (contract/router/
// manifest.md). Lines are lines of the .tyx file, 1-based.
import { Lexer } from './lexer/Lexer.js'
import { Parser } from './parser/Parser.js'
import { normalizeLanguageOptions } from './parser/languageOptions.js'
import { parsePageFile } from './parser/parsePageFile.js'
import { pageSearchRules } from './codegen/searchRules.js'

// `source` is the page text with its import lines blanked out
// (extractImports), as for renderPageDocument.
export function describePage(source, { language } = {}) {
  const { pageName, script, scriptStartLine } = parsePageFile(source)
  const lines = source.split('\n')
  const fileLine = (line) => line + scriptStartLine - 1
  // The 1-based column of `word` on a file line, 1 if it isn't there.
  const column = (line, word) => {
    const at = (lines[line - 1] ?? '').indexOf(word)
    return at < 0 ? 1 : at + 1
  }

  let page = null
  if (script.trim().length > 0) {
    try {
      page = new Parser(new Lexer(script).tokenize(), normalizeLanguageOptions(language ?? {})).parse()
    } catch (err) {
      const match = /at line (\d+)/.exec(err.message ?? '')
      if (match) {
        const line = fileLine(Number(match[1]))
        err.message = err.message.replace(match[0], `at line ${line}`)
        err.line = line
      }
      throw err
    }
  }

  const meta = {}
  const metaLines = {}
  for (const entry of page?.meta ?? []) {
    meta[entry.key] = entry.value
    const line = fileLine(entry.line)
    metaLines[entry.key] = { line, column: column(line, entry.key) }
  }

  // The `search` section's rules, normalized; a rule that breaks names
  // its file line.
  for (const entry of page?.search ?? []) entry.line = fileLine(entry.line)
  const search = page ? pageSearchRules(page, pageName) : null

  return {
    name: pageName,
    title: page?.title ?? null,
    meta,
    metaLines,
    permissions: (page?.permissions ?? []).map((p) => p.name),
    needs: (page?.needs ?? []).map((n) => n.name),
    prefetch: (page?.prefetch ?? []).map((p) => `${p.capability}.${p.member}`),
    loads: (page?.load ?? []).map((l) => ({ name: l.name, required: Boolean(l.required), stream: Boolean(l.stream) })),
    search,
  }
}
