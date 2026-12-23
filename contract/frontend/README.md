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
  "serverBuild": null,
  "pages": [{ "id": "dashboard", "path": "/dashboard" }, { "id": "index", "path": "/" }, { "id": "posts.$id", "path": "/posts/:id" }],
  "strictNotFound": true,
  "redirects": [{ "from": "/old-blog/:slug", "to": "/posts/:slug", "status": 308 }]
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
| `protected` | `frontend.protected` from `tylix.config`, then the path of every page in `pages` whose meta has `auth: true` or a non-empty `permissions`. |
| `login` | `frontend.loginPath`, default `/login`. |
| `errors` | Whether `app/views/pages/errors` exists: error statuses on navigations then render the document with `__TYLIX_ERROR__`. |
| `channelsPort` | `channels.port` from `tylix.config`, or `null`. |
| `loadingScreen` | The loading-screen markup, or `null` when `loadingScreen: false`. |
| `extraHead` | Tags that go before `</head>` (the PWA's), or `""`. |
| `scriptHashes` | The `'sha256-…'` sources of the inline scripts every document has: the shell's own, the loading screen's, `extraHead`'s and the globals script (below), sorted. They go into the strict Content-Security-Policy (`contract/pages/README.md`, "Content-Security-Policy"). Optional: missing means a build by 3.1 or earlier, for which the strict policy is only reported. |
| `serverBuild` | With `ssr`: the SHA-256 of `dist/server` (`render.md`), which a render worker must report; else `null`. |
| `pages` | With `frontend.router: "tylix"`: the app's pages (`app/views/pages`), `{ id, path, links }` in match order, the paths in the router's syntax (`contract/router`). `links` is markup: `<link>` tags for the scripts and styles this page needs besides the ones in the shell. Optional: missing is `""` (a build by 3.2 or earlier, an app with a relative Vite `base`, or a page that needs nothing more). `null` when the app routes itself. Optional: a missing field is `null`. |
| `strictNotFound` | `router.strictNotFound` from `tylix.config`, only with `pages`: a navigation no page matches gets its document at status `404`. Optional: missing is `false`. |
| `redirects` | `router.redirects` from `tylix.config`, route IDs already turned into paths: `{ from, to, status }`, matched like `contract/router` redirects. Optional: missing is `[]`. |

`pages`, `strictNotFound` and `redirects` were added in format version 1
without changing the version: a backend that predates them ignores them,
and the app keeps working as it did before (no 404 statuses for unknown
pages, no redirects, `protected` as written).

Offsets are bytes into the shell, never found by searching. `tylix build`
fails when the shell has no `<head>`, `</head>` or `<body>`, so `head`,
`headEnd` and `body` are always numbers, in that order, with `outlet`
(when present) after `body`.

## Which requests get the document

Before the document, after `public/` and `dist/client` files: a `GET` or
`HEAD` (any kind of request, not only navigations) whose path is not
under `/api/` and matches a `redirects` entry gets that redirect: its
`status`, `Location` built from `to` with the request's query kept,
`Cache-Control: no-store`, no body.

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
4. **Not found.** With `pages` and `strictNotFound`: when no page matches
   the decoded path (trailing slash removed, as in `contract/router`),
   the document is sent with status `404`, whether it is rendered or not,
   and whatever status the render chose.
5. **Render** (SSR builds only, step F3): the outlet gets the rendered
   markup; otherwise it gets `fallback`. Node renders in-process; Rust and
   Go send the render to a render worker (`render.md`), and a render that
   fails, times out or has no worker gives the client-rendered document
   at the status it would have with SSR off.
6. **Inject**, into the shell:
   - before `</head>`: the `links` of the page that matches the decoded
     path, then the render's head (SSR), then `extraHead` followed by `\n`
     when not empty. An error document has no `links`, nor has a URL no
     page matches;
   - right after `<body ...>` when the page is not server rendered and
     `loadingScreen` is not null: `\n  ` then `loadingScreen`;
   - right after `<head ...>`, the globals as one JSON block, keys in
     this order, then the globals script, which is the same in every
     document (so a Content-Security-Policy allows it by its hash) and
     sets `window.__TYLIX_<KEY>__` for each key:

     ```html
     <script type="application/json" id="tylix-globals">{"CHANNELS_PORT":6001,"SESSION":{"user":null},"ERROR":{...},"SSR":true,"DATA":{...}}</script><script>(function(){var e=document.getElementById("tylix-globals");if(!e)return;var d=JSON.parse(e.textContent);for(var k in d)window["__TYLIX_"+k+"__"]=d[k]})()</script>
     ```

     (Before 3.1 each global was its own `<script>window.__TYLIX_…__=…</script>`;
     the globals the page sees are the same.)

7. **Send** `200` (or the not-found, render's or error's status) with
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
the block.

### `protected` patterns

The path is matched with trailing slashes removed (except `/` itself):

| Pattern | Matches |
| --- | --- |
| `/dashboard` | exactly `/dashboard` |
| `/dashboard/*` | one segment below (`/dashboard/a`), not `/dashboard` |
| `/dashboard/**` | `/dashboard` and everything below it, not `/dashboards` |
| `/posts/:id` | any one non-empty segment where `:id` is (`/posts/7`), as a page path from `pages` is written |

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
