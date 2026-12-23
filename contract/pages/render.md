# Server rendering of .tyx pages on Rust and Go: the page render worker, version 1

With `ssr: true` (`"ssr": true` in the page bundle's manifest), a server
renders each page's HTML before sending it (README.md, "Server rendering").
Node does it in-process with `@tylix/compiler`'s `renderPageOnServer`. The
Rust and Go backends start a **page render worker** for it: a Node process
that runs the same function. This file is the protocol between them.

The worker is `@tylix/cli`'s `src/server/pageRenderWorker.js`. It reads
nothing from the app folder: every render sends it the page document, and
the worker asks the backend for the rest.

## Transport, frames and health

As for hosted frontends (`contract/frontend/render.md`): a child process,
stdin and stdout, every message a length-prefixed JSON header and a
length-prefixed body, pings every 10 s, recycling, readiness and metrics.
Only what differs is described here.

```
node <pageRenderWorker.js>
```

The working folder is the app folder.

## Messages

```jsonc
// worker → backend, first: loaded, or not
{ "ready": true, "version": 1, "build": "2.5.0", "ping": true }
{ "ready": false, "error": "..." }

// backend → worker: render a page; the body is the page document (UTF-8),
// with the request's props already in its slot
{ "id": 7, "render": { "url": "/posts?page=2", "origin": "https://example.com",
                       "userAgent": "Mozilla/5.0 ...", "language": "fr-CA,fr;q=0.8",
                       "locale": "fr", "stream": true } }

// worker → backend, with "stream": the next piece of the document, as soon
// as it is ready; the body is its bytes
{ "id": 7, "part": { "resume": 1834 } }

// worker → backend: the page needs a file or an API answer
{ "id": 7, "load": { "seq": 1, "url": "/_tylix/assets/runtime.3b9c0d1e2f4a.js" } }
{ "id": 7, "load": { "seq": 2, "url": "/api/posts?page=2" } }

// backend → worker: its answer; the body is the response body
{ "id": 7, "loaded": { "seq": 2, "status": 200 } }

// worker → backend: the result, one of
{ "id": 7, "done": { "status": 200, "html": "<!DOCTYPE html>..." } }
{ "id": 7, "failed": { "error": "Error: ...", "quiet": false } }
{ "id": 7, "failed": { "error": "...", "quiet": true, "status": 404, "message": "Post not found" } }

// backend → worker: stop waiting (timeout); no answer follows
{ "id": 7, "cancel": true }
```

- `build` is the version of `@tylix/compiler` the worker renders with. A
  backend uses the worker only when it equals the manifest's
  `builtWith.compiler`: the page scripts call into the runtime, so a page
  rendered with another runtime could differ from what the browser runs.
- `render.url` is the request target (path and query). `render.origin` is
  the scheme and `Host` of the request (`https` when the backend trusts a
  proxy that sent `X-Forwarded-Proto: https`). The page sees them as
  `location`. `userAgent` and `language` are the request's `User-Agent`
  and whole `Accept-Language` header (empty when absent); the page sees
  them as `navigator.userAgent`, `navigator.language` (the language with
  the highest q-value) and `navigator.languages` (all of them, by q-value).
- `locale` (optional, empty when absent) is the request's `tylix_locale`
  cookie, the language the visitor picked with `setLocale()`, sent only
  when it is 1–35 ASCII letters, digits and `-`. `t()` renders in it when
  the app has that locale, else in the best match for `language`, else in
  the default; the document's payload (`<script type="application/json"
  id="tylix-ssr">`) carries the locale used,
  and the browser keeps it. The worker picks it before the first `part`,
  from the locales the document lists (`<html data-tylix-locales="en fr">`),
  and sends the head with `<html lang>` set to it. Only the head text
  changes, never the document, so a `resume` offset still points into the
  document the backend holds.
- `done.html` is the whole document, ready to send; after `part`s, only
  what follows the last one.
- `stream` (optional, default false) asks for the document in pieces, each
  a `part` sent as soon as it is ready (`renderPageOnServer`'s `onPart` in
  the compiler):
  1. before the render starts: the document up to where its loading
     screen (or `<div id="app">`) begins, which a render never changes,
     plus `<link rel="preload" href="..." as="script">` for each shared
     script;
  2. once the page's own data (`needs`, `prefetch`, capability `init`) is
     in: `<div id="app">` with the page, the hydration payload
     (`<script type="application/json" id="tylix-ssr">`) and the scripts,
     up to the end of the page's script tag. `{{#await}}` blocks are
     in it as they are then, without waiting for their promises;
  3. at most 64 more, as `{{#await}}` blocks settle: their content in
     `<template data-tylix-await="ID">` and its data in
     `<script type="application/json" data-tylix-arrived>`, which the page
     runtime picks up and swaps in (no inline code, so a strict
     Content-Security-Policy holds). A `load ... stream` that answers sends
     the data block alone, with no blocks and its answer in `loads`.
     They stop 200 ms before `TYLIX_RENDER_TIMEOUT_MS` (or at half of it,
     if that is later); a block still waiting finishes in the browser.

  `part.resume` is the byte offset in the document the backend sent where
  the original goes on after that part: after 1., the loading screen;
  after 2. and 3., what follows the page's script (the end of `<body>`),
  which `done.html` then is. A worker that sends no `part` (one from
  before streaming) answers with the whole document, so the backend
  streams only after it got one; a backend that doesn't send `stream` gets
  no `part`, and `done.html` is all the pieces and the end together.
  Nothing else changes, so the protocol stays at version 1.
- `failed.quiet` is true for a render that ended on purpose (the page
  assigned `location`): send the plain document and log nothing.
- `failed.status` (and `failed.message`, maybe empty) come with a page
  whose `load ... required` answered 400-599. Such a page sends no `part`
  before its data is in (the top of the document waits with the page), so
  nothing has gone out yet; the worker never sends `status` after a
  `part`.

## What the backend does

For a page `GET` that README.md says is rendered on the server, after the
props are in the slot:

1. It sends `render` to the worker with the fewest open renders.
2. It answers each `load`:
   - `/_tylix/assets/...`: a script file from the bundle, the page's own
     included (`200`
     and its uncompressed bytes), or `404`. These are not counted below; the
     worker keeps the files it got (their names carry a hash).
   - anything else: in-process through its own router and middleware, as
     the visitor: `GET` with the page request's `Cookie`, `Authorization`,
     `Accept-Language` and `User-Agent`, and `Accept: application/json`.
     `Set-Cookie` from the answer is dropped. No route: `404` with
     `{ "error": "Not found" }`. The worker only asks for same-origin
     `/api/` URLs; it answers anything else itself with `400`.
3. `done`: `done.html`, status `200`, with the page's headers and
   `Cache-Control: private, no-cache`.
4. `failed` with `status`: the answer `abort(status, message)` would give
   (the app's error page for the status, `no-store`), logged like it.
5. Anything else (no worker, a worker that reports another build,
   `failed`, a timeout, a worker that exits): the plain page, still with
   `Cache-Control: private, no-cache`. The failure is logged with the
   request id unless it was `quiet`.

Backends send `stream: true` and answer as soon as the first `part`
arrives: status `200`, the headers above plus `X-Accel-Buffering: no` (so
nginx passes each part on), no `Content-Length`, and the part's bytes,
flushed; then each later part the same way. When the render ends, the
rest: `done.html`, or for anything in 5. the document the backend sent
from the last part's `resume` on. After the first part that is the
loading screen, the empty `<div id="app">` and the scripts, so the
visitor gets the plain page; after a later one, the end of the document.
The request is logged when the body ends, with the whole duration. Node
does the same in-process. The bytes on the wire are the same either way:
part and rest together equal a render without `stream`.

Limits, per render: 32 API loads (the 33rd and later get `429` with
`{ "error": "Too many loads in one server render." }`), and
`TYLIX_RENDER_TIMEOUT_MS` (default 2000) from `render` to `done`.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `TYLIX_NODE` | `node` | Node, 22 or newer |
| `TYLIX_PAGE_SSR_WORKER` | `node_modules/@tylix/cli/src/server/pageRenderWorker.js`, looked for from the app folder up | the worker script |
| `TYLIX_RENDER_WORKERS`, `TYLIX_RENDER_TIMEOUT_MS`, `TYLIX_RENDER_MAX_RENDERS`, `TYLIX_RENDER_MAX_RSS`, `TYLIX_RENDER_ALLOW_READ`, `TYLIX_RENDER_PERMISSIONS` | as in `contract/frontend/render.md` | |

The worker runs with the permissions of the hosted-frontend worker
(`contract/frontend/render.md`, "Permissions"). It is sent its pages, so of
the app it reads nothing but `node_modules`.

`tylix start` sets `TYLIX_NODE` and `TYLIX_PAGE_SSR_WORKER` for the binary.
An app has either a hosted frontend or `.tyx` pages, so it runs one pool,
and the `/ready` check and `tylix_ssr_*` metrics are that pool's.

## Conformance

`contract/http/run.mjs` builds an app with `ssr: true` and checks that
Node, Rust and Go (from disk and from a pack) send the same rendered
documents, byte for byte, and the plain page for client navigation and
`fetch`. Three cases check streaming: a page whose data is 400 ms away
gets its head (with the preload hints) at least 250 ms before the rest; a
page whose `{{#await}}` block waits 400 ms gets the page at least 250 ms
before the block's piece; and a page whose render runs past the timeout
gets the plain rest after its head.
