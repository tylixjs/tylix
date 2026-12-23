# Server rendering on Rust and Go: the render worker protocol, version 1

A hosted frontend with `frontend.ssr: true` renders its pages with its own
JavaScript (`dist/server/entry-server.js`). Node runs it in-process. The
Rust and Go backends start a **render worker** for it, a Node process that
loads the server entry and nothing else from the app
(rfcs/0003-hosted-frontends-on-every-backend.md, step F3). Everything else
in the document (session, `frontend.protected`, error documents, the
injected scripts) is the backend's own work, as in `README.md`.

The worker is `@tylix/cli`'s `src/frontend/renderWorker.js`. It runs the
same render step as Node's frontend host (`src/frontend/serverRender.js`),
so a page renders the same on every backend.

## Transport

The backend starts the worker as a child process and talks to it over
stdin and stdout, as it does with the documents worker (D1): no port, no
socket file, nothing to deploy separately, and nothing starts when an app
never renders a page. (The RFC's first draft had a Unix socket and
`tylix render:serve`; the D1 decision of 2026-12-09 replaced both.)

```
node <renderWorker.js> <app>/dist/server/entry-server.js
```

The worker's working folder is the app folder. It inherits the backend's
stderr (render code's `console.log` ends up there; stdout is the protocol)
and, of its environment, only what isn't secret: `PATH`, `HOME`, `TZ`,
`LANG`, `LC_*`, the temporary folder, `NODE_ENV`, `PUBLIC_*` and `VITE_*`.
Both paths are the real ones, with links resolved. Node's permission flags
come before them ("Permissions" below).

Every message, both ways, is two length-prefixed parts:

```
u32 big-endian length, a JSON header (UTF-8)
u32 big-endian length, a body (bytes; empty except for `loaded`)
```

A malformed frame ends the worker (exit 1). Closing its stdin ends it
(exit 0).

## Messages

The worker speaks first, before reading anything:

```jsonc
{ "ready": true, "version": 1, "build": "<serverBuild>", "ping": true }   // loaded
{ "ready": false, "error": "..." }                                         // then exit 1
```

`ping: true` says the worker answers pings (below). A backend doesn't
ping a worker whose hello lacks it (an older `@tylix/cli`), and recycles
it by render count only.

`build` is the SHA-256 (hex) of every file under the entry's folder
(`dist/server`): each file's path relative to it with `/` separators, a NUL
byte, its bytes, a NUL byte, in sorted path order. `tylix build` writes
the same digest to `.tylix/frontend/manifest.json` as `serverBuild`. A
backend uses a worker only when the two match, so a half-finished deploy
can't pair old markup with new client code. Another `version` is refused
the same way.

Renders run concurrently; each has an `id` the backend picks, and every
message about a render carries it.

```jsonc
// backend → worker: render a page
{ "id": 7, "render": { "url": "/posts?page=2", "session": { "user": {...} } | null, "error": null | {...} } }

// worker → backend: the page's load() asked for an API URL
{ "id": 7, "load": { "seq": 1, "url": "/api/posts?page=2" } }

// backend → worker: its answer; the body is the response body (JSON, or empty)
{ "id": 7, "loaded": { "seq": 1, "status": 200 } }

// worker → backend: the result, one of
{ "id": 7, "done": { "redirect": "/login" } }
{ "id": 7, "done": { "status": 200, "html": "...", "head": "...", "data": "<JSON>" } }
{ "id": 7, "failed": { "error": "Error: ...\n    at ...", "quiet": false } }

// backend → worker: stop waiting for this render (timeout); no answer follows
{ "id": 7, "cancel": true }

// backend → worker: are you there? (no id; not about a render)
{ "ping": 3 }

// worker → backend: yes, with its resident memory in bytes
{ "pong": 3, "rss": 73400320 }
```

- `render.url` is the request target as sent (path and query).
  `render.session` is what the page also gets as `__TYLIX_SESSION__`
  (`null` when the app has no auth). `render.error` is the error object of
  an error document (README.md, "Error documents"), else `null`; for those
  the worker renders `/` when the URL can't be decoded, as Node does.
- `done.data` is the JSON text of what the render loaded, already escaped
  for a script (`<`, `>`, `&`, U+2028, U+2029), so it goes into
  `window.__TYLIX_DATA__=` exactly as Node writes it.
- `failed.quiet` is true for a render that asked to redirect an error
  page: send the client-rendered document and log nothing.
- A `load` may come before the page asks for it: the worker remembers which
  API URLs a page URL loaded last time and asks for them together, so loads
  that wait for each other in the page don't add up. It remembers URLs only,
  never answers, and apart for each user until two visitors have loaded the
  same one. A backend answers these like any other, and an answer that
  arrives after `done` is ignored by the worker.
- A `load()` for anything but `/api/...` is answered by the worker itself
  (`{ status: 400, data: { error: "Server rendering can only load /api/
  URLs." } }`), never sent.

## What the backend does

For a navigation that gets the document (README.md), after the session
and the `frontend.protected` redirect:

1. With `ssr` in the manifest, it sends `render` to a worker.
2. It answers each `load` in-process through its own router and
   middleware, as the visitor: `GET` with the page request's `Cookie` and
   `Authorization` headers and `Accept: application/json`. A URL that
   doesn't start with `/api/` gets the 400 above. `Set-Cookie` from the
   answer is dropped (a render never changes the session). No route: `404`
   with `{ "error": "Not found" }`.
3. `done.redirect` (never for an error document): `302`, `Location`,
   `Cache-Control: no-store`, no body.
4. `done` with markup: the document with `html` at the outlet, `head`
   before `</head>` (then `extraHead`), no loading screen, and the scripts
   after `<head>` ending with
   `window.__TYLIX_SSR__=true;window.__TYLIX_DATA__=<data>`. The status is
   `done.status`, or the error's for an error document.
5. Anything else (no worker, a worker that failed to start or reports
   another build, `failed`, a timeout, a worker that exits): the
   client-rendered document of README.md, at the same status it would have
   had with SSR off. The failure is logged with the request id unless it
   was `quiet`.

Limits, per render: at most 32 `load` calls (the 33rd and later get
`429` with `{ "error": "Too many loads in one server render." }`) and
`TYLIX_RENDER_TIMEOUT_MS` (default 2000) from `render` to `done`.

## Running workers

| Setting | Default | |
| --- | --- | --- |
| `TYLIX_NODE` | `node` | Node, 22 or newer |
| `TYLIX_SSR_WORKER` | `node_modules/@tylix/cli/src/frontend/renderWorker.js`, looked for from the app folder up | the worker script |
| `TYLIX_RENDER_WORKERS` | half the CPUs, at least 1 | workers in the pool |
| `TYLIX_RENDER_TIMEOUT_MS` | `2000` | per render |
| `TYLIX_RENDER_MAX_RENDERS` | `10000` | renders before a worker is recycled (`0`: never) |
| `TYLIX_RENDER_MAX_RSS` | none | memory above which a worker is recycled: bytes, or `512M`, `1G` |
| `TYLIX_RENDER_ALLOW_READ` | none | more files and folders page code may read: comma-separated, relative to the app folder, `*` for all |
| `TYLIX_RENDER_PERMISSIONS` | on | `off`: page code may do what the backend's user may |

`tylix start` sets `TYLIX_NODE` and `TYLIX_SSR_WORKER` for the binary. A
backend starts its workers when it starts serving and sends each render to
the worker with the fewest open renders.

**Permissions.** Page code and the packages it imports run with Node's
permission model (`--permission`, Node 22.13 and newer; older ones start
without it). They can't write files, start processes or threads, or load
native addons, and they can read only:

- the server entry's folder (`dist/server`),
- the package the worker script is in,
- every `node_modules` folder Node looks in from those two,
- linked packages (npm workspaces, `npm link`, pnpm's global store) that the
  app or one of those packages depends on, but never a folder that holds the
  app itself.

So a hole in a page or in a package it uses can't read `.env`, `storage/`,
the database file, or the backend's environment through `/proc`. The network
is not limited: on Node 25 and newer, which limits it too, the backend adds
`--allow-net`. The backend asks `node --version` once per process. A render
that was refused something falls back as any failed one, and the logged
error's first line names the setting to change. This limits what trusted
code can do by mistake or through a hole; Node doesn't claim it holds
against code written to break out.

**Health.** Every 10 s the backend pings each ready worker. The worker
answers from its event loop, so a render that blocks it (a loop that never
ends) leaves the ping unanswered. A worker that doesn't answer within 5 s
is killed, and its open renders fall back. A worker that exits or is killed
after it was ready is replaced at once. One that never got ready (no Node,
a broken build) is retried every 5 s, and each new reason is logged once.

**Recycling.** A worker that has had `TYLIX_RENDER_MAX_RENDERS` renders,
or whose last pong reported more than `TYLIX_RENDER_MAX_RSS`, is replaced:
a new worker takes its place at once and gets the new renders, and the old
one finishes the renders it has open before its stdin is closed. This
contains memory leaks in app render code.

**Readiness.** `/ready` gets an `ssr` check. While no worker is ready it
answers `200` with `"status": "degraded"` and
`"ssr": { "ok": false, "error": "..." }`, because pages still work,
client-rendered. A failing hard check (the database) still makes it
`503 "unavailable"`.

**Metrics.** With `METRICS=true`, `/metrics` (Prometheus text; loopback
clients, or `Authorization: Bearer $METRICS_TOKEN`, as on Node) has:

| Metric | Type | |
| --- | --- | --- |
| `tylix_ssr_renders_total{result="ok\|fallback\|redirect"}` | counter | renders by result (`fallback`: the client-rendered page went out) |
| `tylix_ssr_render_duration_seconds` | histogram | from sending `render` to its result, Node's default buckets |
| `tylix_ssr_workers_ready` | gauge | workers ready now |
| `tylix_ssr_workers_replaced_total{reason="max_renders\|max_rss\|unresponsive"}` | counter | workers replaced while running |

`tylix doctor` checks, for a Rust or Go app with SSR: that Node (`TYLIX_NODE`
or `node`) is 22 or newer, that the manifest's `serverBuild` matches
`dist/server`, that a worker starts and loads it (without writes,
processes, threads and addons, as in production), and that the release
binary reports the same `serverBuild` (`TYLIX_DESCRIBE=1`,
`contract/describe`).
