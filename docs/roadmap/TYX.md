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
component); template cloning (T4, done) cut the JS part of that by
7-12%, but most of it is reactivity, not DOM calls.

Open from T1:
- A `bench/client` regression gate in CI (compare against a stored
  baseline, fail on a large slowdown), with the HTTP gate from the perf
  review (item 15).
- `{{#await}}` and `{{@html}}` still clear and rebuild their range on every
  change; they could use the same owner model as `ifBlock`.
- Effects per binding: each `{{ }}` and attribute is its own effect with a
  closure, a deps array and a children array. Constant folding (T4, done)
  turned out to remove almost none: real templates read state. Fewer
  effects would need several bindings of a row sharing one effect.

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

## T4: compiler output ◐

Today every node is one `document.createElement`/`createTextNode` call
and every `{{ }}` is an `effect` wrapped in its own try/catch closure (see
any compiled component in `app.<hash>.js`). Each item below says how,
what it touches, and how it's checked. Hydration claims nodes by creation
number (`runtime/hydrate.js`), so anything that changes how nodes are
created has to keep that numbering the same on the server and in the
browser.

### Constant folding (S) ✓

Done 2026-12-11.

- An expression made only of literals and operators (`{{ 48 }}`,
  `{{ 'a' + 1 }}`, `disabled="{{ false }}"`, `class:on="{{ true }}"`) is
  worked out by the compiler and set once: no effect, no try/catch. A
  constant prop is passed as a value instead of a getter. Anything naming
  state, a template local or a global, or calling a function, is left
  alone; so is a constant that throws (the runtime logs it as before).
- Found while measuring: such expressions are rare. Across tylix-docs,
  the generator's scaffolds, the playground and the 571 icons, 8 of about
  1,200 template expressions are constants (6 `{{ true }}`). So folding
  saves next to nothing today; it is kept because it is cheap, and
  template cloning will use it to put constant attributes in the static
  HTML.
- The guard around every other expression now calls one runtime function
  for the error (`__tylixFail`) instead of repeating the
  `console.error("Tylix: error in …")` call and its message. A version
  with the try itself in a shared function was smaller still (app file
  -5.5%) but looked 3-7% slower on create/replace in the bench (one call
  site for every expression's closure, so V8 can't inline it); the try
  stays inline. tylix-docs: app file 258.5 → 253.1 KB (gzip 30.3 → 29.7
  KB), the 11 pages 781 → 770 KB, runtime +0.5 KB.
- Bench (old and new compiler alternated, 3 × 15 runs): no difference
  beyond the noise, which is ±10% run to run on this machine.
- Tests: `generateTemplate.test.js` (no effect for constants, class order,
  non-constants untouched, error message), `templateSyntax.test.js`
  (constant props reach a component); `contract/http` byte parity on all
  5 targets.

### Template cloning (L, was M) ✓

Done 2026-12-11.

- An element and what's below it compile to one
  `__tylixClone(document, html, size, picks)` (`runtime/reactive.js`):
  its static markup, parsed once per document into a `<template>` and
  cloned with `importNode`, then walked in document order to the nodes the
  render code needs (`picks`). Static and constant attributes are in the
  markup; text, effects, listeners and binds are set on the picked nodes.
  `codegen/staticMarkup.js` plans the markup, `compileCloned` in
  `codegen/generateTemplate.js` emits the code. A lone element with no
  attributes is still `createElement` (nothing to gain).
- What the HTML parser would rearrange stays out of the markup and is
  built and inserted as before ("holes"): a block element inside `<p>`
  (in any inline element), `<tr>` straight in `<table>`, `<td>` outside
  `<tr>`, anything but options in `<select>`, elements in `<option>`,
  `<a>` in `<a>`, `<form>` in `<form>`, `<li>` in `<li>`, headings in
  headings, HTML tags that leave `<svg>`, `<foreignObject>`, raw text
  elements (`<textarea>`, `<script>`, `<style>`, ...). So are blocks,
  components, `<slot>` and `{{@html}}`. `<pre>` gets the extra newline the
  parser drops.
- Text: a run of text and `{{ }}` is now one text node set by one effect
  (`Hi {{ name }}, {{ n }} left` was four nodes and two effects). Server
  HTML needs fewer `<!--$s-->` markers. A run that would touch another in
  the markup (only holes between them) is made by code.
- Hydration: the server DOM (`ssr/dom.js`) parses the markup with a
  strict parser for the compiler's own output and numbers a clone's nodes
  in document order; the browser, while adopting, takes the next `size`
  numbers from the claim table and checks them against the template
  (`__tylixClaimClone`), so the packed `order` table works unchanged.
- Checks:
  - `codegen/cloning.test.js`: 24 parser-sensitive templates build the
    same DOM cloned and not cloned (structure after merging text), also
    after updates; an SSR test (keyed `<tbody>` rows, `<select>` with
    `{{#each}}` options and `bind:value`, `<pre>`, text around blocks) is
    adopted with the server's nodes kept.
  - Every template the compiler emits for tylix-docs, the 571 icons and
    the contract app (734 strings) parses in Chromium's `<template>` to
    the same nodes as the server parser, with the planned node count. The
    browser also checks the count the first time it parses each template
    and throws if the parser read it differently.
  - Chromium: every contract SSR page adopted, every page rendered without
    server rendering, no console errors. `contract/http`: all 5 targets,
    byte parity.
