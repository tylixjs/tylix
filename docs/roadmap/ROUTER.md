# Tylix Router: end-to-end plan

Status: RT0 to RT10 done, shipping in 3.0 (2026-12-17; RT8 without a hosted route table or per-folder error pages; RT10 without the items RG6 deferred; RT11 mostly done). The router engine is the default from 3.0 (RG7); its 2 ms navigation gap stays open. Effort scale: S (days), M (1-2 weeks), L (3-6 weeks), XL (6+ weeks).
Step IDs use the prefix RT so they do not collide with R0-R6 (Rust), G0-G6 (Go), F0-F5 (hosted frontends) or T1-T4 (native pages).
Names and API examples: `docs/roadmap/ROUTER-API.md`.

## 0. Status

| Step | Status |
|---|---|
| RT0 | **Done 2026-12-16.** RFC 0004 written. Audit, dependency inventory and baselines below. `packages/router` is in the workspaces and the release (22 packages). Repo scripts: `test:contract` (now including the router vectors), `test:contract:router`, `test:deps`, `bench:router`; CI runs the vectors and the dependency check. Not done: the Angular spike, moved to the start of RT6 (the recommendation is in RFC 0004). |
| RT1 | **Done 2026-12-16.** Contract version 1 (`contract/router/README.md` plus 86 vectors); `@tylix/router/match`; core's `Router` matches through `RouteTree` and passes the vectors; seeded differential fuzzers. The rules pin what Node, Rust and Go already did, so nothing changes for apps. |
| RT2 | **Done 2026-12-16.** The route manifest (`contract/router/manifest.md`): page route IDs (from the file, or `meta` / `id "..."`), path, params, layout chain, title, meta, permissions, needs, prefetch and source, plus the API routes. The page bundle's `pages` entries carry the page fields and the manifest a `buildId`, added to format 2 (RG3, below). Commands: `tylix routes` (`--pages`, `--api`, `--json`), `routes:check` (file, line and column; `--format=github`; `--compare`), `routes:explain`, `routes:graph` (text, mermaid, dot), `routes:export`. `tylix check` reports route ID errors in the page and unreachable pages as warnings; `tylix doctor` has a "page routes" line. Goldens: `contract/router/golden/` for Node (the HTTP fixture) and the Rust and Go starters (`e2e/backend.mjs`). |
| RT3 | **Done 2026-12-16.** The Rust crate `tylix-router` and the Go package `go.tylix.dev/router`, standard library only, pass every vector. Rust and Go page matching goes through them (a route tree instead of a scan in order). Redirects: `router.redirects` in tylix.config, answered before any page on Node, Rust and Go (9 new HTTP contract cases, all five targets), `tylix make:redirect`, and redirects in `tylix routes`, `routes:check`, `routes:explain` and the manifest. `contract/router/run.mjs` runs the vectors on Node, Rust and Go (136 each); CI runs it in the Rust and Go jobs. |
| RT4 | **Done 2026-12-16.** `@tylix/router/native` (`createNavigator`) runs client navigation; `navigation: { mode: 'client', engine: 'router' }` turns it on for `.tyx` pages, `"classic"` stays the default. The classic engine moved unchanged to `runtime/navigationClassic.js`; the two share page.js's fetch, read and swap helpers. All 14 navigation tests run on both engines, plus 5 for the router engine. Size: the router runtime is 62.3 KB gzip (+5.9% on the RT0 baseline; the classic one is 59.3 KB, +0.9%, from comments). |
| RT5 | **Done 2026-12-16.** RG4 decided by the user: guarded pages navigate without a reload, checked by the server. Guards (`contract/pages/guards.md`): a navigation fetch for a page with `permissions` is checked against the visitor's `/api/me` `access` on Node, Rust and Go. A 401 `guard: login` with `redirect` sends the visitor to the login page in place (after one `/api/auth/refresh`); a 403 `guard: forbidden` shows the forbidden screen at the page's address. Both happen without a reload. Proven by `auth.pages` in the auth contract (signed out, bad token, allowed, forbidden, wildcard, document load unchanged) on all three backends. Route data (`contract/pages/navigation-data.md`): with `ssr`, `GET /_tylix/nav?url=` answers `{ page, loads }` from a server render on all five HTTP targets; the engine fetches it next to the page and serves the page's GETs from it. Resilience: deploy skew (`tylix:updateavailable`), 503 and offline (cancelable `tylix:navigateerror`), a bounded prefetch cache, Save-Data and 2G backoff. Size: the router runtime is 62.8 KB gzip (+6.8% on the RT0 baseline, inside the 10% budget; classic 58.3 KB). |
| RT6 | **Done 2026-12-17.** RG8 decided: the Angular adapter replaces `@angular/router`. Four adapters over one core (`@tylix/router/client`): `/react`, `/vue`, `/svelte`, `/angular`, plain JavaScript with the frameworks as optional peers. Hosted apps opt in with `frontend.router: "tylix"`: `app/views/pages` by the native folder rules (`pageTable()` in match.js), page `meta` read statically by the CLI, `needs` loaded before a page shows. The frontend manifest gains `pages`, `strictNotFound` and `redirects` (still format 1); `protected` adds the paths of `meta.auth` pages and accepts `:name` segments. Node, Rust and Go answer hosted redirects, then the protected check, then the document at 404 with `router.strictNotFound` (with or without SSR). All four starters use the adapters; existing apps are untouched. `make:page` / `make:channel` write folder pages, `tylix routes` lists them. `@tylix/angular/core` is `@tylix/angular` without `@angular/router`. Tests: router 29 (jsdom; SSR and hydration per framework), compat-matrix router rows (React 18/19, Vue 3.4/3, Svelte 5, Angular 20/22), frontend contract `frontend.router.*` cases, e2e parity router steps (404 status, in-place navigation and Back). |
| RT7 | **Done 2026-12-17.** Hosted frontends: a page's `export const search` rules (`search.js`, exported by `@tylix/router` and `/client`: `normalizeSearchRules`, `parseSearch`, `serializeSearch`) give typed values with defaults and `searchErrors`, with `@tylix/shared/validation`'s messages; `setSearch()` leaves defaults out. `app/views/router.generated.ts` (or `.d.ts`) registers the pages with `@tylix/router/client` (`interface Register`), narrowing route IDs, params and search in `href`, `navigate`, `replace`, `prefetch`, `Link`/`NavLink`/`Navigate` (React), `useParams<Id>` and `useSearch<Id>`; literal strings are checked, strings only known at run time pass (`StringTarget`). Written by `tylix dev` (start and page changes), `tylix build`, `routes:types` (`--check`). `tylix check` scans `app/views` for literal route IDs (`routes/routeRefs.js`): unknown IDs (with a suggestion), missing params, bad literal search values. `searchSchema(spec)` in `@tylix/shared/validation`, with a parity test against the router's messages. Native `.tyx` apps: a page's `search` section (plain data, checked at compile time with the file's line) gives `search`, `searchErrors` and `setSearch()`, on the server render too; `href(id, params, search)` and route IDs or `{ to, params, search, hash }` in `navigateTo()` and `router.navigate()` on both engines, from a page table in the app file (`runtime/routes.js`); `app/types/router.d.ts` (global `TylixPages`) types them in the type check, the language server and `render()` tests; `tylix check` scans `.tyx` files. Runtime +1.1 KB gzip (router engine 63.9 KB, +8.7% on RT0, inside the 10% budget). |
| RT8 | **Done 2026-12-17, except a route table for hosted frontends and per-folder error pages (RT8 notes).** Nested layouts, opt-in per layout (`meta` / `nested true` in a `_layout.tyx`; `export const meta = { nested: true }` in a hosted `_layout`): the chain goes up while each layout says nested; client navigation keeps the shared prefix mounted (both engines; `layout.N` dev source units). Route groups: a `_name` folder adds no path or ID segment (router `pageSegments`, CLI, Rust and Go; 6 new page vectors); a `_not-found` in a group stands for the folder above, the folder's own file winning a tie on every backend. The route table: `router.routes` in tylix.config (`@tylix/router/table`, `normalizeRouteTable`): `page`, `path`, `id`, `layout` (file, list or null), `meta`, `permissions`, `group` + `children`, `path` + `children` with relative paths; its order is the match order and unlisted pages are no routes. Dev, the bundle (stale when the table changes), `tylix routes` / `routes:check` / `check` / `build`, `--compare` and `render()` all read it; `routes:export --table` prints a folder app's table. Per-folder loading: the nearest `_loading.tyx` replaces `app/loading.tyx`, kept between pages that share it and swapped otherwise. Hosted adapters: `layouts` in the state, React `<Outlet />` and Vue `<RouterView />` by depth, Svelte `useView().layouts` (a recursive snippet), Angular `injectOutlet()`. Size: page.js ships without its comment lines now, so the router runtime is 62.6 KB gzip (+6.5% on RT0) and the classic one 57.9 KB, with nesting and loading swaps in. |
| RT9 | **Done 2026-12-17.** Language server: route-ID completion (paths after `/`), hover (path and file, or "no page has the route ID") and go to definition in `href()`, `navigateTo()`, `router.navigate()` and `{ to }`, from `router.d.ts` (each entry now carries `/** file */`) or the pages folder. `tylix router:compat` (`--json`): native pages the router engine treats differently and pages moved by groups; hosted apps get the upgrade plan. `tylix upgrade` (`--write`): reads React Router JSX, vue-router, `@angular/router` and the old Svelte starter's route list with the TypeScript parser, moves routed components to folder pages, writes `meta` from wrappers and guards, rewrites relative imports everywhere, and lists the manual steps and framework router imports; checked on every 2.6.0 starter. DevTools: the hook's `snapshot().router` (route table, current route with layouts, prefetch hit rate), navigation entries with route, guard and fetch/prepare/show timings, redirects; a Routes section in the panel; the hook in hosted dev pages. `Server-Timing: page, render` on `/_tylix/nav` on Node, Rust and Go (HTTP contract). Guides: Coming from React Router, Next.js, Laravel. Size: router engine 63.0 KB gzip (+7.2% on RT0), classic 58.1 KB. |
| RT10 | **Done 2026-12-17, the six items RG6 kept (RT10 notes).** RG6 taken as recommended, pending review: offline routes, locale prefixes, route rules, sitemap and `export.paths`, plugin-route protection, and DevTools snapshots and replay ship in 2.x; host-aware routing, wizard routes and feature-flag routes are deferred. **Route rules:** `router.rules` (`@tylix/router/rules`: `cache`, `rateLimit`, `bodyLimit` per coverage pattern and method; the first rule per setting wins), applied by Node, Rust and Go to every request (429 with `Retry-After`, 413, `Cache-Control` on 2xx/304 `GET`/`HEAD`); Rust and Go read them from `.tylix/config.json`; `routes:check`, `build` and `routes:explain` know them; 39 vectors, 10 HTTP cases. **Sitemap:** `sitemap` gives `sitemap.xml` (an index past 50,000) and `robots.txt` from public pages, params from `export.paths` by route ID; written to `.tylix/public`, which every backend serves after `public/` (packs embed it); `tylix export` uses the same paths. **Offline pages:** `meta offline true` plus `pwa`: the worker keeps a cookie-less copy (`offlinePages`), `offline-guarded` for guarded pages. **Plugin routes:** a plugin route that overlaps a guarded app route (same method), a guarded page (`GET`) or Tylix's own paths is refused with a warning and `plugin-protected`. **Locale prefixes:** `i18n.prefix` (`true` or `'all'`): `matchLocalized` on Node, Rust and Go (30 vectors, 9 HTTP cases), the bundle's `localePrefix`, URL-first locale in the runtime, `href()` and `setLocale()` keep or change the prefix, sitemap per locale; native pages only. **DevTools:** `hook.routeSnapshot()` / `restore()` / `replay()` and Snapshot / Replay in the Routes section. Size: router engine 63.7 KB gzip (+8.3% on RT0), classic 58.7 KB. |
| RT11 | **Mostly done 2026-12-17 (RT11 notes).** Benchmarks with their method in `bench/router/README.md`: JS matcher against find-my-way and path-to-regexp (heap too), Go against `net/http` ServeMux (`go/router/bench_test.go`), Rust against the old scan (`examples/bench.rs`), and client navigation in Chromium (`bench/router/navigation.mjs`: classic, router, document loads). Matcher work: a checked static-path map in JS, Go and Rust (static lookups 4.6 to 8.6 times find-my-way, 2.4 to 3 times ServeMux) and a fixed hash in Rust's tree. Security review: four fixes (locale redirect `Location`, Rust/Go rate-limit counts, the localized `cache-public-guarded` check, DevTools restore); 5 new vectors (216 per backend). Accessibility audit: same-title pages announced again and a heading fallback (router engine); classic's missing focus handling recorded. RG7 decided by the user: the router engine is the default in 3.0, switched on 2026-12-17 (conditions 2 to 4 met; condition 1 accepted by the user with the gap open). **Open:** the router engine navigates about 2 ms (8%) slower than classic; competitor client routers and `matchit` aren't measured. Size: router engine 63.9 KB gzip (+8.7% on RT0), classic 58.7 KB. |

**Gates.** RG1 and RG2 were taken as recommended, pending review (RFC 0004, "Decisions"):
- Names as in ROUTER-API.md.
- An ordered table where the earliest route that fits wins.
- No trailing-slash or case normalization.
- A bad escape is a result, never an exception.

RG8 (Angular) was taken as recommended in RT6: replace `@angular/router`. RG6 (advanced features) was taken as recommended in RT10, pending review: host-aware, wizard and feature-flag routes stay out of 2.x. RG7 was decided by the user on 2026-12-17: the router engine becomes the default in 3.0, with classic kept as `navigation.engine: "classic"` through 3.x and removed no earlier than 4.0. Switched on 2026-12-17 for 3.0: conditions 2 to 4 hold, and the user accepted condition 1 (navigation speed) with the 2 ms gap still open (RT11 notes). RG10 (tool dependencies) has a recommendation and is not closed.

RG3 was taken as recommended, pending review: the new fields were added to bundle format 2, with no format 3. The Rust and Go readers ignore fields they don't know (serde's default; `encoding/json`), and the HTTP contract passes unchanged on all five targets.

