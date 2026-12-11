# Native `.tyx`: performance, scalability and new features

Companion to `docs/ROADMAP.md`. Where native `.tyx` pages stand, what to
change in the runtime and the compiler, and in what order. React, Vue,
Svelte and Angular pages are out of scope here: their own runtimes do this
work.

Status markers: ✓ done, ◐ partly done, ✗ open.

## How a page works today

- The server sends a document with an empty `#app`, two shared script
  files and the page's own code inline. The shared files are the runtime
  (reactivity, `useApi`, channels, permissions, loading indicator, page
  mounting and navigation) and the app (capabilities, `app/useApi`
  helpers, every shared component), named by a hash of their contents and
  cached for good. After `DOMContentLoaded` the page waits for
  `needs`/`prefetch`, then builds its DOM one `createElement` at a time.
- Reactivity is fine-grained (Proxy-based tracking, no virtual DOM). Since
  T1, writes are batched per event handler and array method, `computed`
  values are cached, `{{#if}}` rebuilds only when the chosen branch
  changes, and `{{#each}}` keeps, moves and removes rows by key.
- With `navigation: 'client'` in tylix.config a link swaps the page
  without a reload and keeps the layout mounted; by default every link is
  a full document load.

## Measuring

`bench/client/run.mjs` (see `bench/README.md`): the classic rows
operations on a `.tyx` page, the same page with one component per row, and
a vanilla baseline, in headless Chromium. Every step below states its
effect on these numbers.

## T1: runtime fundamentals ✓ (2026-12-10)

| Item | Status | Notes |
|---|---|---|
| Keyed `{{#each}}` | ✓ | Rows matched by item, or by `key expr` (`{{#each post in posts key post.id}}`). Kept rows keep their DOM, focus and components; moved rows move (longest increasing subsequence, so a swap moves two rows); with a `key` or an index variable a row's bindings update in place. `eachBlock` in `runtime/reactive.js`. |
| `{{#if}}` rebuilds only on a branch change | ✓ | One effect picks the branch, another renders it (`ifBlock`). `count > 0` going from 1 to 2 no longer rebuilds. |
| Batched updates | ✓ | Event handlers and array mutators (`push`, `splice`, ...) are one batch; effects run once, in creation order (parents before children). Outside a batch a write still updates before the next line. `nextTick()` for code that needs the updated DOM inside a handler. Fixed with it: a `splice` used to re-render the list once per shifted index, through half-shifted states (`undefined` rows). |
| Cached `computed` | ✓ | Lazy memo per instance and name (`computedOf`): computed on first read, marked stale by a write, recomputed on the next read. A getter that reads no reactive state is never cached. |
| `onDestroy` and cleanup | ✓ | `onDestroy` section; `onMount` may return a cleanup function; both run when the `{{#if}}`/`{{#each}}` that rendered the component removes it, and computed values stop. `onCleanup` and `createRoot` in the runtime. Pages and layouts live as long as the document. |
| Browser benchmark | ✓ | `bench/client/`. |

T1 in `bench/client` (Chromium 156, median ms; before: 3 runs of the
compiler at 2.5.0, after: 5 runs):

| Operation | vanilla | `.tyx` before | `.tyx` after | per-row component before | after |
|---|---|---|---|---|---|
| create 1,000 rows | 46 | 61 | 59 | 66 | 67 |
| update every 10th row | 13 | 34 | 29 | 28 | 31 |
| swap two rows | 4.4 | 84 | 6.1 | 92 | 7.7 |
| remove a row | 3.7 | 13,978 | 7.8 | 40,054 | 7.3 |
| create 10,000 rows | 562 | 720 | 693 | 718 | 858 |
| append 1,000 rows | 63 | 120 | 77 | 135 | 86 |
| clear 1,000 rows | 6.2 | 9.6 | 7.2 | 8.5 | 7.1 |

Before T1 a `splice` also rendered `undefined` rows (template errors) and
the per-row component page crashed the tab in the memory phase. After:
heap 2.1 MB ready, 3.7 MB with 1,000 rows, 2.7 MB after five
create/clear cycles (no growth). Open: creating 10,000 rows with one
component each is 20% slower than before (an owner per row and per
component); template cloning (T4) is the fix.

Open from T1:
- A `bench/client` regression gate in CI (compare against a stored
  baseline, fail on a large slowdown), with the HTTP gate from the perf
  review (item 15).
- `{{#await}}` and `{{@html}}` still clear and rebuild their range on every
  change; they could use the same owner model as `ifBlock`.
- Effects per binding: each `{{ }}` and attribute is its own effect with a
  closure, a deps array and a children array. Compile-time constant
  folding (T4) removes most of them.

## T2: loading and navigation ✓ (2026-12-10)

