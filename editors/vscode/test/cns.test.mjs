// Common Sense (.cns): the grammar, tokenized with the engine VS Code uses,
// and the files the manifest names for the language.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import vsctm from 'vscode-textmate'
import oniguruma from 'vscode-oniguruma'

const require = createRequire(import.meta.url)
const EXT = new URL('../', import.meta.url)
const read = (file) => fs.readFileSync(new URL(file, EXT), 'utf8')
const wasm = fs.readFileSync(require.resolve('vscode-oniguruma/release/onig.wasm'))
await oniguruma.loadWASM(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength))
const registry = new vsctm.Registry({
  onigLib: Promise.resolve({
    createOnigScanner: (p) => new oniguruma.OnigScanner(p),
    createOnigString: (s) => new oniguruma.OnigString(s),
  }),
  loadGrammar: async () => vsctm.parseRawGrammar(read('syntaxes/cns.tmLanguage.json'), 'cns.json'),
})
const grammar = await registry.loadGrammar('source.cns')

function tokenize(text) {
  let stack = vsctm.INITIAL
  const tokens = []
  for (const line of text.split('\n')) {
    const r = grammar.tokenizeLine(line, stack)
    for (const t of r.tokens) tokens.push({ text: line.slice(t.startIndex, t.endIndex), scopes: t.scopes.join(' ') })
    stack = r.ruleStack
  }
  return { tokens, depth: stack.depth }
}
const scopes = (tokens, text, nth = 0) => {
  const found = tokens.filter((t) => t.text === text)
  assert.ok(found[nth], `no token "${text}" (#${nth}); tokens: ${tokens.map((t) => t.text).join('|')}`)
  return found[nth].scopes
}

const { tokens } = tokenize(`import shop/orders as old // note

pub struct Account: Storable {
    private balance: Int

    fn deposit(mut self, amount: Int) { self.balance += amount }
}

fn main() {
    let price = 19.90d
    var mask = 0xff
    for i in 1..5 { print("\${old.name({ i })} \\n costs \${price}") }
    scope limit 4 { spawn work(1.5e-3) }
    match found { Some(x) => true, None => Status.Open }
}`)

test('declarations, keywords and modifiers', () => {
  assert.match(scopes(tokens, 'import'), /keyword\.control\.import/)
  assert.match(scopes(tokens, 'shop/orders'), /entity\.name\.namespace/)
  assert.match(scopes(tokens, 'as'), /keyword\.control\.as/)
  assert.match(scopes(tokens, 'struct'), /storage\.type\.struct/)
  assert.match(scopes(tokens, 'Account'), /entity\.name\.type\.struct/)
  assert.match(scopes(tokens, 'main'), /entity\.name\.function/)
  for (const word of ['pub', 'private', 'mut']) assert.match(scopes(tokens, word), /storage\.modifier/, word)
  for (const word of ['for', 'in', 'scope', 'limit', 'spawn', 'match']) assert.match(scopes(tokens, word), /keyword\.control/, word)
  assert.match(scopes(tokens, 'self'), /variable\.language\.self/)
  assert.match(scopes(tokens, ' note'), /comment\.line/)
})

test('types, fields, calls and numbers', () => {
  for (const word of ['Int', 'Storable', 'Some', 'None', 'Status', 'Open']) assert.match(scopes(tokens, word), /entity\.name\.type/, word)
  assert.match(scopes(tokens, 'balance'), /variable\.other\.property/)
  assert.match(scopes(tokens, 'balance', 1), /variable\.other\.property/)
  assert.match(scopes(tokens, 'work'), /entity\.name\.function\.call/)
  // A method's whole name, not `.ad` and `d`.
  assert.match(scopes(tokenize('list.add(1)').tokens, 'add'), /entity\.name\.function\.call/)
  assert.match(scopes(tokens, '19.90d'), /constant\.numeric\.decimal/)
  assert.match(scopes(tokens, '0xff'), /constant\.numeric\.hex/)
  assert.match(scopes(tokens, '1.5e-3'), /constant\.numeric/)
  // A range, not the number `1.`.
  assert.match(scopes(tokens, '1'), /constant\.numeric/)
  assert.match(scopes(tokens, '..'), /keyword\.operator/)
})

test('strings: escapes, ${...} with braces inside, and an end at the line’s end', () => {
  assert.match(scopes(tokens, '\\n'), /string\.quoted.*constant\.character\.escape/)
  assert.match(scopes(tokens, 'name'), /meta\.embedded\.expression.*entity\.name\.function\.call/)
  assert.match(scopes(tokens, ' costs '), /string\.quoted\.double\.cns$/)
  const base = tokenize('').depth
  for (const line of ['"open', '"open ${a', '"open ${ { a']) assert.equal(tokenize(`${line}\n`).depth, base, line)
  assert.match(scopes(tokenize('"open\nlet x = 1').tokens, 'let'), /storage\.type/)
  assert.match(scopes(tokenize('"\\q"').tokens, '\\q'), /invalid\.illegal/)
})

test('the manifest names files that exist, and the icon theme has the logo', () => {
  const { languages, grammars } = JSON.parse(read('package.json')).contributes
  const language = languages.find((l) => l.id === 'cns')
  const files = [language.configuration, language.icon.light, language.icon.dark, grammars.find((g) => g.language === 'cns').path]
  for (const file of files) assert.ok(fs.existsSync(new URL(file, EXT)), file)
  const { comments, indentationRules } = JSON.parse(read(language.configuration))
  assert.equal(comments.lineComment, '//')
  const indents = new RegExp(indentationRules.increaseIndentPattern)
  for (const line of ['fn main() {', 'let a = [', 'f( // why']) assert.match(line, indents)
  for (const line of ['fn a() { b() }', '// {', 'let a = 1']) assert.doesNotMatch(line, indents)

  const theme = JSON.parse(read('icons/tylix-icon-theme.json'))
  assert.deepEqual([theme.fileExtensions.cns, theme.light.fileExtensions.cns, theme.fileNames['common.toml']], ['cns', 'cns-light', 'cns'])
})