**RT2 notes**
- **`TYLIX_DESCRIBE` was not extended.** Pages come from `app/pages` whatever the backend, so the CLI reads them itself; a Rust or Go backend's API routes already come from its description. A running server reads the page fields from the bundle. `tylix routes` therefore works the same on Node, Rust and Go.
- **The frontend manifest (`.tylix/frontend/manifest.json`) is unchanged.** Hosted frontends route in their own code until RT6, so Tylix has no page table for them yet. It gets one in RT6.
- **Layouts didn't nest yet**, so `layouts` held the nearest `_layout.tyx` only (RT8 nests them).
- **API routes have no IDs yet**: `tylix routes` shows `-`. API route IDs come with the typed routes (RT7).
- `validateRoutes` problems now carry `other`, the earlier route's index, so a message can name both files.

**RT3 notes**
- **Redirect semantics.** `to` is a same-origin path pattern or a page route ID, which the CLI resolves to a path. The default status is 302; 301, 302, 303, 307 and 308 are allowed. Redirects answer `GET` and `HEAD`, after the API routes and before the pages. The `Location` is `to` with the params substituted raw (still percent-encoded, so a bad escape is no error) plus the request's query string. Bytes outside `A-Z a-z 0-9 - . _ ~ ! $ & ' ( ) * + , ; = : @ %` (and `/`, plus `?` in the query) are percent-encoded, so `\` can't make `//host`.
- **Validation codes.** Errors: `to-path`, `to-param`, `status`, `loop`, `unknown-id`, plus the `from` path errors. Warnings: `unreachable`, `chain`, `shadowed-by-redirect`, `redirect-shadowed-by-api`. The vectors gained a `redirects` module (18 cases).
- **Hosted frontends get redirects in RT6.** They have no page bundle, so there is nothing for the server to read them from yet.
- On Node, core's `Router` gained a `RAW_PARAMS` marker, so a redirect's params stay raw there too. Without it, a bad escape gave Node a 400 where Rust and Go redirected.