| Item | Status | Notes |
|---|---|---|
| Runtime as a separate, hashed, cacheable file | ✓ | `/_tylix/assets/runtime.<hash>.js`, `Cache-Control: public, max-age=31536000, immutable`, precompressed by `tylix build` (brotli 11 and gzip 9, `.br`/`.gz` next to the file; the dev server compresses on first request) and picked by `Accept-Encoding` on every backend: the aosl-new app file goes from 697 KB to 80 KB with gzip, the runtime from 79 KB to 24 KB. `renderSharedAssets()` in the compiler; `renderPageDocument(..., { assets })` links it. Page bundle format 2 (`contract/pages/README.md`): `assets` in the manifest, files in `_assets/`; Node, Rust and Go serve them (contract/http `http.pages.asset-*`) and still read format 1. The PWA worker caches them cache-first. |
| Share compiled components between pages | ✓ | `/_tylix/assets/app.<hash>.js`: capabilities, `app/useApi` helpers and every component under `app/pages/components`. A page's inline script keeps only its own code, its layout and components it imports differently. On tylix-docs (11 pages) the bundle went to 1.2 MB, with 336 KB of shared files no longer repeated in every page. |
| Client-side navigation | ✓ | `navigation: 'client'` in tylix.config (opt-in). `runtime/page.js`: every page script ends in `__tylixPage({...})`; a same-origin link click fetches the next page, runs its script to get that description, waits for its `needs`/`prefetch` with the old page still up, then swaps: the old page and its components are destroyed (`onDestroy`), a layout with the same source stays mounted, capabilities keep their state. History, scroll restore, hover/touch prefetch, an `aria-live` announcement, `navigateTo(href, { replace })`. Falls back to a normal load for other asset files (a deploy), other stylesheets, a non-HTML answer (404/errors as JSON), pages with a `permissions` block, files, `/api/`, `target`, modifier keys, `data-tylix-reload`, `rel="external"`. Checked on tylix-docs in Chromium: 4 page changes, back and forward, search, one document load. |

T2 follow-ups (2026-12-10):

| Item | Status | Notes |
|---|---|---|
| Compressed asset files | ✓ | See above. Contract cases `http.pages.asset-*-br` / `-gzip` on Node, Rust and Go. |
| View Transitions | ✓ | `navigation: { mode: 'client', viewTransitions: true }`: the swap (title, styles, DOM, scroll) is one synchronous step run in `document.startViewTransition()`; skipped without the API or with `prefers-reduced-motion`. |
| Navigation events | ✓ | `tylix:beforenavigate` (cancelable, except back/forward) and `tylix:navigate` on `window`, detail `{ url, from, trigger }`; typed in `tylix-globals.d.ts`. Chosen over an `onNavigate` section: they work from layouts, capabilities and plain scripts alike. |
| DevTools navigation log | ✓ | `hook.navigation()` gets prefetches, swaps (with ms, prefetched or not), cancelled navigations and full loads with the reason; the panel lists them. `hook.unregister()` on `destroyInstance`, so pages left by navigation and removed components leave the tree. |
| Leave out unused runtime parts | measured, not done | `useChannel` is 1.4 KB of the 78 KB runtime, which is downloaded once per app; not worth a runtime per page. |
| Split the app file per route group | measured, not done | aosl-new (46 pages, 92 components): every component is used; the largest route group needs 450 KB of the 697 KB, components used by one group only are ~125 KB. A split would save a public visitor about a third of a file fetched once (80 KB gzip in all), at the cost of loading chunks during navigation and dev/build differences. Revisit for apps several times that size. |

Also fixed: back/forward that falls back to a full load replaces the
history entry instead of adding a duplicate; a reload keeps the browser's
own scroll restoration; the new page scrolls into place before its
`onMount` finishes.

## T3: server rendering ✓