- Results:
  - JS time to create 1,000 rows (click only, no layout): 17-20 → 15-17
    ms; with a component per row 27.3-27.5 → 24.1-25.6 ms.
  - `bench/client` (click + layout; old and new alternated, 3 × 15 runs):
    no difference beyond the noise. Layout of 1,000 table rows is most
    of the 74 ms, and the bench's vanilla page moves ±10% between runs.
  - tylix-docs: app file 253.1 → 218.5 KB (gzip 29.7 → 27.0 KB), the 11
    pages 770 → 637 KB; runtime +3.4 KB (+1 KB gzip).
  - Server render of a 200-row page: HTML 96.6 → 88.4 KB, time 3-4%
    slower at the median (the markup is parsed once per render: each
    render has its own context).
- Open: most of the remaining row cost is reactivity (an effect per
  binding, the row's own objects), not DOM calls.

### Scoped CSS (M)

- What: a component's `style` applies only to elements its own template
  creates; `:global(...)` opts out. Today it's global and leaks.
- How: a per-component attribute (`data-t-<hash of the file>`) on every
  element the template creates (free with cloning: it's in the HTML
  string), and each selector's last compound gets `[data-t-<hash>]`
  (`.card h2` → `.card h2[data-t-x]`), with a small selector rewriter in
  the compiler that walks `@media`/`@supports`/`@container` and leaves
  `@keyframes` alone. Slot content keeps the attribute of the file that
  wrote it, so a page styles what it passes in.
- Decided 2026-12-11: opt-in for now, `style scoped`, and the default
  from 3.0 (with `style global` to keep a style global then). Scoping by
  default in a 2.x release would quietly change how existing apps look
  wherever a component's style reaches into a child component or into
  markup passed to it, which nothing would flag. Opt-in now lets apps
  move file by file; 3.0's upgrade notes say to add `style global` where
  needed. Pages and layouts stay global either way.
- Check: compiler tests for the rewriter, a two-component page in
  `contract/http` (byte parity), tylix-docs looks the same.
- Done 2026-12-16 (opt-in):
  - `codegen/scopeStyle.js`: `scopeAttribute(source)` (`data-t-` + 8 hex
    of the file's sha256), `scopeTemplate` (a static attribute on every
    HTML element before codegen, so cloned and node-by-node templates
    both carry it; not on component tags, `<slot>` or `{{@html}}`
    content), `scopeCss` (a small scanner: selector lists, `:global()`
    whole or inside a compound, pseudo-elements, `@media`/`@supports`/
    `@container`/`@layer`/`@scope` walked, other at-rules copied, CSS
    nesting with `&` compounds left alone, strings/comments/brackets
    skipped).
  - The word after `style` is read in `findSectionBoundaries`
    (`styleMode` from `parsePageFile`/`parseComponentFile`); any other lone
    word there is an error. Pages, layouts, the loading page and
    components all honour `style scoped`; an empty style scopes nothing.
  - Found on the way: a component without `props` never set `__props`,
    so its `<slot />` dropped what the parent passed. Fixed in
    `generatePage.js`.
  - Checks: `codegen/scopeStyle.test.js` (rewriter, template with and
    without cloning, section line, a page + component in jsdom with
    computed colours), an SSR test (the browser adopts scoped nodes),
    `contract/http` case `ssr.scoped-style` (all 5 targets, byte parity),
    VS Code grammar test. tylix-docs uses no `style scoped`, so it is
    unchanged.
  - Cost: only for opted-in files, about 20 bytes of compiled template
    per element (` data-t-xxxxxxxx=\"\"` in the markup string) and 15
    in server-rendered HTML; nothing in the runtime.

## New features

### `watch` section (S)

```tyx
watch
  query(value, old) {
    this.results = await useApi(`/api/search?q=${value}`)
  }
  Auth.user {
    this.drafts = []
  }
```

- Runs when the named value changes, not on the first render; the handler
  is untracked and batched. A path (`filters.status`, `Auth.user`) or a
  `computed`.
- How: `WATCH` is already a token; the parser takes the section like
  `computed`, codegen emits one `effect` per entry that reads the path and
  calls the handler from the second run on, owned by the instance so
  `destroyInstance` stops it. Not run on the server (first paint only).
- Check: Parser tests, runtime tests (fires once per batch, not on mount,
  stops on destroy), the language server's section list.
- Done 2026-12-16:
  - Parser: `parseWatchEntry` (optional `async`, a dotted path,
    optional params, a body); `watch` is an ambiguous section keyword,
    so `watch: 1` and `watch(x) {}` still work as names.
  - Runtime: `watchOf(instance, read, handler, label)` in reactive.js, a
    detached effect kept in `instance.__watches`, compared with
    `Object.is`, handler run `untracked` inside `batch`, sync and async
    errors logged; `destroyInstance` disposes them. Effects flush in
    creation order, so a watch (made at mount) runs after the render
    effects: the handler sees the updated DOM. Several watches touched
    by one update run in the order they are written.
  - Codegen: the entries become `watchOf(...)` calls at the top of
    `__onMount` (one is emitted when there is no `onMount`). That gives
    browser only, after `needs`, after hydration, and nothing for a
    component removed before it mounted, with no new call sites. The
    path is read as `this.a?.b`; its first name must be a prop, state,
    computed or capability (compile error otherwise, a special message
    for actions).
  - Typecheck: each entry is an `async __watchN(params)` with
    `void this.<path>` (catches wrong nested names on typed state; the
    first name is covered by the compile check, as the class has an
    index signature). Language server: section lists, hover text,
    outline entries (kind Event), kept out of hover/definition lookups.
    Grammar + indent rules.
  - Not done: deep watching (an object's insides). Watch the inner path
    or `list.length` instead; documented.
  - Checks: `codegen/watch.test.js` (10: parser, runtime, generated
    class, compile errors, typecheck, a page + component in jsdom), an SSR
    test (no run on the server or during takeover, `needs` re-init
    included), a language-server test, a grammar test.

### Template snippets (S)

```tyx
{{#snippet row(user)}}
  <li>{{ user.name }} <small>{{ user.role }}</small></li>
{{/snippet}}

{{#each user in admins}}{{@render row(user)}}{{/each}}
```

- A local function that builds a fragment, scoped to the template (it sees
  the instance and its parameters). Same creation order on both sides, so
  hydration needs nothing.
- Check: templateSyntax tests, SSR test.
- Done 2026-12-16:
  - Parser: `Snippet { name, params (source text), children }` and
    `Render { name, args }` nodes; parameters are names or
    destructuring.
  - Codegen: `declareSnippets` at the start of every block
    (`generateTemplate` root, `compileChildrenIntoFragment` — branches,
    rows, slot content, snippet bodies — and a component's content, so
    all its slots see them), lifted through plain elements by
    `liftSnippets`. Each is `const __snippet_<name> = (document, __call)
    => …` declared before the block's nodes are built, so order and
    recursion don't matter. `snippetScopes` gives the compile-time
    "unknown snippet" check.
  - First version rebuilt the snippet when an argument changed (an
    `ifBlock` over the argument list): the SSR test showed the browser
    replacing kept rows, because `needs` re-runs and returns new
    objects for the same keys. Now a call works like a keyed row:
    `renderSnippet(effect, getArgs, build)` in reactive.js gives the
    snippet `__call.args`; parameters are `let`s re-read by
    `__call.sync()`, `effect` inside is `__call.effect`, and component
    props follow `__call.track()` (`followedRows`). No marker comments.
    Constant or no arguments: a plain call with a static `__call`.
  - Typecheck: a snippet is an `each` entry over its parameter pattern;
    arguments are checked. Language server: block completions, hover
    docs; grammar.
  - Checks: `codegen/snippets.test.js` (10), an SSR test (adopted nodes
    kept through the `needs` re-run, live argument, slot), grammar test.

### Context for a subtree (S-M)

```tyx
component Tabs
state
  active: "first"
provide
  tabs: this
```

```tyx
component Tab
inject
  tabs
template
  <button class="{{ tabs.active === name ? 'on' : '' }}" onclick="{{ tabs.active = name }}">
```

- Today components don't know their parent: `mount(document, props)`. The
  runtime keeps the instance that is rendering and gives each new instance
  a parent link; `inject` walks it up. The parent is whoever renders the
  component, so `<Tabs><Tab /></Tabs>` written in a page works: the slot
  is rendered by `Tabs`. Reactive for free (the value is reactive state).
- `inject` of something nobody provides is `undefined`, with a dev
  warning.
- Check: runtime tests incl. slots and `{{#each}}` rows, SSR + hydration.
- Done 2026-12-16:
  - Runtime (reactive.js): `renderingInstance`; every effect stores the
    one it was created under and restores it while it runs (so content an
    `{{#if}}`/`{{#each}}`/lazy block builds later knows its parent).
    `renderingAs(instance, build)` sets `instance.__parent` (the
    rendering instance, `null` at the top) and builds; component mount,
    page render and layout render are wrapped in it. `injectOf(instance,
    name, fallback, label)` walks `__parent` for `__provides(name)`,
    caches the reader per instance, warns once per component and name.
    Microbench: 20,000 effects re-run in ~12 ms either way (no cost from
    the extra save/restore).
  - `provide` entries parse like state (`name(Type): expr`) and become
    `__provides(name)` returning `() => expr`, read on every access, so
    a primitive (`theme: this.mode`) stays reactive. `inject` entries:
    `name`, `name(Type)`, `name: default`; getters calling `injectOf`.
    `provide`/`inject` are not lexer keywords: a section only when the
    word is alone on its line (or before `{`), so variables keep the
    names.
  - Page and layout are roots: the page renders before its layout is
    chosen (and a kept layout outlives pages), so a page doesn't inject
    from its layout. Capabilities cover app-wide values.
  - Typecheck: `inject` members typed, `provide` values checked as
    getter bodies. Language server: sections, hover, completion, outline.
    Grammar + indent.
  - Checks: `codegen/context.test.js` (parser, runtime, class, Tabs/Tab
    page in jsdom with rows and branches added later, a nested provider,
    a missing provider, typecheck), SSR test (server and browser agree,
    lazy island finds its provider), language-server and grammar tests.

### Error boundaries (M)

```tyx
{{#try}}
  <Chart data="{{ stats }}" />
{{#catch error}}
  <p>The chart failed: {{ error.message }}</p>
{{/try}}
```

- Catches what throws while the content is built (a component's state,
  constructor, `onMount`) and in effects it owns later; then disposes the
  content and shows the catch branch. Event handler errors are not caught
  (they don't break what's on screen). `{{ }}` errors are already caught
  per expression and stay that way.
- How: `tryBlock` in `runtime/reactive.js`; effects find the nearest
  boundary through the owner chain they already have (T1).
- SSR: a throw renders the catch branch on the server; the browser starts
  from the same branch (an id like `{{#await}}`'s), else a mismatch.
- Check: runtime tests, an SSR test, DevTools shows the error.
- Done 2026-12-16:
  - `tryBlock(start, end, renderTry, renderCatch, label)` in reactive.js.
    `currentBoundary` is captured per effect (like `renderingInstance`);
    an effect that throws calls `boundary.fail(err)` (createEffect's run
    got a `catch`), and a boundary that is gone or already failed passes
    the error to the one around it. A throw during the build is caught
    in place; what was built is disposed (`disposeOwned`: children and
    cleanups, the effect keeps its deps). Component mount captures
    `boundaryHere()` and its `needs`/onMount rejections go through
    `failTo(boundary, err, message)`. `retry` rebuilds.
  - SSR: ids `t0`, `t1`… (`i<ID>:t<n>` in islands, none in await
    content, which the browser renders fresh); pass 2 collects failures
    in `__tylixTryServer` → payload `failed: { id: { name, message } }`
    (no stack); the browser keeps them in `__tylixTryFailed` and, only
    while adopting, starts those blocks from the catch content. On the
    server a failed build gives its node numbers back
    (`document.__count`), so the nodes after it stay numbered like the
    browser's.
  - `__tylixReport({ type: 'error', where, message })`; the DevTools
    panel lists it as "caught error".
  - Microbench after the extra save/restore + catch: within noise (median
    ~12.6 ms for 20,000 effects, before and after).
  - Checks: `codegen/try.test.js` (build-time, later effect, onMount,
    retry, nested, rows, no catch, page in jsdom with a failing state
    initializer and onMount, handler errors not caught, typecheck), an
    SSR test (failed on the server, adopted with nodes kept before and
    after, nothing re-run, retry in the browser), grammar test.

### Transitions and animations (M)

```tyx
{{#if open}}
  <div transition:slide>…</div>
{{/if}}
{{#each item in items key item.id}}
  <li animate:flip transition:fade>…</li>
{{/each}}
```

- Built in: `fade`, `slide`, `scale`, with `transition:fade="{{ { duration: 150 } }}"`;
  `in:`/`out:` for one direction. Web Animations API (`el.animate`), no CSS
  to ship.
- How: `ifBlock` and `eachBlock` play the enter animation after inserting
  and wait for the leave animation before removing (the node stays out of
  the list's bookkeeping meanwhile). `animate:flip` measures rows before
  and after a keyed reorder. Not on the first paint or hydration, not for
  `prefers-reduced-motion`, ignored on the server.
- Check: runtime tests with a stub `animate`, Chromium check.
- Done 2026-12-16:
  - `__tylixTransition(el, kind, name, options)` registers with
    `transitionScope`, which ifBlock (per branch) and eachBlock (per row)
    set while building (`withTransitions`): local transitions. ifBlock
    keeps the leaving branch's nodes in its range (a `leaving` set) until
    `playOutros` resolves; eachBlock removes rows one by one once a row
    has a leave animation or flip (`animated`), never by emptying the
    range. Intros only after a block's first build. Built in: fade, fly,
    scale, slide (keyframes from computed style, played backwards to
    leave, `fill: forwards`). Skipped without `el.animate`, during
    hydration, with reduced motion, and in virtual lists.
  - `animate:flip`: rects of each row's flip elements before reconcile,
    played as a transform after. A leaving single-element row in a list
    with flips gets `position: absolute` where it stands (`fixPosition`).
  - Codegen: `transition:`/`in:`/`out:`/`animate:` go to code (not the
    cloned markup); unknown names, component tags, options without
    `{{ }}` and `animate:flip` whose nearest block isn't an `{{#each}}`
    (`blockKinds`) are compile errors.
  - Checks: `codegen/transitions.test.js` (11, stubbed `animate`,
    `matchMedia`, rects), SSR test (adopted with a transition on the
    page), a Chromium run (enter/leave, flips, leaving row taken out of
    the flow), grammar test.

### Virtual list (M)

```tyx
<div class="h-96 overflow-auto">
{{#each row in rows key row.id virtual 32}}
  <Row row="{{ row }}" />
{{/each}}
</div>
```

- Renders the rows in view (plus a few) inside a scrolling parent, with
  spacers above and below for the rest; fixed row height first, measured
  heights later. Reuses the keyed `eachBlock` on a slice of the list.
- SSR renders the first screenful. Find in page and screen readers only
  see rendered rows: say so in the docs.
- Check: bench case "10,000 rows, virtual"; runtime tests for the window.
- Done 2026-12-16:
  - `eachBlock(..., { virtual: () => size, spacer })`; `virtualWindow`
    makes two spacers at call time (same creation order on the server and
    in the browser, so hydration claims them), and the rows sit between
    them. The first window is ~1,000 px of rows + 5 (deterministic);
    after a frame it finds the nearest scrolling ancestor (overflow-y
    auto/scroll/overlay, else the page), and measures on scroll/resize
    (one rAF per frame). Rows keep absolute indexes (`offset`).
  - Parser: `virtual <expr>` after the list and any `key`; codegen picks
    the spacer tag from the parent element (`markEachParents`: `tr` in
    table sections, `li` in lists, else `div`). Typecheck: the height is
    a number.
  - Measured only fixed heights; measured heights stay a later step.
  - Bench (`bench/client/run.mjs`, Chromium 158): create 10,000 rows
    763 ms → 17.8 ms virtual (36 rows built); scrolling to the middle
    settles within the 2 frames the measurement waits.
  - Checks: `codegen/virtual.test.js` (6), the SSR test (a virtual table
    adopted, first screenful sent), Chromium run.

### Typed forms (L)

```tyx
form signup
  email: required, isEmail
  password: required, minLength(8)

template
  <input bind:value="{{ signup.email }}" />
  <p>{{ signup.errors.email }}</p>
  <button onclick="{{ signup.submit("/api/signup") }}" disabled="{{ !signup.valid }}">
```

- Rules by the names in `@tylix/shared/validation`, checked in the browser
  as the visitor types; `submit` posts with `useApi` and puts a 422's
  `errors` on the fields, so the server's messages show in the same place.
- `.tyx` can't import JS, so the rules are written in the form. Rust's
  `#[derive(Validate)]` and Go's tags already give the same messages
  (`contract/http`), so a form that matches them is consistent on every
  backend.
- Decided and done 2026-12-16: the rules can also be read from the route
  (`form signup from POST /api/signup`), each backend describing its
  schemas (below, "Done 2026-12-16: forms from the route").
- Check: validation runs from the runtime file (size cost to measure),
  compiler tests, a 422 case on all backends.
- Done 2026-12-16 (rules in the form; reading them from the route stays
  open, as above):
  - `form name` section (two words alone on a line; `form` stays a plain
    name elsewhere); fields `name(Type) = start: rule, rule` with rules
    on one line. `codegen/generateForms.js` turns rules into calls on the
    rule set (`__r.minLength(8)`, `required("msg")` →
    `withMessage`), checks names at compile time, and makes
    `this.__forms = { name: formOf(this, "name", fields) }` + a getter.
  - Runtime: `formOf` in reactive.js (values and status in reactive
    stores; `errors` getters run `validate()` per field so `confirmed`
    tracks the other field). The runtime file gains
    `var __tylixRules = (function () { rules.js + validate.js })()`
    read from `@tylix/shared` (new compiler dependency): 9.2 KB raw,
    2.7 KB gzipped on a 47 KB gzipped runtime file.
  - `bind:` on `x.field` (x not a loop variable) adds a focusout that
    calls `x.__touch("field")` when x has it: errors show after leaving
    the field or a submit attempt.
  - The 422 shape is the one contract/http's `http.validation.*` cases
    already pin on Node, Rust and Go; `codegen/forms.test.js` checks the
    browser gives those cases' messages for the same values.
  - Typecheck: `TylixForm<{ fields }>` in tylix-globals.d.ts; starting
    values checked against field types. Language server: section,
    hover, `signup.` completes fields and members, outline.
  - Checks: `codegen/forms.test.js` (12, incl. a page running the real
    runtime file in jsdom), SSR test, LS and grammar tests, Chromium run.

## Order

1. T1 ✓.
2. T2 ✓.
3. T3 ✓.
4. T4 ✓: constant folding, template cloning, scoped CSS (`style
   scoped`, opt-in; default in 3.0).
5. New features, smallest first: `watch` ✓, snippets ✓, context ✓, error
   boundaries ✓, transitions ✓, virtual list ✓, typed forms ✓.

## Proposed next (2026-12-16)

Checked against the compiler. Smallest first. Refs, actions, `{{#key}}`,
the `load` section, dynamic title and head, `load required`, persisted
state, portals, custom transitions and the `stream` / `every` load
options are done (2026-12-16, below); the rest are not started.

| Feature | Effort | What it gives |
| --- | --- | --- |
| ~~Element refs: `bind:this="{{ input }}"`~~ done | S | Focus a field, draw on a canvas, measure an element, hand a node to a chart or map library. Today a page has to query the DOM by id. |
| ~~Element actions: `use:tooltip="{{ text }}"`~~ done | S | Reusable behavior on an element (click outside, autofocus, autosize, tooltips): a function `(el, value) => cleanup`, re-run when the value changes. |
| ~~`{{#key expr}}…{{/key}}`~~ done | S | Rebuild the content when a value changes (restart a component, replay an intro transition) without a fake `{{#if}}`. |
| ~~Dynamic title and head~~ done | S | `title "{{ post.title }} · Blog"` and per-page `<meta>` that follow state, on the server too (link previews). `title` takes a fixed string today. |
| ~~Persisted state: `draft(string): "" persist`~~ done | S | State kept in localStorage/sessionStorage across reloads (drafts, filters, a sidebar), restored without a server/browser mismatch. |
| ~~Portals: `<Portal to="body">`~~ done | S | Modals, menus and toasts that escape `overflow: hidden` and stacking contexts, still owned (and removed) by their block. |
| ~~Custom transitions~~ done | S | A function returning keyframes (`transition:{{ pop }}`), and `crossfade` for an element moving between two lists. |
| ~~Measured row heights in virtual lists~~ done | M | `virtual` without a number: rows of different heights, measured as they render. |
| ~~Forms from the route: `form signup from POST /api/signup`~~ done | M | The open decision above: rules written once, in the API. Needs each backend to export its schemas at build time (Node validators, Rust `#[derive(Validate)]`, Go tags). |
| ~~A `load` section~~ done | M | Typed data per page from the API (`posts: GET /api/posts`), rendered on the server, with `loading` / `error` / `refresh()`, instead of `onMount` + `useApi` or a capability. |
| ~~`load` options: `required`, `stream`, `every 30s`~~ done | S–M | ~~`post: GET … required` answers the page with the load's status and error page (on the server too)~~; `stream` renders without waiting and streams the data like `{{#await}}`; `every 30s` polls while the page is visible. |
| ~~Component testing: `@tylix/compiler/testing`~~ done (as `@tylix/cli/testing`) | M | `render(Component, props)` in jsdom with `click`, `type`, `await settled()`, for app tests (`tylix test`). |
| ~~i18n~~ done | L | Message files per locale, `{{ t("posts.count", { n }) }}` with plurals, the locale from the request on the server. |

Done 2026-12-16: refs, actions and `{{#key}}`.
- `bind:this` goes through __tylixRef, and `use:` through __tylixUse, both in
  runtime/reactive.js. `{{#key}}` compiles to an ifBlock whose branch is the
  key's value.
- The checker types refs and actions with `TylixElement<tag>` (in
  tylix-globals.d.ts).
- Tests: codegen/refsActionsKey.test.js, plus an SSR adoption test.

Done 2026-12-16: dev error overlay with exact locations, frontend and backend.
- With `sourceMarkers: true` (renderPageDocument / renderSharedAssets, which
  `tylix dev` passes when not in production), generated code carries
  `/*@Unit:line*/` comments (codegen/sourceMarkers.js). Unit is the page,
  `layout`, `loading` or a component's registry name; lines are absolute
  .tyx file lines.
- `POST /__tylix/locate` (cli/src/server/devLocate.js) maps browser stack
  frames to files: for .tyx code, the nearest marker up to 20 lines above
  the frame in the served document or asset; for Vite modules, the source
  map.
- The overlay (cli/src/devOverlay.js) is a shadow-DOM panel that replaces
  the old inline one. runtime/reactive.js reports errors that are caught
  and logged (failTo, __tylixFail, watch); page.js reports onMount
  failures; useApi and @tylix/client hand it server debug payloads.
- Rust (tylix-http src/trace.rs) and Go (tylix/debugtrace.go) add
  `debug: {status, name, message, runtime, frames}` to a 500 when
  APP_DEBUG is on. The dev proxy (backends/compiled.js) completes it with
  buildBackendDebugPayload (core) and renders the debug page for browser
  requests. contract/http still matches byte for byte with APP_DEBUG off.
- Go places a returned error at its handler's entry unless the error has a
  `StackTrace()`; placing it on the `return` line would need a wrapper at
  every return.

Done 2026-12-16: the `load` section.
- `load` entries (Parser parseLoadEntry; `load` is a word section like
  `provide`, so `load()` stays a usable action name) compile to
  `loadOf(this, name, () => url, useApi)` in the constructor, a getter,
  `await loadsReady(this)` at the end of `__ready` (after needs and
  prefetch) and `loadsWatch(this)` at the top of `__onMount`
  (runtime/reactive.js).
- Server rendering: the first pass keeps each answer by URL
  (`loadAnswers`), the second pass and the browser start from it; the
  browser takes it from the answers the server sent
  (`__tylixTakeAnswer`, hydrate.js), once per URL, then shared, as on the
  server. Each entry gets its own copy of the data.
- The URL is watched with watchOf; stale answers are dropped (a sequence
  number) and the request before is aborted.
- Typed as `TylixLoad<T>`; language server sections, hover, outline and
  member completion; grammar. Starter post page and LatestPosts use it.
- Tests: codegen/load.test.js, an SSR adoption test.
- A 404 from a page's load answering the page with 404 is `required`
  (below).

Done 2026-12-16: dynamic title and head.
- `title "..."` with `{{ }}` parts and a `head` section (markup, before the
  template; parsePageFile cuts it out of the script and blanks it, so
  script lines stay). codegen/generateHead.js: titleFunction (guarded
  parts), checkHeadNodes (<meta>/<link> only, in if/each), headFunction
  (generateTemplate), staticHeadHtml, titleFallback.
- The document's head gets `<!--$h-->` + the head's fixed tags +
  `<!--/$h-->`, and the title's own text (else the last string in its
  `{{ }}`, else the page name). `__tylixMountHead` (runtime/page.js) sets
  the title in an effect and renders the tags into the region: on first
  load, after adoption and in the navigation commit; `__tylixLeave`
  clears them.
- Server: environment.js mounts the head after `#app` is serialized and
  returns `head: { title, html }`; renderOnServer's documentHead cuts the
  early part before `<title>` (adding preload hints for the held-back
  stylesheets), and `withHead` fills the title and region in the part
  sent with the page. Pages without the region stream as before
  (contract/http unchanged).
- The old `meta` section (key value pairs) is still parsed and unused.
- Tests: codegen/head.test.js, an SSR test, a navigation test.

Done 2026-12-16: `load ... required`.
- Parser: a trailing `required` word on a load line. generatePage passes
  it to loadOf; `loadFailure(instance)` (reactive.js) gives the first
  required entry that answered 400-599.
- The page def gets `required: true`, and its page script starts with
  `HOLD_HEAD` (generateHead.js), so renderOnServer sends no part before
  the render. environment.js throws a quiet error with `status` and
  `statusMessage`; renderOnServer returns `{rendered: false, status,
  message}`, which pageSsr turns into an HttpError and the worker sends
  as `failed.status`/`failed.message`. Rust (RenderOutcome::Abort) and
  Go (renderOutcome.abort) answer with the app's error page through
  their abort path.
- Browser (`__tylixRequiredFailed`, page.js): 404/410 call notFound();
  during a navigation any other error reloads the address; on a first
  load without server rendering the page renders with `.error`.
- A component's `required` is a compile error (compileNativeComponent).
- Tests: codegen/load.test.js, an SSR test, contract/http
  `ssr.load-required-missing` and `ssr.load-required-ok`.

Done 2026-12-16: persisted state.
- Parser: `persist` / `persist session` after a state value, on its line
  (parseStateEntry('state'); provide and capability state reject it).
- generatePage emits `persistOf(this, unit, [[name, kind]])` in the
  constructor, before loads, and `persistWatch(this)` in `__onMount`
  after `loadsWatch` and before `watch` entries. `unit` is the declared
  name (a component's class name is `__C0_Name`), passed as
  generatePage's 4th argument.
- persistOf (reactive.js) reads the saved values back at once, unless
  the page is being adopted (`__tylixPersistLater`, set around the
  page's create() in __tylixShowServerPage) or a component is built
  during adoption (`__tylixHydration`): then at mount. Saving is a
  watchOf on `JSON.stringify(field)`, so deep changes count and reading
  back writes nothing. Nothing runs on the server.
- Tests: codegen/persist.test.js, an SSR adoption test.

Done 2026-12-16: portals.
- `<Portal to="...">` compiles (compilePortal in generateTemplate.js) to a
  `<!--portal-->` anchor and `portalBlock(effect, anchor, () => to,
  render, label)`. The content is built where the tag is (so ownership,
  context, scoped attributes and transitions are the block's), then
  appended to the target; a target not in the document yet (in the
  page being built) is looked up again in a microtask, then warned
  about.
- On dispose, the nodes are removed after a microtask, once any
  animation the enclosing block started on them (getAnimations) ends.
- Server: portalBlock does nothing, so only the anchor is rendered and
  adoption claims it; in the browser the content is built with
  hydration paused (new nodes), like {{#await}}.
- A component named Portal is a compile error.
- Tests: codegen/portal.test.js, an SSR adoption test.

Done 2026-12-16: custom transitions.
- generateTemplate compileTransition: a name that isn't fade/fly/scale/
  slide (a dotted identifier) is passed as `() => fn` to
  __tylixTransition; playCustom (reactive.js) calls fn(el, {...options,
  direction}) and plays what it returns (keyframes hidden -> shown,
  reversed on out; or {keyframes, duration, delay, easing}; or a promise
  of either, given back as { finished }).
- `crossfade(defaults)` (runtime global, declared in tylix-globals.d.ts,
  passed to compileComponent's helpers) returns [send, receive]; sides
  queue by `key` and settle in a microtask: partners get FLIP keyframes
  (translate + scale from the other's rect, transform-origin 0 0) with a
  duration from the distance; the rest a fade or `fallback`.
- The checker calls __tylixCheckTransition(fn, element, options), so an
  action's options are typed (helpers are reached as `any`, as before).
- Tests: codegen/transitions.test.js.

Done 2026-12-16: `load` `stream` and `every`.
- Parser: options in any order after the URL (`required`, `stream`,
  `every DURATION` >= 1s; required + stream is an error); loadOf gets
  an options object.
- stream: never filled from a known answer at construction (server and
  browser render it loading); __ready doesn't wait for it. On the server
  the pass-2 constructor starts it (awaits.pass is now set before the
  pass-2 create()) and registers it with the await host; when it answers,
  `$load` marks a piece dirty, and piece() sends its answer in `loads`
  with no blocks (renderOnServer no longer drops such pieces). The
  browser starts it in __ready after adoption, served from those answers.
- every: pollLoad (setInterval + visibilitychange, kept with
  keepMountCleanup), skipping hidden tabs, loads in flight and loads in
  the last 90% of the interval.
- Tests: codegen/load.test.js, an SSR test, contract/http
  `ssr.load-stream` (5 targets parity).

Done 2026-12-16: forms from the route.
- Description: a route's optional `validation`, `[{ field, rules: [{
  rule, value?, flags?, message? }] }]` (contract/describe/schema.json).
  Node: `validated(schema)` (@tylix/core) marks its middleware with the
  schema (Symbol.for('tylix.validation')); routeRecorder describes it with
  `describeRules` (@tylix/shared/validation; rules record ruleValue and
  ruleMessage, unique is serverOnly). Rust: `Valid<T>`'s ApiArg sets
  Signature.validation from `validate::describe_rules(&T::rules())`. Go:
  handleJSON keeps the schema, Describe prints `validate.Describe`.
  Leading `(?i)`/`s`/`m` become flags. The subsystems fixtures now take
  `Valid<Named>` / PostJSON with the same rules; golden/subsystems.json
  carries them, and a shared test compares Node's describeRules with it.
- CLI: writeRouteClient writes app/types/api.rules.json (`{ version,
  routes: { "METHOD /pattern": validation } }`, native frontends only;
  `rulesOnly` when typedRoutes is off). routeRules.js `withRouteRules`
  puts a `routeRules` getter on the compiler options (re-read by mtime),
  used by pageRenderSettings (dev, bundle and its fingerprint) and
  `tylix check`. `tylix build` refreshes the file first when a .tyx has
  `form … from` (routesApp: Node app, or the compiled backend's release
  build). The language server reads the file too.
- Compiler: Parser `form x from METHOD /path` (bare or quoted path);
  parser/formRoutes.js expands the route's rules into ordinary FormField
  nodes (types from rules, `_confirmation` fields, written lines merged),
  so codegen and the checker are unchanged. `formOf` takes the route;
  `submit()` / `submit({ params })` fill `:id` / `{id}`. TylixRouteForm
  types that. Compile cache keys name the rules by id.
- Checks: compiler/cli/core/shared tests, cargo and go tests, describe,
  subsystems and http contracts, the frontends e2e, and a real Chromium
  run of a Node app (client messages, the confirmation check, submit()
  to the route, dev picking up a changed rule).

Done 2026-12-16: measured row heights.
- parseTemplate: `virtual` with nothing after it sets `measured: true`
  (it used to be an error); codegen passes `virtual: "measure"`.
- virtualWindow (reactive.js): heights by key (keyOf of the whole list,
  else the index) in a Map; offsets in a Float64Array rebuilt when the
  list or a height changes (not when only the window moved); rows not
  measured count as the average (40 before any). A row's height is from
  its first element's top to the next row's (or the bottom spacer), so
  margins count. Measured after each render (rendered()) and on scroll,
  resize and ResizeObserver; 0 px and lists not laid out are skipped.
  When heights above the view change, the first visible row is held in
  place (hold/restore; idempotent with the browser's scroll anchoring).
  The first build guesses 40 px a row on server and browser alike (30
  rows), so adoption is unchanged. Fixed `virtual 32` is unchanged.
- Checks: codegen/virtual.test.js (a fake layout for jsdom), an SSR
  adoption test, and real Chromium: 2,000 wrapped messages, jumps to
  5k-120k px, the bottom row reached, 40 upward steps through guessed
  rows with no jump and no gap, a list hidden at first measured once
  shown.

Done 2026-12-16: component testing.
- `render()` lives in `@tylix/cli/testing` (cli/src/testing/render.js),
  not `@tylix/compiler/testing`: it needs the app's layout (components,
  capabilities, useApi helpers, tylix.config, route rules), which the CLI
  already reads, and the CLI already hosts createTestClient. jsdom is a
  CLI dependency. No `tylix test`: apps run `node --test` / their runner.
- A component is wrapped in a generated page (`page TylixTest`) whose
  state is `window.__tylixTestProps`; setProps() replaces that state. Pages
  go through assemblePage. The document is renderPageDocument's, inline,
  without loading screen or bar.
- In jsdom: fetch is answered by the test's routes ("METHOD /path/:p"),
  else 404 and `unanswered`; a pending counter and timer ticks make
  settled(). navigateTo() checks `window.__tylixTestNavigate`
  (runtime/page.js) and unhandled link clicks are recorded. matchMedia and
  scroll APIs are stubbed. Instances come from the devtools hook.
- create-tylix writes tests/components.test for Node-backend native apps.
- Checks: cli/src/testing/render.test.js (9 cases), the generated test in a
  scratch app, create-tylix tests.

Done 2026-12-16: i18n.
- runtime/i18n.js: `t`, `setLocale`, `getLocale` are attached to instances
  like the permission helpers (never over an own member) and are bare
  globals in scripts (tylix-globals.d.ts). The locale is picked lazily: the
  SSR payload's (hydrate.js hands it over with __tylixI18nAdopt before it
  clears the payload), the tylix_locale cookie, navigator.languages (exact,
  then same language), the default. setLocale triggers one reactive holder
  every t() tracks, so the switch is one update.
- Messages are flattened by the CLI (cli/src/server/i18n.js, mtime-cached)
  and set up with `__tylixI18nSetup(json)` at the top of the shared app
  asset (or inline). pageRenderSettings exposes them as an `i18n` getter,
  so dev follows edits and the bundle fingerprint includes them.
- SSR: renderOnServer takes the whole Accept-Language (q-sorted into
  navigator.languages) and `locale` (the cookie, `^[A-Za-z0-9-]{1,35}$`),
  sets document.cookie in the environment, and writes the locale used into
  the payload. Node passes them from pageSsr; Rust and Go read the cookie
  and send `locale` in the render message (contract/pages/render.md).
  `<html lang>`: documents list the locales on <html> (withLocales in
  renderPageDocument); renderOnServer picks the locale from them before
  the head streams, rewrites only the emitted head (resume offsets still
  index the original document) and passes it to the render as
  window.__TYLIX_RENDER_LOCALE__, which the runtime's pick reads first.
- tylix check: literal t("key") calls against the default locale (errors),
  file errors, and gaps per locale (warnings).
- Checks: compiler runtime/i18n.test.js (jsdom and SSR adoption), cli
  i18n/check/pageSsr tests (bundle and compiled), Rust and Go cookie tests,
  the HTTP contract's ssr.i18n-language/ssr.i18n-cookie on all 5 targets,
  and Chromium under tylix dev (switch without reload, cookie, lang, a
  message edit reloading the page).

Left (2026-12-16): none from this table.
