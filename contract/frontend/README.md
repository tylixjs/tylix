# Hosted frontends: the document contract, format version 1

A hosted frontend (React, Vue, Svelte or Angular in `app/views`) is built
by Vite into `dist/client`. Every backend serves that build the same way:
the files, and for browser navigations `index.html` with a few scripts
injected. This file is the contract (rfcs/0003-hosted-frontends-on-every-
backend.md, steps F0 and F1). Node is the reference:
`packages/cli/src/frontend/frontendHost.js`, `packages/cli/src/frontend/session.js`
and the `notFoundHandler` in `packages/cli/src/server/createApp.js`.

The runner, `contract/frontend/run.mjs`, scaffolds the create-tylix
starter for each framework, builds it with `frontend.ssr` off and on, and
sends every case to Node and to each other backend, comparing status,
headers and body once request ids are replaced.

## Files

`tylix build` writes, next to `dist/client` and `dist/server`:

```
.tylix/
  frontend/
    manifest.json      what a backend needs to serve the document
    index.html         the shell: a byte-for-byte copy of dist/client/index.html
```

No backend reads `tylix.config` to serve a hosted frontend: everything
comes from the manifest. The Rust and Go release builds pack
`.tylix/frontend/` and `dist/client` (without `index.html`) into the binary.

## manifest.json

```json
{
  "version": 1,
  "driver": "react",
  "shell": "index.html",
  "head": 23,
  "headEnd": 1012,
  "body": 1026,
  "outlet": 1045,
  "fallback": "",
  "ssr": false,
  "protected": ["/dashboard/**"],
  "login": "/login",
  "errors": true,
  "channelsPort": null,
  "loadingScreen": "<div id=\"tylix-loading-screen\" ...</script>",
  "extraHead": "",
  "serverBuild": null
}
```