| Item | Size | Notes |
|---|---|---|
| SSR of `.tyx` pages ✓ | XL | Done 2026-12-10. `ssr: true`. The finished page document runs in a fresh `vm` context with a small server DOM (`packages/compiler/src/ssr/`), through its first paint (`needs`, `prefetch`, capability `init`); the HTML and a payload (node order, capability states, the API answers) go into the document. Rust and Go render through a Node page worker (`contract/pages/render.md`); `contract/http` checks byte-for-byte parity. |
| Hydration ✓ | XL | Done 2026-12-10 (`runtime/hydrate.js`). The browser runs the same build code and claims the server's nodes by creation order instead of making new ones, then checks every node was claimed and placed; on a mismatch it renders again and replaces the HTML. No compiler change was needed. |
| Streaming: head first ✓ | M | Done 2026-12-11. The document up to the loading screen, plus `<link rel="preload" as="script">` for the runtime and app files (they sit below `#app`, where the preload scanner can't see them until the render is done), goes out before the render starts; the rest follows (`renderPageOnServer`'s `onHead` and `rest`). Status is always 200 and the headers are fixed up front; a failed or timed-out render continues with the plain document from where the head ended (loading screen included). Rust and Go: `render.stream` asks the worker for a `part` message (`contract/pages/render.md`, still protocol 1, both directions compatible). `X-Accel-Buffering: no` for nginx; Rust and Go now log a streamed page when its body ends, as Node does. `contract/http`: a page whose data is 400 ms away gets its head ≥ 250 ms early, a timed-out render gets the plain rest; byte parity on all 5 targets. In Chromium on that page the document took 92→516 ms and both shared scripts and the stylesheets were fetched at 128→176 ms, so they're cached before the HTML ends; hydration adopted the server nodes. |
| Streaming `{{#await}}` ✓ | L | Done 2026-12-11. Found first: the server's second pass is synchronous, so every `{{#await}}` was sent pending even though the first pass had waited for its fetches. Now the first pass doesn't start `{{#await}}` blocks (the page waits only for `needs`/`prefetch`/`init`); the second starts them and renders their content without node numbers, between `<!--$r:ID-->` raw markers; the page goes out with them pending, and each top-level block (with the ones inside it) is sent again as a `<template data-tylix-await>` and a `__tylixAwaitArrived(...)` script when its promise settles, with its results (`__tylixEncode`, errors now included) and the API answers it took. Blocks have ids (`"0"`, `"0.1"` inside block 0) that the server and browser give out in the same order (`awaitBlock` in `runtime/reactive.js`, which the compiler now calls instead of inlining the effects). The page boots at DOMContentLoaded, after every piece; hydration strips the blocks' content and renders it fresh with claims paused, starting from the server's result, and keeps it when the browser's own answer is the same (no pending flash, nested blocks included). Pieces stop 200 ms before the render timeout, at most 64. Worker: more `part`s, same protocol 1; Rust/Go stream each as it comes and resume from the last part's offset on failure. `contract/http` `ssr.streamed-await` (page ≥ 250 ms before the block, byte parity on all 5 targets). Chromium: "now loading" at 47 ms, the block at 345 ms, page adopted, no API call from the browser. |
| Islands / lazy components ✓ | L | Done 2026-12-11. `<Chart lazy />` (`lazyBlock` in `runtime/reactive.js`; the compiler drops `lazy` from the props and rejects a value). In the browser the component is built when it comes within 200 px of the screen (one shared `IntersectionObserver`; none → built at once); until then an empty `<span data-tylix-lazy="Chart">` holds its place, and one removed before it was seen is never built. With `ssr: true` the server renders it with its own node numbering between `<!--$i:ID-->…<!--$/i-->` and puts its order in the payload's `islands`; page hydration skips those ranges, leaving the server's nodes inert, and `__tylixAdoptIsland` (`runtime/hydrate.js`) claims them when the island is seen (a mismatch renders it fresh, like the page; DevTools gets an `island` event). Ids are given out in the same order on both sides; a lazy component inside an island or inside `{{#await}}` content has none and goes with its parent; an island's `{{#await}}` blocks get ids `i<ID>:N` and stream as usual. Code splitting per lazy component was measured and not done: a compiled component is about 0.5 KB (the contract app's whole app file is 5.7 KB, 1.4 KB gzipped), so a second request would cost more than it saves. `contract/http` `ssr.lazy-island` (byte parity on all 5 targets). Chromium, a component 3000 px down: server HTML present, not live and `onMount` not run at load; after scrolling, adopted with the server's nodes kept and its button working; with client rendering the placeholder becomes the component on scroll. |

## T4: compiler output ✗

| Item | Size | Notes |
|---|---|---|
| Template cloning | M | Emit each block's static HTML once into a `<template>`, `cloneNode(true)` it, then walk to the dynamic nodes. What Solid and Svelte 5 do; far fewer DOM calls for large lists. |
| Constant folding | S | Expressions that cannot change (literals, constant props) get a plain assignment, not an effect. |
| Scoped CSS | M | A component's `style` is global today and leaks. Scope selectors with a per-component attribute; `:global()` as the escape hatch. |

## New features

| Feature | Size | Notes |
|---|---|---|
| `watch` section | S | `WATCH` is already a reserved keyword in `lexer/tokenTypes.js`, but the parser does not accept it. Run code when a value changes without writing an effect. |
| Transitions and animations | M | `transition:fade` for enter/leave, FLIP moves for keyed lists (needs T1's keyed `{{#each}}`, done). |
| Error boundaries | M | `{{#try}} … {{#catch err}}` around a subtree, so one broken component doesn't blank the page. |
| Context for a subtree | S | Capabilities are global singletons; tabs, forms and accordions need state shared with descendants only. |
| Typed forms from `@tylix/schema` | L | Client validation with the rules the Node, Rust and Go backends use, and 422 errors mapped to fields. |
| Virtual list | M | Render only the visible rows of a 10,000-row table (needs keyed `{{#each}}`, done). |
| Template snippets | S | Reusable fragments inside one file without making a component. |

## Order

1. T1 ✓.
2. T2 ✓.
3. T3 ✓.
4. T4 and the new features, as needs come up; `watch` and constant
   folding are small and can go any time.