**RT4 notes**
- **Engine and host.** `createNavigator(host)` owns everything around the swap: which clicks it takes, history entries (scroll position and their place in history), prefetch, superseding with `AbortController`, guards, events, the View Transition, scroll, focus and the announcement. The host fetches, prepares (or gives a reason to load normally) and shows. RT6's adapters are other hosts.
- **The file is inlined.** `native.js` imports nothing, so the compiler puts it in the runtime file in a scope of its own (a test in `packages/router` keeps it that way). The runtime file carries one engine, so `navigation.engine` changes its hash, and a bundle built for the other engine is stale.
- **Statuses.** `completed`, `redirected`, `cancelled`, `blocked`, `superseded`, `failed`, plus `reloaded`, which the API list didn't have: the engine handed the URL to a normal load (another build, not a Tylix page, a failed request). RT5 replaces most of those reloads.
- **Guards.** `router.block(when)`. Back and forward can't be cancelled by `tylix:beforenavigate` (kept byte-compatible: `cancelable` is false), but a guard moves the address back with `history.go()`, using the entry's place in history. An entry Tylix didn't create (`tylixIndex` missing) isn't guarded.
- **Focus.** After the swap and before `onMount`: the hash target, else the page's `[autofocus]` element or first `h1`, else its container (the layout's slot), with `tabindex="-1"` where needed.
- **Not yet.** Route IDs in `router.navigate({ to: 'posts.$id', params })` (RT7: the browser has no page table yet), `router.params` and `router.data` (RT5). RT9 added route-ID completion, hover and go to definition in the language server.
- **Batching.** `router.state` changes in one `batch()`, so a template reading it updates once per change.

**RT5 notes**
- **RG4: yes, with the server check.** The server checks only navigation fetches, so document loads behave as before (the page checks in the browser). The check runs before the page is sent. It fails closed: when `/api/me` can't answer, the result is a 500 and no page. The classic engine reads the guard answers as "not a page" and loads the URL, as it always did for guarded pages.
- **The guard asks `/api/me` in-process** instead of verifying tokens itself, so it uses the same session rules (cookies, revoked sessions, refresh) and the same `access` snapshot the browser's `can()` reads, on every backend. The manifest gained `permissionsEnforced` and page entries already carry `permissions` (RT2), still format 2.
- **`/_tylix/nav` needs `ssr`.** It is a server render that keeps only the payload's `loads`, so it runs where render workers run. Capability states are left out, since capabilities keep their state across navigation. It is `private, no-cache` (the visitor's own data) and not shared-cacheable; the page guard doesn't apply, because the API routes protect the data.
- **The build ID is the asset hashes.** A page document already names its runtime and app files, whose names change only with their contents, so a mismatch is a deploy since the page loaded. That works in dev and on every backend with no server change. The bundle's `buildId` stays for tooling.
- **`tylix:navigateerror` became cancelable for request failures** (not for a page that failed to mount: the address already changed). Unreleased, so nothing breaks.
- **Not changed:** `{{#await}}` already streams in a client-rendered page, and cancellation and superseding came with RT4.

**Baselines (RT0, Node 22, one laptop, median of 5 to 7 runs, about 10% noise)**
- **Runtime size.** The shared runtime file is 202.8 KB raw, 58.8 KB gzip and 50.0 KB brotli. `runtime/page.js` (client navigation) is 26.0 KB raw and 7.8 KB gzip. Budget for RT4: the router engine may not grow the runtime's gzip size by more than 10%.
- **Matching, lookups per second.** Run with `node bench/router/run.mjs`, plus `--app <dir>` for a real app's pages:

  | Routes | `createMatcher` | core `Router` | in-order scan (Rust/Go today) |
  |---|---|---|---|
  | 100 | 2.9M static, 1.6M param, 1.0M deep | 1.6M, 1.2M, 0.8M | 1.5M, 1.4M, 0.8M |
  | 1,000 | 2.5M, 1.3M, 0.9M | 1.5M, 1.2M, 0.8M | 0.19M, 0.20M, 0.11M |
  | 10,000 | 2.7M, 1.5M, 1.0M (75 ms to build) | 1.4M, 1.1M, 0.8M | 19k, 19k, 11k |
  | the deployer's 124 pages | 27M | 3.2M | 0.8M |

  Core's `Router` before RT1 measured the same within noise. Note for RT3: the Rust and Go page matchers scan the list in order, so they slow down linearly with the number of pages.
- **Competitors.** `find-my-way` and `path-to-regexp` are optional dependencies of `bench/router` and need a manual `npm install` there. Measured in RT11: see section 10 and `bench/router/README.md`.

## 1. Vision, goals, non-goals

**Vision.** One routing model for every Tylix surface: native `.tyx` pages, React, Vue, Svelte and Angular, and the Node, Rust, Go and later Java backends. A route is defined once, matched identically everywhere, and described by one manifest that the CLI, compiler, type generator, DevTools, servers and editors all read.

**Goals**
1. The same URL resolves to the same route on every backend and every frontend, proven by shared vectors.
2. Client navigation for native pages and hosted frontends from one engine, with no full reload for pages that can be swapped safely.
3. Route data, guards, typed routes and typed search params that reuse existing Tylix systems.
4. Zero third-party dependencies in everything the router ships.
5. Fully additive in 2.x. The new engine is opt-in until 3.0, and earlier projects keep working and are easy to update.
6. Benchmarks against the alternatives, published with their methodology.

**Non-goals**
- Replacing the API router's controllers, middleware or route registration. Only path matching is shared.
- Route model binding (API side, tracked in PLATFORM.md).
- Mobile and desktop deep links, a GraphQL layer, third-party route plugins before the Plugin SDK exists, and a Java router before Java reaches its G3-equivalent step.

## 2. Principles

1. Contract first. Matching rules live in `contract/router/` as vectors, and every backend must pass them.
2. One matcher. The pure module in `@tylix/router` is the only JS implementation. The core server router and the browser both use it.
3. Additive in 2.x. Nothing breaks until 3.0. The new engine sits behind a flag.
4. The server is the authority. Client guards are UX only, and every backend enforces access.
5. Reuse before inventing: `needs`, `prefetch`, `permissions`, capabilities, `@tylix/permissions`, `@tylix/shared/validation`, `@tylix/pwa`, `@tylix/client`, the page bundle, `TYLIX_DESCRIBE`, the SSR payload format.
6. Keep existing conventions: `Index`, `[param]`, `_layout`, `_not-found`, `errors/<status>`, `4xx`/`5xx`, `app/views`, `use*` hooks (`inject*` in Angular), the events `tylix:beforenavigate` and `tylix:navigate`, the global `navigateTo`.
7. Done means tested, documented, scaffold-tested, benchmarked and passing the frontend e2e matrix.
8. Zero third-party dependencies (section 3).
9. Measure before claiming. No blanket performance claims; numbers per runtime, with methodology.

## 3. Dependency policy

**Scope.** `@tylix/router`, the `tylix-router` crate, the Go package, and all router work in DevTools (`devtools/extension`), the VS Code extension (`editors/vscode`) and the language server (`packages/language-server`).

