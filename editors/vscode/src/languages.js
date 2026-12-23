// The languages a Tylix app is written in, and what gives VS Code each
// one's completion and errors. Tylix does .tyx itself; for the others this
// says which extension does, and whether it is there. Nothing here starts
// or downloads a language server.
//
//   ids         VS Code's language ids
//   builtIn     VS Code ships it
//   extensions  extensions that provide it, the suggested one first
//   stack       a backend or frontend Tylix has: opening such a file in a
//               Tylix app without its extension is worth one suggestion
//   backend     Tylix shows its errors on save without one (backend.js)
const LANGUAGES = [
  { name: 'Tylix', ids: ['tyx'], own: true },
  { name: 'JavaScript and TypeScript', ids: ['javascript', 'typescript', 'javascriptreact', 'typescriptreact'], builtIn: true },
  { name: 'HTML', ids: ['html'], builtIn: true },
  { name: 'CSS, SCSS and Less', ids: ['css', 'scss', 'less'], builtIn: true },
  { name: 'JSON', ids: ['json', 'jsonc'], builtIn: true },
  { name: 'Go', ids: ['go'], extensions: ['golang.go'], server: 'gopls', stack: true, backend: true },
  { name: 'Rust', ids: ['rust'], extensions: ['rust-lang.rust-analyzer'], server: 'rust-analyzer', stack: true, backend: true },
  { name: 'Vue', ids: ['vue'], extensions: ['Vue.volar'], server: 'Vue language server', stack: true },
  { name: 'Svelte', ids: ['svelte'], extensions: ['svelte.svelte-vscode'], server: 'Svelte language server', stack: true },
  { name: 'Angular templates', ids: [], extensions: ['Angular.ng-template'], server: 'Angular language server' },
  { name: 'Java', ids: ['java'], extensions: ['redhat.java', 'oracle.oracle-java'], server: 'Eclipse JDT LS' },
  { name: 'PHP', ids: ['php'], extensions: ['bmewburn.vscode-intelephense-client', 'devsense.phptools-vscode'], server: 'Intelephense' },
  { name: 'Python', ids: ['python'], extensions: ['ms-python.python', 'ms-python.vscode-pylance'], server: 'Pylance' },
  { name: 'C and C++', ids: ['c', 'cpp'], extensions: ['llvm-vs-code-extensions.vscode-clangd', 'ms-vscode.cpptools'], server: 'clangd' },
  { name: 'C#', ids: ['csharp'], extensions: ['ms-dotnettools.csharp'], server: 'Roslyn' },
  { name: 'Kotlin', ids: ['kotlin'], extensions: ['fwcd.kotlin'], server: 'Kotlin language server' },
  { name: 'Swift', ids: ['swift'], extensions: ['swiftlang.swift-vscode'], server: 'SourceKit-LSP' },
  { name: 'Ruby', ids: ['ruby'], extensions: ['Shopify.ruby-lsp'], server: 'Ruby LSP' },
  { name: 'Dart', ids: ['dart'], extensions: ['Dart-Code.dart-code'], server: 'Dart analysis server' },
]

// { state: 'own' | 'built-in' | 'installed' | 'missing', extension } where
// `extension` is the installed one, or the one to suggest.
// `isInstalled(id)` asks the editor.
function statusOf(language, isInstalled) {
  if (language.own) return { state: 'own', extension: null }
  if (language.builtIn) return { state: 'built-in', extension: null }
  const installed = language.extensions.find(isInstalled)
  return installed ? { state: 'installed', extension: installed } : { state: 'missing', extension: language.extensions[0] }
}

const languageFor = (id) => LANGUAGES.find((l) => l.ids.includes(id)) ?? null

module.exports = { LANGUAGES, languageFor, statusOf }
