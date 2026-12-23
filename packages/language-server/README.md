# @tylix/language-server

A [Language Server Protocol](https://microsoft.github.io/language-server-protocol/) server for Tylix `.tyx` files. The Tylix VS Code extension bundles it; other editors can run it directly.

- Errors as you type, at the exact line and column, from `@tylix/compiler`
- Type checking in TypeScript projects (`tsconfig.json` or `tylix.config.ts`)
- Completion: members of any expression with their types, `{{#each}}` loop variables, locals, capabilities, components and their props (with the import, for component packages), API routes, page routes, section keywords
- Hover, signature help, go to definition, document and workspace symbols
- Find references and rename across files, scoped: loop variables of the same name are left alone
- Warnings with quick fixes for template names nothing declares and component tags no component has
- Formatting of a document or a range: indentation and blank lines only, never joining or splitting a line
- The app's API routes (Node, Rust and Go) linked to the pages that call them

Only files that start with `page`, `component` or `capability` are analysed. Other `.tyx` files (code-generator templates) get no diagnostics.

## Use it from any editor

```sh
npm install -g @tylix/language-server
tylix-language-server --stdio
```

Neovim (0.11+):

```lua
vim.filetype.add({ extension = { tyx = 'tyx' } })
vim.lsp.config('tylix', {
  cmd = { 'tylix-language-server', '--stdio' },
  filetypes = { 'tyx' },
  root_markers = { 'tylix.config.ts', 'tylix.config.js', 'package.json' },
})
vim.lsp.enable('tylix')
```

Helix (`languages.toml`):

```toml
[language-server.tylix]
command = "tylix-language-server"
args = ["--stdio"]

[[language]]
name = "tyx"
scope = "source.tyx"
file-types = ["tyx"]
language-servers = ["tylix"]
```

## Initialization options

| Option | Default | |
| --- | --- | --- |
| `trusted` | `true` | `false` keeps the server on its own bundled compiler and never loads `@tylix/compiler` from the project. |
| `typecheck` | `"auto"` | `"auto"` (TypeScript projects), `"always"` or `"never"`. |
| `lint` | `true` | `false` turns off the warnings for unknown names and components. |
| `formatMarkup` | `"auto"` | Where `{{#if}}` and `{{#each}}` tags go when formatting: `"nested"`, `"flush"` (left margin), or `"auto"` (the way the file already does it). |

Compiler switches such as `compiler: { not: 'loose' }` are read from the project's `tylix.config` file as text. The config is never executed.

## HTML and CSS

The server leaves the HTML in `template` and the CSS in `style` to the editor's own servers. `virtualDocument(text, 'html' | 'css')` from `@tylix/language-server/regions` gives the text to ask them about, with every position the same as in the `.tyx` file.

## Requests for a project view

| Request | |
| --- | --- |
| `tylix/graph` `{ folders }` | Each Tylix app in the folders: pages, components, capabilities, features, and API routes with their callers. |
| `tylix/related` `{ uri, position }` | From a page, the routes it calls; from a backend file, the callers of its routes. |
| `tylix/index` `{}` | Reads every open app again. |

## Embedding

```js
import { startServer } from '@tylix/language-server'
startServer() // uses createConnection(ProposedFeatures.all): --stdio, --node-ipc or --socket
```

`@tylix/language-server/analysis` exports the editor-independent pieces (`completions`, `hover`, `definition`, `documentSymbols`).