**Rules**
- `dependencies` of every router package is empty. CI fails if one is added.
- Nothing third-party may end up inside a shipped artifact (an npm tarball, the `.vsix`, DevTools `dist/`, a Rust crate, a Go module), except what the host provides: the `vscode` API and browser extension APIs.
- Build-only tools (bundler, packager) must be listed and pinned in the audit, and each needs an approved exception at gate RG10.
- Allowed foundations: platform APIs (History, URL, `decodeURIComponent`, AbortController, View Transitions, IntersectionObserver, `navigator.connection`), Node built-ins (`node:test`, `node:assert`, `node:perf_hooks`), Rust `std`, the Go standard library, later the JDK, and first-party Tylix packages.
- React, Vue, Svelte and Angular are `peerDependencies` only, as in the existing frontend packages. Adapters are thin bindings and never bundle the framework.
- Exceptions need an RFC addendum covering reason, license, size, maintenance, security record and the cost of hand-rolling. Routing has no crypto-style risk, so the default answer is no.

**Inventory (done in RT0).** Known so far: root devDependencies are `playwright-core` and `redis` (test-only, grandfathered). `bench/` and `editors/vscode` run their own `npm install`, so they have dependencies I have not seen. RT0 lists every dependency of `devtools/extension`, `editors/vscode`, `packages/language-server` and `bench/`, and marks each as removable, replaceable by hand-rolled code, or an exception candidate. The language-protocol client for the editor is the likely hard case; framing JSON-RPC over stdio by hand is feasible.

| Need | Common choice | Tylix answer |
|---|---|---|
| Pattern matching | path-to-regexp, URLPattern polyfills | Pure matcher in `@tylix/router`, pinned by vectors |
| History | the `history` package | `@tylix/router/history` over the platform History API, plus a memory history |
| Search validation | zod, valibot | `@tylix/shared/validation` |
| Property testing | fast-check | Hand-rolled seeded fuzzer against a naive reference matcher |
| Benchmarks | benchmark.js | `node:perf_hooks` in `bench/router/` |
| Query strings | qs | Own serializer, covered by vectors |
| Route data cache | lru-cache | Small first-party bounded TTL cache |
| Rust and Go matching | matchit, httprouter | In-house, mirroring the vectors |
| Codemods | jscodeshift, ts-morph | Parsing already in the compiler and language server |

## 4. Folder routing and compatibility

**Decision (recommended): keep folders as the default way to declare page routes.** The page bundle maps routes to files (`/posts/:id` to `posts/[id].html`) under the `Index`, `[param]` and fewest-params-first rules, and Node, Rust and Go all serve it. File-based routing is also an item on the platform roadmap. The router changes how routes are matched and navigated, not how they are declared.

**Two route sources, one route table**
- **Folders (default, unchanged):** `Index`, `[param]`, `_layout`, `_not-found`, `errors/`.
- **Explicit route table (optional):** declared under the `router` key in `tylix.config`, for apps that want route IDs, groups, redirects or no coupling to folders. It does not live in `app/routes/`, which is the API route folder.
- If both define a URL, the explicit table wins and `routes:check` reports it.
- `tylix routes:export` turns a folder app into an explicit table, so leaving folders is a one-time per-app choice, never forced.

**Route IDs.** Derived from the file path by default (`users/Index` gives `users.index`, `users/[id]` gives `users.$id`), overridable per page. The override mechanism depends on whether the `meta` page section exists today (checked in RT0).

**Hosted frontends** (React, Vue, Svelte, Angular) are where routing really changes. Today the backend serves `index.html` for any browser navigation nothing else answered and only knows the `frontend.protected` patterns. The route manifest extends `.tylix/frontend/manifest.json` additively, so a server can answer unknown URLs with a real 404 status and derive protected paths from route metadata. Both are opt-in because they change behavior.

**Update ladder (each step reversible with one flag)**
1. Upgrade the packages. In 2.x nothing changed: the classic engine was the default. From 3.0 the router engine is, and `navigation.engine: "classic"` keeps the 2.x engine through 3.x.
2. Run `tylix routes:check --compare`. It runs the old matcher and the new one over every route in the manifest plus a sample of URLs and must report no difference.
3. Flip `navigation.engine`. Flipping back is the rollback.
4. Hosted frontends: `tylix upgrade` rewrites the hand-written route file to the adapter. The framework's own router keeps working until you choose to switch.

Also: `tylix router:compat` lists per-page behavior changes (for example a page with a `permissions` block now navigating without a reload). Old page bundles (format 1 and 2) stay readable, so a mixed Node, Rust and Go fleet can upgrade one server at a time.

## 5. Current state

**Verified**
- `packages/router` exists since RT0. The root `package.json` has `workspaces: ["packages/*"]`, and `scripts/release.mjs` releases every package in `packages/` that isn't private, so it ships with the next release (22 packages).
- `contract/`, `bench/`, `devtools/extension` and `editors/vscode` are outside the workspaces. `test:contract` chains the `scripts/*-vectors.mjs --check` scripts.
- Core has a segment-tree router (`packages/core/src/router/Router.js`): static segment first, a param matches any non-empty segment, lookup backtracks.
- Client navigation already shipped in T2 (unreleased): `runtime/page.js` has history, popstate, scroll, hover prefetch, `navigateTo`, View Transitions, `tylix:beforenavigate` and `tylix:navigate`, the DevTools navigation log, and the fallbacks (another deploy, other stylesheets, non-HTML answer, pages with a `permissions` block, files, `/api/`). Tests: `renderPageDocument.navigation.test.js`.
- SSR, hydration, streaming `{{#await}}` and lazy islands shipped in T3. Client navigation does not server-render: page changes get the plain page.
- Page bundle format 2 is current; Rust and Go still read format 1. Pages are discovered in name order; routes with the same number of params used to depend on filesystem order (fixed in 2.2.0).
- Backends: Node, Rust, Go. Hosted frontends run on Rust and Go (F0-F5). Java is planned.
- Hosted frontends: the backend falls back to `dist/client/index.html`, guards `frontend.protected` paths, and renders `app/views/pages/errors/<status>`. `.tylix/frontend/manifest.json` exists (F1).
- Tinker's `routes()` lists API routes and `pages()` lists page routes. The typed API client is exported as `routes` from `api.generated`, and `@tylix/client` already has `createRouteClient` and `buildPath`.
- Per-route-group splitting of the app file was measured in T2 and not done: on a 46-page app it would save about a third of a file fetched once.
- Existing benchmark precedent: `bench/` compares the server against Node, Fastify, Hono and Express; `bench/client` measures `.tyx` runtime operations in headless Chromium with about 10% run-to-run noise.

**Unverified (checked in RT0)**
- Which routing libraries the starters, `tylix-docs` and the deployer use today, and how hosted frontends declare routes (`AppRoutes`).
- Whether native pages support catch-all segments.
- Whether the `meta` page section exists.
- Dependencies of DevTools, the VS Code extension, the language server and `bench/`.

## 6. Architecture

Layers, bottom to top:
1. **Contract.** `contract/router/` rules and vectors.
2. **Matcher.** Pure, no DOM or Node APIs: route table validation, normalization, matching, ranking, path building, location parsing.
3. **Route manifest.** One description of every page, API and redirect route, written by `tylix build`, served by every backend, read by the client. For hosted frontends it extends the frontend manifest.
4. **History and navigation engine.** Browser and memory history, navigation transactions, scroll, title, transitions, focus, cancellation and superseding.
5. **Data and guards.** Route data, caching, dedupe, prefetch, UX guards, resilience (maintenance, deploy skew, offline).
6. **Adapters.** Native `.tyx`, React, Vue, Svelte, Angular.
7. **Server integration.** Node core, Rust and Go consume the same contract. Redirects are applied natively before render.
8. **Tooling.** CLI, `tylix check`, type generation, DevTools, language server, docs, codemod.

Navigation lifecycle: created, matching, checking, loading, committing, completed. Other outcomes: cancelled, blocked, redirected, failed, superseded.

## 7. Names (summary)

Full tables and examples are in `ROUTER-API.md`.

