# Tylix for VS Code

Marketplace ID: `tylix.tyx-language`. It replaces the earlier 0.x grammar-only extension (since 1.2) and keeps its Tylix Dark and Light color themes. Versions follow Tylix: 3.0 goes with Tylix 3.

Language support for Tylix `.tyx` pages, components and capabilities.

- **Syntax highlighting** for the script sections, the template (tags, `{{ }}`, `{{#if}}` / `{{#each}}`, components), `style`, and Tylix word operators (`is`, `has`, `exists`, `missing`, `and`, `or`, `not`).
- **Live errors** as you type, at the exact line and column, from the same compiler your app builds with.
- **Type checking** in TypeScript projects (a project with `tsconfig.json` or `tylix.config.ts`), the same check `tylix dev` and `tylix build` run.
- **Completion**
  - Members of any expression, with their types: `post.data.`, `this.posts[0].`, and `{{#each}}` loop variables.
  - State, computed values, actions, props, local variables, capabilities (`Auth.` → `user`, `logout`), and section keywords.
  - Components after `<`, and their props as attributes. A component from a package such as `tylix-icons` brings its import with it.
  - Your backend's API routes in `useApi("…")`, `GET "…"` and `form.submit("…")`, and page routes in `href("…")` and `navigateTo("…")`.
  - HTML in the template and CSS in `style`, from VS Code's own language features.
- **Hover and parameter hints** with types, for components (their props), API routes and Tylix keywords.
- **Go to definition** for members, components, imports, page routes, and from an API call to the route that answers it, in your Node, Rust or Go code.
- **Errors of a Rust or Go backend** in Problems when you open or save one of its files, from `cargo check` or `go vet`. With rust-analyzer or the Go extension installed, those show them instead. VS Code itself checks a Node backend's files.
- **Find references and rename** across files: a capability's member in every page that uses it, a component's prop in every tag that sets it. Loop variables of the same name are left alone, and a rename that would break a file is refused.
- **Warnings with quick fixes** for template names nothing declares and component tags no component has. Both compile, and show nothing when the page runs.
- **Formatting** with *Format Document* and *Format Selection*: indentation and blank lines in the script, the template and `style`. It never joins or splits a line, and it leaves `<pre>`, template literals and multi-line attribute values as they are. A file it cannot lay out safely, such as one with an unclosed `{{#if}}`, is left alone and you are told which line is the reason.
- **Outline** of each file, and pages, components, capabilities and API routes in *Go to Symbol in Workspace*.
- **Snippets**: `page`, `component`, `capability`, `act`, `aact`, `comp`, `onMount`, `useApi`, `#if`, `#ife`, `#each`, `#eachi`, `imp`.

## The Tylix view

With a Tylix app open, the activity bar has a Tylix view of its pages, components, capabilities, features and API routes. Each route lists the places that call it, and *Calls without a route* lists API calls that nothing in the app's source answers.

*Tylix: Go to Related Code* goes from a page to the routes it calls, and from a route in your backend to its callers.

## Commands

| Command | |
| --- | --- |
| `Tylix: Check Project` | Run `tylix check` on the whole app and list its findings in Problems. |
| `Tylix: New Page…`, `New Component…`, `New Feature…` | Run `tylix make:page`, `make:component` and `make:feature` in a terminal. |
| `Tylix: Run Migrations…` | Run `tylix migrate`, after asking. |
| `Tylix: Open Feature…` | Open a feature's `feature.json`. |
| `Tylix: Go to Related Code` | From a page to its API routes, and back. |
| `Tylix: Language Tools` | What gives completion and errors for each language, and which extension adds it. |
| `Tylix: Index Project` | Read the app again. |
| `Tylix: Restart Language Server`, `Show Language Server Output` | |

They use the `tylix` CLI your app has installed.

## Other languages

Tylix understands `.tyx`. For Go, Rust, Vue, Svelte, Java, PHP, Python and others it leaves completion and errors as you type to the extension made for that language, and never downloads or starts one itself. When you open a Go, Rust, Vue or Svelte file in a Tylix app without its extension, it suggests it once; turn that off with `tylix.languages.suggest`.

