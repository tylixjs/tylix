# RFC 0003: Hosted frontends on every backend

- Status: draft (proposed 2026-12-04).
- Builds on: RFC 0001 (Rust), RFC 0002 (Go and Java).
- Closes the gap in RFC 0001's status notes: "Hosted frontends (React,
  Vue, Svelte, Angular) need the Node backend."

## Summary

Every frontend a Tylix app can choose works with every backend it can
choose. Today that is true for one row of this table:

| Frontend ↓ / Backend → | Node | Rust | Go | Java |
|---|---|---|---|---|
| Native `.tyx` pages | yes | yes (page bundle) | G1 | J1 |
| React | yes | no | no | no |
| Vue | yes | no | no | no |
| Svelte | yes | no | no | no |
| Angular | yes | no | no | no |

The goal is every cell "yes", proven by the same e2e checks
(`e2e/frontends.mjs`) on each backend, with no change to the frontend's
code when the backend changes.

## What Node does for a hosted frontend today

From `packages/cli/src/frontend/frontendHost.js` and `session.js`:

1. **Serves the build.** `dist/client/` (Vite output; `/assets/*` is
   fingerprinted and cached for good) and falls back to `index.html` for
   browser navigations no route or file answered.
2. **Injects the session.** If the access-token cookie is valid, it calls
   `/api/me` in-process and puts the result in the page as
   `window.__TYLIX_SESSION__`, so the app knows who is signed in on first
   paint. No valid token means "maybe signed out": nothing is injected and
   the client checks (and refreshes) itself.
3. **Protects pages.** A guest asking for a path matching
   `frontend.protected` (`/x`, `/x/*`, `/x/**`) is redirected to the login
   page with `?next=` before any HTML is sent.
4. **Renders errors.** Browser navigations that end in 4xx/5xx get the
   app's own error page (`app/views/pages/errors/<status>`, then
   `4xx`/`5xx`) with `window.__TYLIX_ERROR__`.
5. **Server-renders (SSR, `frontend.ssr: true`).** Calls the frontend's
   `entry-server` `render({ url, session, load, error })`, honours its
   redirect and status, puts its markup at `<!--ssr-outlet-->`, and embeds
   what `load` fetched as `window.__TYLIX_DATA__` (with
   `window.__TYLIX_SSR__=true`) so hydration doesn't fetch it again. A
   render that throws falls back to the client-rendered shell.
6. **Extras.** Loading screen, `window.__TYLIX_CHANNELS_PORT__`, PWA files,
   the dev error overlay.

Items 1-4 and 6 are plain HTTP and auth work every backend already knows
how to do. Only item 5 needs JavaScript at runtime. That split drives the
plan: everything but SSR moves into each backend natively; SSR stays in
JavaScript, in a small render worker the backend talks to.

## Design

### F0: the document contract

Write down what Node does as `contract/frontend/README.md`, as
`contract/pages/README.md` did for `.tyx` pages:

- The shell: `dist/client/index.html`, where each head script goes, and
  the escaping (`serializeForScript`: `<`, `>`, `&`, U+2028, U+2029 as
  `\uXXXX`).
- Each injected global and when it is present: `__TYLIX_SESSION__`,
  `__TYLIX_SSR__`, `__TYLIX_DATA__`, `__TYLIX_ERROR__`,
  `__TYLIX_CHANNELS_PORT__`.
- `frontend.protected` matching (the three pattern forms, trailing
  slashes) and the redirect (`<login>?next=<encoded url>`, status).
- Which requests are "browser navigations" (method, `Accept`,
  `Sec-Fetch-Mode`, the service-worker case fixed in 2.4.3).
- Cache headers for `/assets/*` and for the document itself.
- The error-page lookup and the error object's fields.

And a runner, `contract/frontend/run.mjs`, built like `contract/http`: one
fixture app per framework (built once with `vite build`), every case run
against Node as the reference and against each other backend, comparing
status, headers and body after normalizing tokens and request ids.

### F1: a build manifest so no backend reads `tylix.config.ts`

`tylix build` writes `.tylix/frontend/manifest.json` next to the page
bundle:

```json
{
  "version": 1,
  "driver": "react",
  "shell": "index.html",
  "outlet": 1834,
  "head": 412,
  "protected": ["/dashboard/**", "/settings"],
  "login": "/login",
  "ssr": true,
  "loadingScreen": true,
  "errors": { "404": "errors/404", "4xx": "errors/4xx", "5xx": "errors/5xx" }
}
```

As with page slots, the outlet and head positions are byte offsets, never
found by searching. The Rust, Go and Java build steps pack `dist/client`
and this manifest into the binary or jar with the page bundle.

### F2: client-rendered frontends, natively (SSR off)