| Thing | Name |
|---|---|
| Package | `@tylix/router`; subpaths `/match`, `/history`, `/native`, `/react`, `/vue`, `/svelte`, `/angular`, `/node`, `/testing` |
| Rust crate, Go package | `tylix-router`, `go.tylix.dev/router` |
| Contract | `contract/router/` (`matching`, `normalization`, `ranking`, `redirects`, `manifest`, `guards`, `navigation-data`, `errors`) |
| RFC, roadmap | `rfcs/0004-tylix-router.md`, `docs/roadmap/ROUTER.md` |
| Config | `router` key in `tylix.config`; `navigation: { engine: "classic" or "router" }`; classic was the 2.x default, router is the default from 3.0 |
| Data endpoint | `/_tylix/nav` |
| Events | existing `tylix:beforenavigate`, `tylix:navigate`; new `tylix:navigateerror`, `tylix:updateavailable` |
| CLI | `routes` (pages and API, with a TYPE column), `routes:check` (`--compare`), `routes:explain`, `routes:graph`, `routes:export`, `routes:sitemap`, `routes:types` (existing, extended), `router:compat`, `make:redirect`, `make:layout` |
| Metrics | `tylix_route_requests_total`, `tylix_route_duration_seconds`, `tylix_nav_data_requests_total`, labelled by route pattern |

## 8. Phase overview

| Step | Name | Effort | Depends on | Exit gate |
|---|---|---|---|---|
| RT0 | Foundations, audit, benchmark skeleton | M | none | RFC accepted, names frozen, dependency inventory done, baselines measured |
| RT1 | Contract and pure matcher | L | RT0 | Same vectors pass in the new matcher and in core `Router.js` |
| RT2 | Route manifest and CLI | M | RT1 | `tylix routes` works on Node, Rust and Go apps |
| RT3 | Backend parity | L | RT1, RT2 | Rust and Go pass every `contract/router` module |
| RT4 | Native navigation engine (extraction) | L | RT1, RT2 | All existing navigation tests pass on the new engine |
| RT5 | Route data, guards, resilience | XL | RT3, RT4 | Guarded pages navigate without a reload, server still enforces |
| RT6 | Hosted frontends | XL | RT4, RT5 | All four frameworks pass the e2e matrix on all backends |
| RT7 | Typed routes and search params | L | RT2, RT6 | Bad route names and params fail `tylix check` |
| RT8 | Nesting, groups, explicit route table | L | RT4, RT6 | Nested layouts, groups and the route table work on every frontend |
| RT9 | Tooling, docs, codemod | L | RT6, RT7 | DevTools, language server, docs, codemod and upgrade ladder ship |
| RT10 | Advanced routing | XL | RT5 to RT8 | Each feature ships with docs and tests, or is deferred |
| RT11 | Benchmarks published, stabilize | L | all | 3.0-default criteria met |

RT3 and RT4 can run in parallel after RT2. RT7 and RT8 can run in parallel after RT6. Benchmarks run as a track from RT0 (section 10).

## 9. Phase detail

### RT0: Foundations, audit, benchmark skeleton (M)
- Write RFC 0004 and keep this file as the status source of truth.
- Audit core `Router.js`, page discovery and ranking, `runtime/page.js` and its tests, the page bundle, the frontend manifest, `TYLIX_DESCRIBE`, and how `app/views` apps route today.
- Dependency inventory (section 3) and the RG10 exception list.
- Inventory every routing library in the starters, `tylix-docs` and the deployer.
- Classify each existing behavior as keep, refactor or replace.
- Spike Angular: can an adapter fully replace `@angular/router`, or must it wrap it? (RG8)
- Decide the nav payload: extend the SSR payload format or define a new one.
- Scaffold `packages/router` with zero dependencies. Check that `scripts/release.mjs` and CI pick it up.
- Repo wiring: a router vectors script in the `test:contract` chain, `test:contract:router`, `test:deps` (dependency policy check) and `bench:router`.
- Create `bench/router/` with its own `package.json`, and measure baselines on the Flux app (123 pages) and `tylix-docs`.
- Freeze names (RG1).
- Deliverables: RFC, audit table, inventory, baselines, empty package in CI.

### RT1: Contract and pure matcher (L)
- Pin the rules: trailing and empty slashes, case, percent-decoding after splitting, malformed escapes (no match, never an exception), static before param, backtracking, param naming, duplicate detection, path building from a route ID.
- Resolve the open ranking question: tree order versus page discovery's fewest-params-then-name order.
- Define the route table schema and its validation errors, and a location parser for path, search and hash.
- Write vectors, a seeded fuzzer and a naive reference matcher for differential testing.
- Make core `Router.js` use the pure matcher with no behavior change, proven by the vectors.
- Deliverables: `contract/router` v1, matcher, fuzzer, tests.

### RT2: Route manifest and CLI (M)
- Extend the page bundle and the frontend manifest additively (RG3): route IDs, layout chain, meta, required permissions, needs and prefetch hints, build ID, source file.
- Extend `TYLIX_DESCRIBE` so Rust and Go report the page and API route graph.
- CLI: `routes` (with `--pages`, `--api`), `routes:check` (conflicts with file, line and column, `--format=github`, `--compare`), `routes:explain`, `routes:graph`, `routes:export`, plus checks in `tylix doctor` and `tylix check`.
- Deliverables: manifest spec in the contract, the commands, goldens for Node, Rust and Go.

### RT3: Backend parity (L)
- Rust crate `tylix-router` and Go package `router`, standard-library-only, consuming the vectors.
- Rust and Go page matching goes through the contract instead of a parallel implementation.
- Native redirects before render in every backend, declared under `router.redirects`, with `make:redirect`.
- A contract runner (`contract/router/run.mjs --only node,rust,go`) and a CI job.
- Deliverables: all contract modules green on three backends.

### RT4: Native navigation engine (L, extraction)
- T2 already shipped client navigation, so this step moves it into `@tylix/router/native` instead of writing it again: history, scroll restoration, title, hover prefetch, View Transitions with reduced-motion respect, `navigateTo`, cancellation, superseding, unsaved-change protection.
- Port `renderPageDocument.navigation.test.js` first, then change behavior. Keep `tylix:beforenavigate` and `tylix:navigate` byte-compatible.
- Integrate with batched updates, `nextTick()`, and the `onDestroy`/`onMount` cleanups.
- Accessibility: focus management, page-title announcement, scroll restoration.
- Ship behind the engine flag. Runtime size must stay within the budget set in RT0.
- Deliverables: engine, flag, ported and new tests, DevTools navigation entries still working.

### RT5: Route data, guards, resilience (XL)
- `/_tylix/nav` returns a route's `needs` and `prefetch` data, served by every backend and cacheable, built on the payload decision from RT0.
- Replace the full-document fallback for pages with a `permissions` block: the server answers 401 or 403 with a redirect instruction. This ships only after server-enforcement tests pass (RG4).
- Handle maintenance 503, deploy skew through the build ID (full load plus `tylix:updateavailable`) and offline errors.
- Cancellation, dedupe, bounded cache, streaming `{{#await}}` during client navigation.
- Intent-based prefetch that backs off on `Save-Data` and slow connections.
- Security tests for every guard path.
- Deliverables: endpoint contract (`navigation-data`, `guards`), engine integration, test matrix.

