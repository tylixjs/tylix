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
                       "stream": true } }

// worker → backend, with "stream", first: the start of the document; the
// body is its bytes
{ "id": 7, "part": { "resume": 1834 } }

// worker → backend: the page needs a file or an API answer
{ "id": 7, "load": { "seq": 1, "url": "/_tylix/assets/runtime.3b9c0d1e2f4a.js" } }
{ "id": 7, "load": { "seq": 2, "url": "/api/posts?page=2" } }

// backend → worker: its answer; the body is the response body
{ "id": 7, "loaded": { "seq": 2, "status": 200 } }

// worker → backend: the result, one of
{ "id": 7, "done": { "status": 200, "html": "<!DOCTYPE html>..." } }
{ "id": 7, "failed": { "error": "Error: ...", "quiet": false } }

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
  and `Accept-Language` (empty when absent); the page sees them as
  `navigator.userAgent` and `navigator.language` (the first language).
- `done.html` is the whole document, ready to send; after a `part`, only
  what follows the part.
- `stream` (optional, default false) asks for the document in two parts.
  The worker sends a `part` before it starts the render: the document up
  to where its loading screen (or `<div id="app">`) begins, which a render
  never changes, plus `<link rel="preload" href="..." as="script">` for
  each shared script (`renderPageOnServer`'s `onHead` in the compiler).
  `part.resume` is the byte offset in the document the backend sent where
  the original goes on after the part. At most one `part` per render. A
  worker that sends no `part` (one from before streaming) answers with
  the whole document, so the backend streams only after it got one; a
  backend that doesn't send `stream` gets no `part`. Nothing else changes,
  so the protocol stays at version 1.
- `failed.quiet` is true for a render that ended on purpose (the page
  assigned `location`): send the plain document and log nothing.

## What the backend does

For a page `GET` that README.md says is rendered on the server, after the
props are in the slot:

1. It sends `render` to the worker with the fewest open renders.
2. It answers each `load`:
   - `/_tylix/assets/...`: the shared script file from the bundle (`200`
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
4. Anything else (no worker, a worker that reports another build,
   `failed`, a timeout, a worker that exits): the plain page, still with
   `Cache-Control: private, no-cache`. The failure is logged with the
   request id unless it was `quiet`.

Backends send `stream: true` and answer as soon as a `part` arrives:
status `200`, the headers above plus `X-Accel-Buffering: no` (so nginx
passes it on), no `Content-Length`, and the part's bytes, flushed. When
the render ends, the rest: `done.html`, or for anything in 4. the
document the backend sent from `resume` on (the loading screen, the empty
`<div id="app">` and the scripts), so the visitor gets the plain page.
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
| `TYLIX_RENDER_WORKERS`, `TYLIX_RENDER_TIMEOUT_MS`, `TYLIX_RENDER_MAX_RENDERS`, `TYLIX_RENDER_MAX_RSS` | as in `contract/frontend/render.md` | |

`tylix start` sets `TYLIX_NODE` and `TYLIX_PAGE_SSR_WORKER` for the binary.
An app has either a hosted frontend or `.tyx` pages, so it runs one pool,
and the `/ready` check and `tylix_ssr_*` metrics are that pool's.

## Conformance

`contract/http/run.mjs` builds an app with `ssr: true` and checks that
Node, Rust and Go (from disk and from a pack) send the same rendered
documents, byte for byte, and the plain page for client navigation and
`fetch`. Two cases check streaming: a page whose data is 400 ms away gets
its head (with the preload hints) at least 250 ms before the rest, and a
page whose render runs past the timeout gets the plain rest after its
head.