## Common Sense

`.cns` files, of the [Common Sense](https://github.com/Mbiyrukzz/common-sense) language, are highlighted, with comment toggling, bracket closing and indentation. They have the language's logo in any icon theme. Errors come from its own `cns check`.

## Look

- **Color themes**: Tylix Dark and Tylix Light (*Preferences: Color Theme*), in tylix.dev's colours: code reads exactly like the code blocks in the docs (same highlighting, same background), with the Tylix blue as the accent. Brackets keep the punctuation colour instead of VS Code's rainbow.
- **Code spacing**: `.tyx` files open with two-space indents and the docs' line spacing (`editor.lineHeight` 1.7). Change either under `[tyx]` in your settings.
- **Icons**: `.tyx` files get the blue Tylix mark in any icon theme. The optional **Tylix Icons** theme also gives folders their own colour and glyph: 108 kinds over 3,800 folder names, including `pages`, `components`, `controllers`, `models`, `migrations`, `tests`, `docs`, `hooks`, `types`, `i18n`, `.github`, `dist`, `docker` and `.dot` and `__name__` variants. Folders of other languages have theirs too: Go, Rust, Python, Java, Kotlin, PHP, Ruby, C#, Swift, Dart, Elixir, C, C++, Zig, Lua and more by name (`python`, `.venv`, `gradle`, `src-tauri`), and what their tools make (`__pycache__`, `obj`, `_build`, `META-INF`). Their files have the same marks (`.py`, `.java`, `.php`, `.rb`, `.cs`, `pyproject.toml`, `pom.xml`, `composer.json`). The `app` folder and `tylix.config.*` get the Tylix mark. It also shows the logos of the stacks Tylix runs on: React (`.jsx`, `.tsx`), Vue, Svelte, Angular (`.component.ts`, `angular.json`), Go (`.go`, `go.mod`), Rust (`.rs`, `Cargo.toml`), Node.js (`package.json`) and Docker (`Dockerfile`, `compose.yml`). Common Sense has its logo too (`.cns`, `common.toml`). Black logos and the Tylix blue are lightened on dark themes. Turn it on with *Preferences: File Icon Theme* → **Tylix Icons**.

Only files that start with `page`, `component` or `capability` get Tylix features. Other `.tyx` files (such as code-generator templates) are highlighted as JavaScript and never get errors.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `tylix.typecheck` | `auto` | `auto`: typecheck in TypeScript projects. `always` or `never` to override. |
| `tylix.diagnostics.unknownNames` | `true` | Warn about template names nothing declares and component tags no component has. |
| `tylix.format.markup` | `auto` | Where `{{#if}}` and `{{#each}}` tags go. `nested`: indented with the HTML around them. `flush`: at the left margin. `auto`: the way the file already does it. |
| `tylix.diagnostics.backend` | `auto` | Errors of a Rust or Go backend on save. `auto`: when that language's extension isn't installed. `always` or `never` to override. |
| `tylix.embeddedLanguages.enabled` | `true` | VS Code's HTML and CSS completion and hover in `template` and `style`. |
| `tylix.languages.suggest` | `true` | Suggest the extension for a Go, Rust, Vue or Svelte file in a Tylix app. |
| `tylix.trace.server` | `off` | Log language server traffic in the **Tylix** output channel. |

Formatting uses the editor's `editor.tabSize` and `editor.insertSpaces`. To format on save, turn it on for `.tyx` files:

```json
"[tyx]": { "editor.formatOnSave": true }
```

Compiler switches such as `compiler: { not: 'loose' }` are read from your `tylix.config` file. The file is read as text and never executed.

## Workspace trust

In a trusted workspace, the server uses your project's own `@tylix/compiler` (when it is new enough), so the editor parses exactly like your build. In an untrusted workspace it uses the compiler bundled with the extension and never loads code from the project, and what runs the `tylix` CLI (the commands and the backend's errors) is off.

## Other editors

The language server is published separately as `@tylix/language-server`. Run `tylix-language-server --stdio` and associate it with `*.tyx`.