**RT6 notes**
- **Pages.** A hosted page module exports its component as `default`, `meta` (plain data: `title`, `auth`, `guest`, `permissions`, `viewTransition`) and `needs({ params, search })` (API URLs; results in the `useApi` shape). The CLI reads `meta` with a literal parser and no code runs, so a meta it can't read is a build error. Static segments are lowercased, so starter pages are kebab-case and `Index` is the one capitalized name.
- **Who checks what.** The server protects `meta.auth` pages (302 to `login?next=`). The starter's `router.js` guard sends guests to login and signed-in visitors away from `meta.guest` pages, on the server too (the session is passed in). The app re-applies both when the session changes while a page is open.
- **Hydration.** `main` waits for `router.ready()` (the page's code and needs), then calls `auth.init()` and hydrates in the same tick. Before that the guard reads `__TYLIX_SESSION__`, so a background session check can't change the session between the server's render and hydration.
- **Engine.** `native.js` gained `host.blocked(info)` (with `retry`) for `useBlocker`'s `proceed()`; the `.tyx` runtime inlines it unchanged otherwise.
- **Angular.** `@tylix/angular` imported `@angular/router` at the top; `injectHttpError` and `provideAppErrorHandler` followed its events. They now live in `@tylix/angular/core` taking the Tylix router (`injectHttpError(injectLocation())`, `provideAppErrorHandler({ router })`), and `@tylix/angular` re-exports core plus the `@angular/router` versions and guards. `@angular/router` became an optional peer. `@tylix/permissions/angular`'s `permissionGuard` still imports `@angular/router`. On the Tylix router, `meta.permissions` only makes the server require a signed-in visitor; checking the permission itself is still the page's job (an open item).
- **Svelte.** The new starter doesn't use `@tylix/svelte`'s own `route` store (it intercepts clicks too); `useHttpError(location)` takes the router's store. The old store's matching differences stay for apps that use it.
- **Not done here.** Nested layouts (one `_layout` at the top, RT8); typed page params and search (RT7).

**RT7 notes**
- **Search rules.** A rule is a type name (`string`, `integer`, `number`, `boolean`, each with `[]`), a list of allowed strings, or `{ type, default, min, max, minLength, maxLength, oneOf }`. A bad value falls back to the default (a list drops bad items); `searchErrors` holds the message. Repeated single values: the last wins. Booleans read `true`/`1`/`false`/`0`. The CLI reads `export const search` with the same literal parser as `meta`, so a rule it can't read, or one that breaks itself (a default outside `min`), is a build error naming the page.
- **Types.** `Register` is augmented by the generated file; without it every route type falls back to `string`, so apps without the file compile as before. A literal string target must be a route ID (without params) or a path; a `string` known only at run time passes, so `navigate(nextPath(...))` keeps compiling. `RouterState.search` is `SearchValues` (`Record<string, any>`): untyped keys are strings, typed ones are not. Vue components can't be generic, so Vue's `Link` checks targets loosely; `href()` and `navigate()` check fully.
- **Native pages.** The `search` section's rules are compiled into the page class (`static __searchRules`); `search` and `searchErrors` are getters over `location.search`, cached per query string, so they work in the server render's environment too. The rules code (`@tylix/router/search`, about 1.9 KB gzip) goes into the scripts of pages that have the section, outside the page's closure, once per window (`__tylixSearch`), not into the runtime. `href` is not a JS global the template compiler knows (a prop named `href` would break), so it is exposed on each instance (`__tylixExpose`, unless the class has its own) and on `window`. The page table holds `{ id, path, search }` only; a string that is not a route ID is a URL, as before. `tylix check` skips `href`/`navigateTo`/`navigate` calls in a file that defines that name itself (the starter's `OAuthButtons` has an `href(provider)` action).
- **Fixes found by the e2e runs.** A tab still loading when another logged out came up signed in: `@tylix/client` now keeps a logout message that arrives before `auth.init()`, and `logout()` leaves a time in localStorage that `init()` compares with `performance.timeOrigin`. Chromium copies localStorage to other tabs a little later, so a tab whose `init()` ran in that gap (after missing the channel message) still trusted its HTML's session: `createAuth` also listens for the `storage` event on that key (ignoring a logout older than the page or its own login). That was the Svelte and Angular cross-tab failure on every backend. The Angular starter's fields are read-only until hydration (text typed before was cleared by `ngModel`). In dev, linked packages are not pre-bundled, so a starter page importing the `tylix-icons` barrel compiles every icon; the parity test gives the cross-tab step 15 s in dev.

### RT6: Hosted frontends (XL)
- Order: React, then Vue, Svelte, Angular (RG5).
- Each adapter exposes the same capabilities under idiomatic names over one core.
- Clear the app error state on navigation, as `useHttpError()` expects.
- SSR and hydration integration through the Node render worker on Rust and Go.
- Optional real 404 statuses and protected paths from the manifest.
- New scaffolds use the adapters. Existing apps are untouched.
- Add router scenarios to `e2e/frontends.mjs` and the compat matrix.
- Deliverables: four adapters, scaffold updates, e2e coverage on Node, Rust and Go.

### RT7: Typed routes and search params (L)
- Extend `routes:types` (with `--check` for CI) to emit typed route IDs, params and search for native and hosted apps.
- Typed search via `@tylix/shared/validation`: defaults, arrays, partial URL updates.
- `tylix check` reports unknown routes, missing params and bad search.

### RT8: Nesting, groups, explicit route table (L)
- Route groups and nested layouts for native pages and hosted frontends, using the existing underscore conventions.
- The explicit route table under `router` in `tylix.config`, and `routes:export`.
- Per-route loading, error and not-found, reusing `PageLoading` and the existing error-page lookup.
- Discovery rules and the table schema in the contract.

**RT8 notes**
- **Decisions, decided 2026-12-17** (RFC 0004, items 9 to 11): nesting is opt-in per layout, so no app changes; groups are `_name` folders (one underscore rule, no shell quoting), which changes the old `/_name/...` URLs (none in the repo or docs; noted in the CHANGELOG); the table lives in `router.routes`, and can be imported from its own file.
- **The table is native only for now.** Hosted apps still route by folders (with groups and nested layouts); a hosted table needs the browser to receive it (a generated module, or `pages(files, routes)`).
- **`search` is not a table key**: a page keeps its own `search` section or export. One page file listed twice must have the same layouts and permissions (`page-conflict`), because servers compile a page file once.
- **Per-folder error pages are deferred.** Error pages stay in the top `errors/` folder; per-folder ones need the Rust and Go servers to pick them by prefix from the bundle. Per-folder not-found pages already existed; hosted `_loading` files are listed by `pageTable()` (`loading`) but not shown yet.
- A server-rendered first load shows no loading page, as before; client navigation mounts one only when the next page's differs from the one the first page had.

### RT9: Tooling, docs, codemod (L)
- DevTools: route tree, layout chain, guard results, timings, prefetch hit rate. `Server-Timing` for route data.
- Language server and VS Code: go-to-route and completion on route IDs.
- Docs in `tylix-docs`, "Coming from React Router, Next, Laravel" guides, `router:compat`, and the `tylix upgrade` codemod for hosted frontends.

**RT9 notes**
- **The language server reads `router.d.ts` first.** It's what `tylix dev` keeps current. Without it, the server walks `app/pages` with the router's `pageTable`, so an app with a `router.routes` table gets folder routes until `router.d.ts` is written.
- **The codemod reads route files; it doesn't run them.** Routes built in a loop, spread from other modules or guarded by custom functions are listed as problems, not guessed. Optional and regex segments, capitals and duplicate components stay manual. Unrouted page files move to `pages/components/`.
- **DevTools stats count from the panel's page load.** The hit rate is prefetched navigations over all client navigations; a full load resets it. A classic-engine navigation has no phase timings (it has `ms`).
- **`Server-Timing` is sent in production too.** It shows durations only, no names or data.

**RT10 notes**
- **Why those three are deferred.** Host-aware routing changes the matching key (host plus path) in the contract, every backend and the manifest, and needs a tenancy model Tylix doesn't have yet. Wizard routes are a page pattern (`state` plus search params) more than a router feature. Feature-flag routes need a flag source on every backend. Each fits in a minor release without breaking anything shipped now.
- **Rules apply to the raw path, trailing slashes removed.** So `/api/uploads/` can't step around a limit on `/api/uploads`, even though matching keeps trailing slashes. Rate counts are per server process, in memory; several instances behind a balancer each count. A shared store is left for later.
- **A rule's `cache` overrides what the route set,** on success answers only. A public cache on a guarded page is a build error, not a warning: it would hand one visitor's page to another through a shared cache.
- **The sitemap's `exclude` names app paths.** With locale prefixes it leaves the page out in every locale.
- **Locale prefixes are for native pages.** Hosted frontends match in the browser with their adapter; giving them prefixes means the adapters, the frontend manifest and typed routes, so it waits for demand.
- **The offline copy is anonymous on purpose.** A guarded page is refused rather than cached without its data; a page that renders per visitor without a guard is cached as an anonymous visitor sees it.
- **Plugin protection is Node only,** as plugin hooks are. The overlap check is conservative: `/api/:resource/:id` from a plugin is refused when the app has any guarded two-segment API route under `/api`.
- **DevTools restore assigns state fields;** it doesn't replay actions, so derived data that came from a `load` is fetched again by the page. Replay drives the real router through link clicks, so guards, redirects and prefetch behave as for a visitor.

