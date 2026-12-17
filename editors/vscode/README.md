# Tylix for VS Code

Marketplace ID: `tylix.tyx-language`. It replaces the earlier 0.x grammar-only extension (since 1.2) and keeps its Tylix Dark and Light color themes. Versions follow Tylix: 2.0 goes with Tylix 2.

Language support for Tylix `.tyx` pages, components and capabilities.

- **Syntax highlighting** for the script sections, the template (tags, `{{ }}`, `{{#if}}` / `{{#each}}`, components), `style`, and Tylix word operators (`is`, `has`, `exists`, `missing`, `and`, `or`, `not`).
- **Live errors** as you type, at the exact line and column, from the same compiler your app builds with.
- **Type checking** in TypeScript projects (a project with `tsconfig.json` or `tylix.config.ts`), the same check `tylix dev` and `tylix build` run.
- **Completion**: state, computed values, actions and props (in `{{ }}` and after `this.`), `{{#each}}` loop variables, capabilities and their members (`Auth.` → `user`, `logout`), imported components after `<`, and section keywords.
- **Hover** for members, capabilities and Tylix keywords.
- **Go to definition** for members, capability members, imports and component tags.
- **Outline** of each file's props, state, computed values and actions.
- **Snippets**: `page`, `component`, `capability`, `act`, `aact`, `comp`, `onMount`, `useApi`, `#if`, `#ife`, `#each`, `#eachi`, `imp`.

- **Color themes**: Tylix Dark and Tylix Light (*Preferences: Color Theme*), in tylix.dev's colours: code reads exactly like the code blocks in the docs (same highlighting, same background), with the Tylix blue as the accent. Brackets keep the punctuation colour instead of VS Code's rainbow.
- **Code spacing**: `.tyx` files open with two-space indents and the docs' line spacing (`editor.lineHeight` 1.7). Change either under `[tyx]` in your settings.
- **Icons**: `.tyx` files get the blue Tylix mark in any icon theme. The optional **Tylix Icons** theme also gives folders their own colour and glyph: 82 kinds over 2,800 folder names, including `pages`, `components`, `controllers`, `models`, `migrations`, `tests`, `docs`, `hooks`, `types`, `i18n`, `.github`, `dist`, `docker` and `.dot` and `__name__` variants. The `app` folder and `tylix.config.*` get the Tylix mark. It also shows the logos of the stacks Tylix runs on: React (`.jsx`, `.tsx`), Vue, Svelte, Angular (`.component.ts`, `angular.json`), Go (`.go`, `go.mod`), Rust (`.rs`, `Cargo.toml`), Node.js (`package.json`) and Docker (`Dockerfile`, `compose.yml`). Black logos and the Tylix blue are lightened on dark themes. Turn it on with *Preferences: File Icon Theme* → **Tylix Icons**.

Only files that start with `page`, `component` or `capability` get Tylix features. Other `.tyx` files (such as code-generator templates) are highlighted as JavaScript and never get errors.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `tylix.typecheck` | `auto` | `auto`: typecheck in TypeScript projects. `always` or `never` to override. |
| `tylix.trace.server` | `off` | Log language server traffic in the **Tylix** output channel. |

Compiler switches such as `compiler: { not: 'loose' }` are read from your `tylix.config` file. The file is read as text and never executed.

## Workspace trust

In a trusted workspace, the server uses your project's own `@tylix/compiler` (when it is new enough), so the editor parses exactly like your build. In an untrusted workspace it uses the compiler bundled with the extension and never loads code from the project.

## Other editors

The language server is published separately as `@tylix/language-server`. Run `tylix-language-server --stdio` and associate it with `*.tyx`.
