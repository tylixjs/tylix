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
environment and stderr (render code's `console.log` ends up there; stdout
is the protocol).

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
{ "ready": true, "version": 1, "build": "<serverBuild>" }   // loaded
{ "ready": false, "error": "..." }                           // then exit 1
```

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

`tylix start` sets `TYLIX_NODE` and `TYLIX_SSR_WORKER` for the binary. A
backend starts its workers when it starts serving (and again on first use
after one exits), sends each render to the worker with the fewest open
renders, and restarts a worker that exits.