**RT11 notes**
- **RG7, decided 2026-12-17: the router engine is the default in 3.0.** Why: the same navigation tests pass on both engines, the contract passes on Node, Rust and Go, only the router engine moves focus after a navigation, guarded pages and route data need it, and hosted apps already use it. Cost: 5 KB gzip more than classic. Classic stays opt-in through 3.x, so going back is one line, and goes no earlier than 4.0. **Conditions for the flip**, checked on 2026-12-17 when 3.0 was cut. The default switched that day (`pageBundle.js`, `createApp.js`, `renderPageDocument.js`; settings now always name the engine, so 2.x bundles are rebuilt):
  1. The client navigation benchmark shows the router engine no slower than classic, allowing for run-to-run variation. **Not met; accepted by the user for 3.0:** 27.4 ms against 25.4 ms at the median (p90 46 against 35) on the RT11 machine. Closing the gap stays on the list below.
  2. `tylix routes:check --compare` finds no difference on Flux and tylix-docs. **Met:** Flux 125 routes and 373 sampled URLs, tylix-docs 12 routes and 34 URLs, no difference.
  3. The e2e suite passes on Node, Rust and Go with the router engine as the default. **Met:** `e2e/backend.mjs` 18/18 on Rust and on Go; `e2e/frontends.mjs --only tylix` passes in document mode and again with `navigation: "client"` (hot reload, error pages in dev and production, dev tools), the production bundle carrying the router runtime. Rust and Go have no browser run of client navigation; the HTTP contract covers their `/_tylix/nav` and guard answers.
  4. The 3.0 upgrade guide says to run `tylix router:compat` first and how to go back to classic. **Met:** CHANGELOG "Upgrading from 2.x", README, and tylix-docs `/docs/upgrading`. `router:compat` now says when the router engine is on by default and how to keep classic.
