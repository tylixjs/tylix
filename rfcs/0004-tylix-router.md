# RFC 0004: The Tylix router

- Status: draft (proposed 2026-12-16). Steps RT0 and RT1 are done; see
  `docs/roadmap/ROUTER.md` for the status of each step.
- Plan and names: `docs/roadmap/ROUTER.md`, `docs/roadmap/ROUTER-API.md`.
- Contract: `contract/router/` (version 1).

## Summary

Tylix apps route with whatever their frontend brings: the `.tyx` runtime's own client navigation, `react-router`, `vue-router` or `@angular/router` in the starters, and a small router inside `@tylix/svelte`. The servers match page URLs with three separate pieces of code: core's `Router` on Node, and `match_page` in the Rust and Go page crates.

This RFC proposes one router, `@tylix/router`, with:

- one set of matching rules, written as a contract with shared vectors that every backend and frontend must pass;
- one pure JS matcher that the server and the browser both use;
- framework adapters that bind it to React, Vue, Svelte and Angular with no third-party dependency;
- route data, guards, typed routes and tooling built on what Tylix already has (`needs`, `prefetch`, `permissions`, `@tylix/shared/validation`, the page bundle, `TYLIX_DESCRIBE`).

It is additive in 2.x: the current navigation stays the default until 3.0, behind `navigation.engine`.

## What exists (audited in RT0)

| Piece | Where | Rules |
|---|---|---|
| API and page matching on Node | `packages/core/src/router/Router.js` | segment tree; the earliest registered route that fits wins; `:x` takes any non-empty segment; raw, case-sensitive segments; decoded after the match; a bad escape throws, which gives a 400 |
| Page matching on Rust and Go | `crates/tylix-pages/src/routes.rs`, `go/pages/routes.go` | the bundle's ordered list, first fit wins, same segment rules, a bad escape is a 400 |
| Page ranking | `discoverPages` in `packages/cli/src/server/pageSources.js` | fewer params first, then file names sorted by UTF-16 code units, folders walked depth first |
| Native client navigation | `packages/compiler/src/runtime/page.js` (T2) | history, scroll, prefetch, View Transitions, `tylix:beforenavigate` / `tylix:navigate`; 7.8 KB gzip of a 58.8 KB runtime |
| Svelte | `packages/svelte/src/router.js` | own `matchPath`; accepts a trailing slash and `*` splats, unlike the servers |
| React, Vue, Angular starters | `create-tylix` templates | `react-router` ^7.9, `vue-router` ^5, `@angular/router` ^22 |
| Path building | `buildPath` in `@tylix/client` | `encodeURIComponent` per param, `URLSearchParams` for the query |
| Page metadata | the `meta` page section | parsed (`key: value` literals), not used by codegen yet |

There are no catch-all page segments today. The three server matchers already agree on every rule, so version 1 of the contract pins that behavior and nothing changes for existing apps.

## Decisions taken in RT0 and RT1 (each still open to review at its gate)

1. **Ranking (RG2).** A route table is ordered and the earliest route that fits wins. Folder pages keep today's order. A static segment does not automatically beat a param: in an explicit table, order decides, and `validateRoutes` warns when a route can never be reached.
2. **No normalization (RG2).** Trailing slashes, doubled slashes and case are significant, as they are on every backend today. Redirecting `/posts/` to `/posts` would be a later opt-in, not a change of the rules.
3. **Bad escapes (RG2).** A bad escape in a param is a result (`error: "bad-escape"`), never an exception and never a fall-through to a later route.
4. **Names (RG1).** Names follow `ROUTER-API.md` as written. The engine flag is `navigation.engine` (`"classic"` or `"router"`).
5. **Route ID overrides.** A page overrides its derived ID with the existing `meta` section (`meta` / `id "posts.show"`). This needs no new syntax; it is wired in RT2.
6. **Nav payload.** `/_tylix/nav` (RT5) reuses the SSR payload's encodings (`states`, `loads`, the `{ $: tag, v }` values) and leaves out what only adoption needs (`order`, `islands`), so one decoder serves both.
7. **Angular (RG8).** The recommendation is to replace `@angular/router` rather than wrap it. Angular renders a component without its router (`NgComponentOutlet`, `ViewContainerRef.createComponent`), so a `<tylix-outlet>` with signals can work without it. Wrapping would keep Angular's matcher, which breaks goal 1 (the same rules everywhere). The spike that proves this in a real app is moved to the start of RT6.
8. **Dependencies (RG10).** `packages/router` has none, and `scripts/check-router-deps.mjs` (`npm run test:deps`, run in CI) enforces it. Seven known third-party packages in the editor and the language server (`vscode-languageclient`, `vscode-languageserver`, `vscode-textmate`, `vscode-oniguruma`, `esbuild`, `@vscode/vsce`, `vscode-languageserver-textdocument`) are listed and wait for RG10. DevTools has none.