| Field | Meaning |
| --- | --- |
| `version` | `1`. A backend refuses any other version ("run `tylix build` again"). |
| `driver` | `react`, `vue`, `svelte` or `angular`. Informational. |
| `shell` | The shell's file name in `.tylix/frontend/`. |
| `head` | Byte offset just after the `<head ...>` open tag. |
| `headEnd` | Byte offset of `</head>`. |
| `body` | Byte offset just after the `<body ...>` open tag. |
| `outlet` | Byte offset of `<!--ssr-outlet-->` (17 bytes), or `null` when the shell has none. |
| `fallback` | What the outlet becomes when the page is not server rendered: `""`, or `<app-root></app-root>` for Angular. |
| `ssr` | Whether pages render on the server (`dist/server/entry-server.js`). |
| `protected` | `frontend.protected` from `tylix.config`. |
| `login` | `frontend.loginPath`, default `/login`. |
| `errors` | Whether `app/views/pages/errors` exists: error statuses on navigations then render the document with `__TYLIX_ERROR__`. |
| `channelsPort` | `channels.port` from `tylix.config`, or `null`. |
| `loadingScreen` | The loading-screen markup, or `null` when `loadingScreen: false`. |
| `extraHead` | Tags that go before `</head>` (the PWA's), or `""`. |
| `serverBuild` | With `ssr`: the SHA-256 of `dist/server` (`render.md`), which a render worker must report; else `null`. |

Offsets are bytes into the shell, never found by searching. `tylix build`
fails when the shell has no `<head>`, `</head>` or `<body>`, so `head`,
`headEnd` and `body` are always numbers, in that order, with `outlet`
(when present) after `body`.

## Which requests get the document

A request gets the document when all of these hold:

1. No route, `public/` file or `dist/client` file answered it. `public/`
   comes first, then `dist/client`.
2. The path does not start with `/api/`.
3. It is a **browser navigation**: method `GET`, and
   - `Sec-Fetch-Mode: navigate` (a page load, also one a service worker
     passes on with `fetch(event.request)`, which sends
     `Sec-Fetch-Dest: empty`), else
   - `Sec-Fetch-Dest` is present: it must be `document`, else
   - `Accept` contains `text/html`.

`HEAD`, `POST` and a `fetch()` from a page never get the document: they
get the normal 404 (JSON for an API client).

`/` and `/index.html` are the document, never `index.html` as a file.

## dist/client files

`GET` and `HEAD` for a file under `dist/client` (after `public/`), the
path percent-decoded and kept inside the folder:

| Path | `Cache-Control` |
| --- | --- |
| `/assets/*` (Vite fingerprints these) | `public, max-age=31536000, immutable` |
| anything else | `public, max-age=3600` |

`Content-Type` from the extension, as for `public/`.

## Building the document

For a navigation, in this order:

1. **Decode.** The path (before `?`) is percent-decoded. A bad escape is a
   400 error (below); the frontend never sees the URL.
2. **Session.** Only when the app has auth (a `GET /api/me` route): the
   backend runs its own `/api/me` in-process with the request's headers.
   No `tylix_access_token` cookie and no `Authorization` header: skip the
   call. A 200 with an object body gives `{ "user": <body> }`; anything
   else gives `{ "user": null }`. Without auth there is no session.
3. **Protected.** No user, the path is not `login`, and it matches
   `protected` (below): `302`, `Location: <login>?next=<encodeURIComponent
   of the request target, query included>`, `Cache-Control: no-store`, no
   body.
4. **Render** (SSR builds only, step F3): the outlet gets the rendered
   markup; otherwise it gets `fallback`. Node renders in-process; Rust and
   Go send the render to a render worker (`render.md`), and a render that
   fails, times out or has no worker gives the client-rendered document
   at the status it would have with SSR off.
5. **Inject**, into the shell:
   - before `</head>`: the render's head (SSR), then `extraHead` followed
     by `\n` when not empty;
   - right after `<body ...>` when the page is not server rendered and
     `loadingScreen` is not null: `\n  ` then `loadingScreen`;
   - right after `<head ...>`, one `<script>` per global, in this order:

     ```html
     <script>window.__TYLIX_CHANNELS_PORT__=6001</script>
     <script>window.__TYLIX_SESSION__={"user":null}</script>
     <script>window.__TYLIX_ERROR__={...}</script>
     <script>window.__TYLIX_SSR__=true;window.__TYLIX_DATA__={...}</script>
     ```

6. **Send** `200` (or the render's or error's status) with
   `Content-Type: text/html; charset=utf-8`, `Cache-Control: no-store` and
   the HTTP contract's security headers.

### The globals

| Global | Present | Value |
| --- | --- | --- |
| `__TYLIX_CHANNELS_PORT__` | always | `channelsPort`, else the `CHANNELS_PORT` environment variable as a number, else `6001` |
| `__TYLIX_SESSION__` | when the app has auth | `{ "user": {...} }` or `{ "user": null }` |
| `__TYLIX_ERROR__` | error documents | `{ status, code, title, message, requestId, path }` |
| `__TYLIX_SSR__`, `__TYLIX_DATA__` | server-rendered documents | `true`, and what the render's `load()` calls returned |

Values are JSON with `<`, `>`, `&`, U+2028 and U+2029 written as
`<`, `>`, `&`, ` ` and ` `, so no value can end
the script.

### `protected` patterns

The path is matched with trailing slashes removed (except `/` itself):

| Pattern | Matches |
| --- | --- |
| `/dashboard` | exactly `/dashboard` |
| `/dashboard/*` | one segment below (`/dashboard/a`), not `/dashboard` |
| `/dashboard/**` | `/dashboard` and everything below it, not `/dashboards` |

A pattern that doesn't start with `/` matches nothing.

## Error documents

When `errors` is true, an error status on a navigation (a bad escape,
`abort(403)`, a crash in production, maintenance) is the document with
`__TYLIX_ERROR__`, at the error's status. The error object is the one the
HTTP contract's error page uses (`status`, `code`, `title`, `message`,
`requestId`, `path`, with `path` the request target as sent). The session
is resolved as above (`{ "user": null }` when there is none). An SSR build
renders the error page with the URL, or `/` when the URL can't be decoded.

When `errors` is false the backend sends its built-in error page instead.