- **Security review (2026-12-17).** Read for off-site redirects, path tricks around rules and guards, and data leaking through caches:
  - *Fixed:* the locale redirect (`/en/about` to `/about`) copied the request path into `Location` unescaped, so a raw `/en/\evil.example` answered `Location: /\evil.example`, which browsers read as `//evil.example`. Browsers turn `\` into `/` before sending, so a link can't trigger it, but a raw client or proxy can, and a 301 is cacheable. It now escapes like `router.redirects` (`%5C`) on Node, Rust and Go, with 5 new vectors.
  - *Fixed:* Rust and Go kept every rule's rate-limit counts in one map, and the cleanup used the window of the rule that ran it. A `10/s` rule then wiped a `2/1h` rule's counts every second, so the hourly limit never applied. Each entry now carries its rule's window (tests on both). Node keeps one limiter per rule and was right.
  - *Fixed:* `cache-public-guarded` checked a guarded page at `/admin` only; with locale prefixes it is also at `/fr/admin`, which a rule like `/fr/**` covers. The check now tries each locale.
  - *Fixed:* DevTools `restore()` accepted `/\x` as a same-site URL; it now compares origins.
  - *Checked, no change:* redirect targets are same-origin paths and params are percent-encoded; rules match the raw path with trailing slashes removed, and routes match raw and case-sensitively, so an encoded or re-cased path that steps around a rule also misses the route; guards run on the page that was found, whatever URL found it (locale prefixes included), on all three backends; URL locales are only taken from the configured list; plugin routes can't shadow guarded routes, guarded pages or Tylix's paths; offline copies are fetched without cookies; the sitemap leaves out guarded pages; counts live in memory and are swept.
  - *Open:* rate counts are per process (several instances each count); `TRUST_PROXY=true` behind a proxy that doesn't overwrite `X-Forwarded-For` lets a client pick its address, as for every other limit.
- **Accessibility audit (2026-12-17).** Client navigation was checked against what a document load gives a keyboard or screen-reader user:
  - *Router engine (and the hosted adapters, which share it):* focus moves to the hash target, else `[autofocus]`, else the page's first `h1`, else its container (made focusable with `tabindex="-1"`), before `onMount`, so a page can move it; scroll goes to the hash target or the top, and Back/Forward restore each entry's position; the new title is read out by an `aria-live` region; View Transitions are skipped with `prefers-reduced-motion: reduce`.
  - *Fixed:* two pages with the same title in a row (`/posts/1`, `/posts/2`) weren't announced, since a live region only reads a change; it now empties and refills. A page without a title is announced by its first heading.
  - *Classic engine:* announces the title but never moves focus, so focus is left on the link the old page removed (`body`). It isn't changed here, because classic must not change behavior. It is one more reason to make the router engine the default (RG7).
  - *Open:* on Back, focus goes to the page's heading, not to the link the visitor used on that page; most routers do the same. The region is `assertive`: the visitor asked for the change, so it interrupts nothing they didn't ask for.

**Proposed for later releases (after RT11, not scheduled)**
- **Locale prefixes for hosted frontends:** the adapters, the frontend manifest and typed routes learn `i18n.prefix`, so React, Vue, Svelte and Angular apps get `/fr/about` like `.tyx` pages.
- **Shared rate-limit counts:** `rateLimit` with `store: 'shared'` (Redis or the app's store) so instances behind a balancer count together, as `createRateLimiter` already does on Node.
- **Router engine navigation speed (accepted for 3.0, still open):** profile the 2 ms the router engine spends over classic per navigation (the click handler, the fetch and parse, the swap, focus and announcement) and close it.
- **Faster param lookups:** the matchers allocate per lookup (split segments, decoded params); find-my-way is 1.5 to 1.8 times faster on param lookups in JS, ServeMux 1.25 to 1.6 times in Go. A segment cursor with no split, and decoding only params that have a `%`, should close most of it.
- **Competitor benchmarks still missing:** React Router, TanStack Router, Vue Router and Angular's router (the same app per framework), and `matchit` in Rust (a separate bench crate).
- **Host-aware routing (deferred by RG6):** a `host` key on routes and rules for multi-tenant apps (`{tenant}.acme.dev`), in the contract first.
- **Wizard and feature-flag routes (deferred by RG6):** a step helper over `search` state, and `meta.flag` checked against a flag source on every backend.
- **A route table for hosted frontends and per-folder error pages (left from RT8).**
- **Focus on Back:** return focus to the link the visitor used on that page, not its heading.
- **The classic engine's focus:** if classic outlives 3.0 for long, give it the router engine's focus handling behind an option.
- **Per-route code chunks:** revisit for apps several times the size of Flux (T2 measured little gain).
- **Rate-limit headers:** `RateLimit-Limit` / `RateLimit-Remaining` (the IETF draft) on limited routes.
- **Sitemap `lastmod`:** from `export.paths` entries that give a date.

### RT10: Advanced routing (XL, each optional)
Each item is its own gated step:
1. Offline routes through `@tylix/pwa` (opt-in per route, public pages only).
2. Locale-prefixed routes.
3. Host-aware routing for multi-tenant apps.
4. Route cache headers, rate limits and body limits declared per route and applied by every backend.
5. Sitemap, SEO meta and `export.paths` per route.
6. Plugin-registered routes that cannot override protected app routes.
7. Wizard routes, feature-flag-aware routes, route snapshots, navigation replay in DevTools.

Deferred: per-route code chunks. T2 measured the saving as small; revisit for apps several times larger.

### RT11: Benchmarks published, stabilize (L)
- Publish the results and methodology (section 10).
- Security review of redirects, normalization and guards.
- Accessibility audit of focus, announcements and scroll.
- ~~Decide whether the router becomes the default engine in 3.0 (RG7).~~ Decided and switched for 3.0.

## 10. Benchmarks (a track from RT0)

**Layout.** `bench/router/` has its own `package.json` and lockfile, like `bench/`. It sits outside the workspaces, the release script and the dependency check. Nothing shipped imports it. Competitor runs are manual (`npm run bench:router`), not CI.

**Measured**
- **Matcher, JS:** 100, 1,000 and 10,000 routes; static, param, deep and miss cases; build time; memory. Against the matchers other frameworks use (candidates to confirm: `path-to-regexp`, `find-my-way`).
- **Matcher, Rust and Go:** against `matchit` (Rust) and the standard `ServeMux`, `chi` and `httprouter` (Go).
- **Client navigation:** in headless Chromium, extending `bench/client`, with one shared route table. Against React Router, TanStack Router, Vue Router and Angular's router, plus Tylix classic as the baseline.
- **Size and memory:** runtime bytes gzip and brotli, heap after N navigations.
- **SSR route resolution** per request.

**Results (RT11, 2026-12-17).** In `bench/router/README.md`, with the machine, versions and method. In short:
- **Matching:** static paths are the fastest of every router measured. Params trail find-my-way (1.5 to 1.8 times) and ServeMux (1.25 to 1.6 times). Misses are 6 times faster than ServeMux.
- **Building:** 10,000 routes build in 87 ms in JS (find-my-way takes 1.6 s), with 40% of its heap.
- **Navigation:** client navigation is 3.4 to 3.6 times faster than document loads with either engine. The router engine is 2 ms behind classic, and neither engine leaks.

**Rules.** Documented hardware and browser version, pinned versions, median of N runs with the spread reported, competitors configured idiomatically, same fixtures, raw data and methodology published. CI compares only Tylix against its own stored baseline, and the run-to-run noise of the harness is documented. No blanket claims; numbers per runtime.

## 11. Cross-cutting tracks

- **Testing:** contract vectors on every backend, the differential fuzzer, ported navigation tests, the e2e matrix, `test:compat` for each adapter, Rust and Go conformance. Property: matching never throws, whatever the input.
- **Security:** same-origin-only redirects and `navigateTo`, malformed-encoding safety (the 2.5.0 bad-cookie bug is the cautionary example), no secrets in URLs or hashes, parser fuzzing, server-enforcement tests for every guard.
- **Performance:** budgets from RT0 baselines, tracked in `bench/router/`.
- **Observability:** route pattern on logs, metrics, request IDs and error reports, never the raw path.
- **Accessibility:** focus management, title announcements, scroll restoration.
- **Documentation:** every public API and CLI command, plus migration guides, written in Tylix.
- **Compatibility:** classic stayed the default engine through 2.x and stays available through 3.x, the manifest is additive, Rust and Go keep reading older bundles.

## 12. Release plan

1. First release of `@tylix/router`, labelled preview like the Rust backend: RT1 to RT4 behind the flag.
2. Beta: RT5 and the React adapter.
3. Remaining adapters, typed routes and nesting in 2.x minors, still opt-in.
4. Stable in 2.x once RT11's gates pass. The router becomes the default engine in 3.0 only if RG7 passes. Done: the default in 3.0 (RG7, RT11 notes).
5. Repo and npm must match: nothing is published ahead of git.

## 13. Risks

| Risk | Mitigation |
|---|---|
| Ranking differs between core and page discovery | Resolve in RT1 with vectors first |
| Four-language drift | Contract vectors in CI for Node, Rust and Go |
| Runtime size growth | Budget from RT0 baseline, enforced in CI |
| Angular needs a framework router | Spike in RT0, RG8 |
| Editor and DevTools already depend on third-party code | Inventory in RT0, exception list at RG10 |
| Client guards mistaken for security | Server-enforcement tests, docs warning, RG4 |
| Breaking existing apps | Flag, additive manifest, ported tests first, `routes:check --compare` |
| Name collisions (`routes`, `route`, `location`) | Decided in ROUTER-API.md, frozen at RG1 |
| Scope creep from RT10 | Every item is gated and can be deferred |

## 14. Decision gates

| Gate | When | Question |
|---|---|---|
| RG1 | End of RT0 | Final names (ROUTER-API.md) and the `engine` flag versus a new config key |
| RG2 | End of RT1 | Trailing slash, case and ranking rules (permanent once shipped) |
| RG3 | End of RT2 | Bump the bundle to format 3, or add fields to format 2? |
| RG4 | Before RT5 ships | May guarded pages navigate without a reload? |
| RG5 | Before RT6 | Which frontend first? |
| RG6 | Before RT10 | Which advanced features stay out of 2.x? |
| RG7 | Before 3.0 | Does the router become the default engine? **Decided 2026-12-17: yes, in 3.0, with the conditions in the RT11 notes. Switched the same day; condition 1 accepted with the gap open.** |
| RG8 | End of RT0 spike | Does the Angular adapter replace or wrap `@angular/router`? |
| RG9 | At 3.0 | Is folder discovery ever deprecated? (recommendation: no) |
| RG10 | End of RT0 | Which build-time tools and editor libraries get an exception? |

## 15. Definition of done

1. Every `contract/router` module passes on Node, Rust and Go.
2. All existing navigation tests pass on the new engine, with no behavior change in classic mode.
3. All four adapters pass the e2e matrix on Node, Rust and Go.
4. No third-party code in any shipped router artifact (packages, crate, Go module, `.vsix`, DevTools), apart from approved exceptions.
5. Runtime size and navigation speed are within the RT0 budgets.
6. Typed routes and search work in native and hosted apps.
7. The update ladder works on real apps: `routes:check --compare` is empty before the flip, and rollback is one flag.
8. Benchmarks are published with their methodology.
9. Docs cover every public API and CLI command.
10. Security and accessibility reviews are done.
11. At least two real apps (for example `tylix-docs` and the deployer) run on it in production.

## 15b. Open questions (answered in RT0)

1. **Which routing libraries do the starters, `tylix-docs` and the deployer use today?**
   - The React, Vue and Angular starters use `react-router` ^7.9, `vue-router` ^5 and `@angular/router` ^22.
   - Svelte uses its own router in `@tylix/svelte` (`route`, `navigate`, `matchPath`). It accepts a trailing slash and `*` splats, which the servers don't; RT6 aligns it.
   - `tylix-docs` and the deployer are native `.tyx` apps and use the runtime's own navigation, with no routing library.
2. **Do native pages support catch-all segments?** No. `[name]` is the only dynamic segment, and catch-alls are left out of contract version 1 (RT8).
3. **Does the `meta` page section exist?** Yes. It holds `key value` literal entries, one per line (strings, numbers, durations, booleans). Codegen doesn't use it. Route ID overrides use it: `meta` / `id "posts.show"` (wired in RT2).
4. **Which devDependencies of the editor, DevTools and `bench/` can be removed?**
   - DevTools has none.
   - The editor has `@vscode/vsce`, `esbuild`, `vscode-languageclient`, `vscode-oniguruma` and `vscode-textmate`. The language server has `vscode-languageserver` and `vscode-languageserver-textdocument`.
   - These seven are listed in `scripts/check-router-deps.mjs` until RG10 decides on each one. The language client and server (JSON-RPC framing over stdio) are the realistic hand-roll candidates; `esbuild` and `vsce` are build-only.
   - `bench/` (autocannon, express, fastify, hono) is outside the policy's scope.
5. **Should the nav payload extend the SSR payload format?** Yes. Reuse its encodings and leave out what only adoption needs (RFC 0004, decision 6).