## Decisions taken in RT8 (decided 2026-12-17)

9. **Nested layouts are opt-in per layout.** A layout nests inside the one above it only when it says so (`meta` / `nested true` in a `_layout.tyx`, `export const meta = { nested: true }` in a hosted `_layout`). Nesting by default would put every existing subfolder layout inside the root one (two navbars on every admin page). Opt-in needs no migration, and a table's `layout: [...]` list nests explicitly.
10. **Groups are `_name` folders.** An underscore already means "not part of the URL" for page files (`_layout`, `_not-found`, `_loading`); groups apply the same rule to folders. `(name)` folders (Next.js, SvelteKit) need quoting in shells (`(x)` is a glob qualifier in zsh and a subshell in bash). The cost is that a `_name` folder used to be served at `/_name/...`; no starter, fixture or docs page has one, and the CHANGELOG says so. Next.js readers expect `_folder` to be private: the Tylix equivalent is a `components` folder, which the "Coming from Next" guide says.
11. **The route table lives in `router.routes`.** It sits next to `router.redirects` and `router.strictNotFound`, as `ROUTER-API.md` 5.6 has it, and the tools that need it (the CLI, the bundle) already read `tylix.config`. A large table can live in its own file that `tylix.config` imports. A hosted table later reaches the browser as a module the CLI generates, not by importing the config.

## Decisions taken in RT10 (taken as recommended 2026-12-17, pending review)

12. **What stays out of 2.x (RG6).** In 2.x: offline routes, locale prefixes (native pages), route rules, sitemaps and `export.paths` per route, plugin-route protection, and DevTools route snapshots and replay. Deferred: host-aware (multi-tenant) routing, wizard routes and feature-flag routes. Host-aware routing changes the matching key in the contract and on every backend. The other two are page patterns or need a flag source on every backend. None of the three blocks anything shipped, so each can come in a later minor release.
13. **Rules are coverage patterns, not routes.** A rule covers paths the way `frontend.protected` does (`/x`, `/x/*`, `/x/**`, `:name`), on the raw path with trailing slashes removed. One rule can then cover pages, API routes and files, and a trailing slash can't step around a limit. The first rule that sets a setting wins, as the first route that fits wins.

## Decided by the user in RT11 (2026-12-17)

14. **The router engine becomes the default in 3.0 (RG7).** Classic stays available as `navigation.engine: "classic"` through 3.x and goes no earlier than 4.0. The flip waited on four checks: navigation speed, `routes:check --compare` on real apps, the e2e suite on every backend, and the upgrade guide (ROUTER.md, RT11 notes). It was made on 2026-12-17 for 3.0: the last three passed, and the user accepted the router engine's 2 ms navigation gap.

## RT1 result

- **`@tylix/router/match`**: `createMatcher`, `RouteTree`, `buildPath`, `parseLocation`, `parseQuery`, `stringifyQuery`, `pageRoute`, `pageRouteId`, `rankPages` and `validateRoutes`. It is 13 KB of source and has no dependencies.
- **`contract/router/vectors.json`**: 86 cases across matching, building, locations, page files, ranking and validation. The answers are written by hand in `scripts/router-vectors.mjs`, which fails if the matcher disagrees.
- **`@tylix/core`'s `Router` matches through `RouteTree`**, and passes the vectors (`Router.contract.test.js`).
- **Differential fuzzing** compares the matcher with a naive in-order matcher (24,000 paths) and its unreachable-route check with a pairwise one (2,000 tables).
- **Speed**:
  - Core's `Router` is unchanged within noise.
  - On a real app's 124 page routes (the deployer), `createMatcher` does about 27M lookups/s, `Router` about 3.2M, and the Rust/Go-style in-order scan about 0.8M.
  - Building 10,000 routes takes 75 ms.

## Not in scope

The API router's controllers and middleware, route model binding, mobile deep links, GraphQL, plugin routes before the Plugin SDK, and a Java router before Java's own router step. See `ROUTER.md` section 1.