Each backend serves the document itself, with items 1-4 and 6 above:

- Rust: wire the existing `App::document(DocumentFn)` hook in
  `tylix-http` to the manifest. It already routes "browser navigations no
  route, page or file answered" and error statuses to it.
- Go and Java: the same hook, added in G1/J1 so the router is built with it.
- The session comes from the backend's own `/api/me` handler, called
  in-process with the request's cookies (as Node's
  `createInProcessRequest` does), so permissions and `access` are
  identical.

With SSR off there is no JavaScript on the server at all: Rust and Go
stay one binary.

### F3: server rendering through a render worker

React, Vue, Svelte and Angular render on the server with their own
JavaScript code, so SSR needs a JavaScript runtime. Rather than embed one,
each backend talks to a **render worker**: `tylix render:serve`, a small
Node process that loads `dist/server/entry-server.js` and nothing else
(no router, no database, no auth).

```
browser ──► backend (Rust/Go/Java) ──render──► render worker (Node)
                ▲                                     │
                └────────── load(/api/...) ◄──────────┘
```

> **As built (2026-12-09):** the worker is a child process of the backend
> spoken to over stdin/stdout with the D1 documents worker's
> length-prefixed frames, not a Unix socket, and there is no
> `tylix render:serve`. The messages below kept their shape; the exact
> protocol is `contract/frontend/render.md`.

The protocol (`contract/frontend/render.md`), JSON lines over a Unix
socket (localhost TCP on platforms without one):

```jsonc
// backend → worker
{ "id": 7, "url": "/posts/3", "session": { "user": { ... } } | null, "error": null }
// worker → backend: a data request made by the page's load()
{ "id": 7, "load": { "seq": 1, "method": "GET", "url": "/api/posts/3" } }
// backend → worker: answered in-process with the original request's cookies
{ "id": 7, "loaded": { "seq": 1, "status": 200, "data": { ... } } }
// worker → backend: the result
{ "id": 7, "status": 200, "redirect": null, "html": "...", "head": "...", "data": { ... } }
```

- `load` always goes back to the backend, so data access, auth and
  permissions run in one place (Rust/Go/Java), never in the worker.
- The worker never sees cookies or tokens, only the session object the
  page would also see in `__TYLIX_SESSION__`.
- Timeout (default 2 s), a crash or a missing worker gives the
  client-rendered page, as a render that throws does in Node today. The
  page still works, just without server-rendered markup.
- The backend starts and supervises the worker (`TYLIX_RENDER_WORKERS`,
  default 1 per 2 CPUs); in production it runs as a child process, so
  systemd still sees one service.

#### SSR in detail

What a render request goes through, step by step, on any backend. Steps
1-3 and 7-9 are the backend's own code (shared with F2); only 4-6 involve
the worker.

1. **Is it a document?** Only browser navigations (F0's rule) are
   rendered. API calls, `/assets/*`, `public/` files and service-worker
   fetches are not.
2. **Session.** The backend verifies the access-token cookie and runs its
   own `/api/me` in-process. Valid → `session = { user }`. Invalid or
   expired → `session = null`. The worker never refreshes tokens: the
   refresh cookie is scoped to `/api/auth` and never reaches a page request,
   so the client refreshes after hydration, as it does on Node today.
3. **Protected?** A guest on a `frontend.protected` path gets the login
   redirect here, before any render.
4. **Render.** The worker calls the adapter's `render({ url, session,
   load, error })` from `dist/server/entry-server.js`. Nothing else from
   the app runs in the worker.
5. **`load(url)`.** Today it is a GET to the app's API (`internalFetch`)
   with the original request's cookies. Over the protocol, the backend
   answers each `load` in-process through its normal router and
   middleware, so auth, permissions, rate limits and validation apply
   exactly as for a browser call. Rules:
   - only `GET` and only same-app `/api/*` URLs (anything else is refused
     with an error the page sees, not fetched);
   - a `Set-Cookie` from a `load` response is dropped (a render must not
     change the session);
   - at most 32 `load` calls and 2 s in total per render, both settable.
6. **Result.** The worker returns `{ status, redirect, html, head, data }`:
   - `redirect` → the backend answers 302 (never for an error page:
     the client renders it from the embedded error, as Node does);
   - `html` replaces `<!--ssr-outlet-->` at the manifest offset;
   - `head` (Svelte's `<svelte:head>`, Angular component styles) goes
     before `</head>`;
   - `data` (everything `load` returned) becomes `__TYLIX_DATA__`, plus
     `__TYLIX_SSR__=true`, so hydration reuses it instead of refetching;
   - `status` is used unless the request is an error render, where the
     error's status wins.
7. **Fallback.** Worker missing, crashed, timed out or threw → the
   client-rendered shell with the loading screen (Angular's
   `ssrFallback: <app-root></app-root>`), status unchanged. In dev the SSR
   error overlay is injected (`injectSsrErrorOverlay`); in production it is
   logged with the request id.
8. **Inject.** Session, error, channels port and PWA tags go in through the
   same code as F2.
9. **Headers.** The document gets the HTTP contract's security headers and
   CSP like any page. Rendered documents are `Cache-Control: no-store`
   because they can contain user data.

Worker operations:

- **Pool.** N worker processes, each handling several renders at once
  (renders are async; most time is spent waiting on `load`). The backend
  load-balances by open-render count and restarts a worker that exits or
  stops answering a ping.
- **Memory.** A worker is recycled after `TYLIX_RENDER_MAX_RENDERS`
  (default 10 000) renders or above `TYLIX_RENDER_MAX_RSS`, to contain leaks
  in app code. Recycling drains in-flight renders first.
- **Readiness.** `/ready` reports "degraded" (still 200) while no worker is
  up, because pages still work client-rendered. `/metrics` gets
  `tylix_ssr_renders_total{result="ok|fallback|redirect"}` and a render
  duration histogram.
- **Versioning.** The first message on a connection is `{ "hello": 1,
  "build": "<bundle hash>" }`; a worker built from a different `dist/server`
  than the bundle the backend embeds is refused, so a half-finished deploy
  can't pair old markup with new client code (the same class of bug as
  the stale-CSS one fixed in 2.1.2).
- **Security.** The worker listens only on a Unix socket owned by the
  app's user (mode 600), gets no `.env` secrets (only `NODE_ENV` and
  `PUBLIC_*` values), and has no database connection.

Not in v1, recorded so they aren't forgotten:

- **Streaming SSR** (`renderToPipeableStream`, Vue/Svelte streaming). Node
  doesn't stream either today; when it does, the protocol gets chunked
  `html` messages, and the backend flushes `<head>` first.
- **Render caching** for public pages (`session = null`) keyed by URL and
  build hash.
- **Static pre-rendering** of public routes at build time, which needs no
  worker at runtime (`tylix export` already does it for native pages).

Rejected for v1: embedding a JavaScript engine (QuickJS via `rquickjs`,
`goja`, GraalJS). Each lacks parts of what React 19, Vue, Svelte and
Angular SSR use (streams, `TextEncoder`, `AsyncLocalStorage`, Zone.js), so
every framework upgrade would risk breaking SSR on one backend only.
Revisit if one of them reaches full Node API coverage.

### F4: development

`tylix dev` already runs Vite and the frontend host in Node and proxies
the API to a Rust binary. With a hosted frontend on a non-Node backend:

- The frontend host stays in Node (Vite HMR needs it), but its session
  lookup and SSR `load` call the backend over HTTP with the browser's
  cookies instead of `createInProcessRequest`.
- `frontend.protected` and error pages keep working in Node during dev;
  F0's contract keeps them identical to production.
- A backend compile error shows in the same overlay `.tyx` pages use
  (already done for Rust in R5).

> **As built (2026-12-09):** the frontend host's session and SSR `load`
> still run in-process through Node's router, whose routes for the
> backend forward to the binary over HTTP with the request's headers
> (cookies included): the same calls the RFC describes, without a second
> client. For a page request to a backend route outside `/api/` the
> binary is asked for JSON and an error status is raised in Node as the
> `HttpError` `abort()` throws, so Node renders the error document; `/api/`
> routes keep answering browsers themselves (the email verification page,
> OAuth redirects).
> Routes added to `server/` after startup are matched against the latest
> build's description. A rebuild reloads hosted tabs through Vite's
> socket and the compile-error page through `/__tylix/hmr`. Proof:
> `e2e/frontends.mjs --backend rust|go` runs the dev phase (parity,
> hot reload with a compile error, error pages) as well as production.

### F5: scaffolding

`create-tylix` offers every frontend with every backend
(`--frontend react --backend go`). The frontend's files don't change; the
backend's `server/` is the same as with `.tyx` pages, plus the document
hook in `main`.

> **As built (2026-12-09):** no document hook was needed in `main`: the
> pack `tylix build` makes already carries `dist/client` and
> `.tylix/frontend`, and `App.pack` / `tylix.New().Pack` load the frontend
> from it (F2). The one change to the frontend side is that `pruneNodeApi`
> keeps `app/validators/AuthValidator`, which the starters' auth pages
> import. Proof: `e2e/frontends.mjs --backend rust|go` now scaffolds with
> `create-tylix --backend` and runs every hosted frontend in dev and
> production.

### Commands

What changes in the CLI for a hosted frontend on a non-Node backend:

| Command | Change |
|---|---|
| `tylix build` | Today it stops with "a hosted frontend needs the Node backend" when `backend: 'rust'`. It will run `vite build` (client, plus server when `ssr: true`), write `.tylix/frontend/`, then the backend build, which packs `dist/client` and the manifest into the binary or jar |
| `tylix start` | Starts the binary; when `ssr: true` the binary spawns the render workers from `dist/server` (Node must be on the server, and `doctor` checks it) |
| `tylix dev` | Vite + frontend host in Node as today; session and `load` go to the backend over HTTP (F4) |
| `tylix render:serve` (new) | Runs one render worker by hand on a socket, for debugging and for deploy setups that supervise it separately (`--socket`, `--workers`) |
| `tylix doctor` | Checks the manifest matches `dist/`, the worker starts, and its build hash matches the binary's |
| `tylix export` | Unchanged: static hosts get client-rendered documents and no session injection |
| `deploy:init` | Templates with the binary, plus Node in the image only when `ssr: true` |
| `make:page` (hosted) | Unchanged; frontend files don't depend on the backend |

### More than documents

Frontend features that touch the server, and how each crosses backends:

- **Typed client** (`app/views/api.generated.ts`, or `.js` + `.d.ts`):
  generated from `TYLIX_DESCRIBE` the same way `app/types/api.d.ts` is for
  `.tyx` pages (RFC 0002 B0). Today the Rust build skips it because
  hosted frontends are refused; F1 turns it on, so `useApi` in React, Vue,
  Svelte and Angular is typed on any backend.
- **Permissions on the client** (`@tylix/permissions/react` etc.): read
  `access` from `/api/me`, which every backend returns in the same shape
  (`contract/auth`). Nothing to build.
- **Channels** (`__TYLIX_CHANNELS_PORT__`): the backend injects the port of
  its own channel server (`channels:work` or in-process).
- **PWA** (`@tylix/pwa`): the worker script and manifest come from the build;
  each backend serves them with the headers Node's `server/pwa.js` sets
  (`Service-Worker-Allowed` among them), checked by `contract/frontend`.
- **Error boundary and error pages**: `__TYLIX_ERROR__` plus the
  `app/views/pages/errors` lookup, identical on every backend (F0).
- **Maintenance mode**: the backend's status page answers navigations; open
  tabs follow it the same way (2.4.1).

## Plan

Rust goes first: it needs no new language, its document hook exists, and
it unblocks hosted-frontend users who want Rust now. Go and Java take the
same steps inside their own tracks (RFC 0002).

| Step | Delivers | Proof |
|---|---|---|
| F0 | `contract/frontend` README + runner, Node as reference, fixtures for all four frameworks | runner green on Node |
| F1 | `.tylix/frontend/manifest.json` from `tylix build` | Node's `tylix start` reads it instead of `tylix.config` and the e2e matrix is unchanged |
| F2-rust | Client-rendered hosted frontends on Rust | `contract/frontend --only node,rust` (SSR-off cases); `e2e/frontends.mjs --backend rust --no-ssr` |
| F3 | `tylix render:serve` + the render protocol; Rust as first client | SSR cases of `contract/frontend` on Rust; worker-down fallback case |
| F4 | `tylix dev` with hosted frontend + Rust | `e2e/frontends.mjs --backend rust` (dev: parity, hot reload, error pages) |
| F5 | `create-tylix` frontend x backend combinations | scaffold-and-run test per combination |
| F2/F3-go | Hosted frontends on Go (part of G3 / G6) | `contract/frontend --only node,go`; e2e matrix on Go |
| F2/F3-java | Hosted frontends on Java (part of J3 / J6) | `contract/frontend --only node,java`; e2e matrix on Java |
| F6 | Deployer: hosted-frontend site types per backend (binary + render worker under one unit) | deploy + roll back a React-on-Rust app |

Effort (ROADMAP scale): F0-F1 M, F2 S per backend, F3 L (once), F4 M, F5 S,
F6 M.

### CI cost

Five frontends times four backends is 20 combinations, and the current
matrix takes ~25 minutes for five. Run on every change: native + React on
every backend, plus all frontends on Node. Run nightly: the full 20.

## Risks

- **Two processes for SSR.** Mitigation: SSR is opt-in, the client-rendered
  fallback is automatic, and the worker is supervised by the backend so
  deployments still manage one service.
- **Render latency.** One socket round trip per page plus one per `load`.
  Measure in F3 against Node's in-process SSR; batch `load` calls made in
  the same tick if it matters.
- **Framework SSR APIs change.** The worker only calls each adapter's
  existing `entry-server`, so a framework upgrade touches `@tylix/react`
  (etc.) once, for every backend.
