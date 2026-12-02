# Page bundle, format version 1

`tylix build` compiles every native `.tyx` page into `.tylix/pages/`. A
server sends a page by writing the request's props into the page's slot.
`tylix start` serves the bundle; the Rust backend (`rfcs/0001-rust-backend.md`,
step R2) must serve the same files the same way. This file is the contract
between the compiler and any server. Writer:
`packages/cli/src/server/pageBundle.js`. Node reader: the same file and
`registerBundleRoutes` in `packages/cli/src/server/createApp.js`.

Hosted frontends (React, Vue, Svelte, Angular) are not in the bundle: they
render through Vite, on the Node backend only.

## Files

```
.tylix/
  .gitignore            "*" (build output, never committed)
  pages/
    manifest.json
    Home.html           app/pages/Home.tyx
    posts/Index.html    app/pages/posts/Index.tyx
    posts/[id].html     app/pages/posts/[id].tyx
    _not-found.html     app/pages/_not-found.tyx
    docs/_not-found.html
    errors/404.html     app/pages/errors/404.tyx
    errors/5xx.html
```

Each HTML file is the finished page: the shell (`app/index.html` or the
built-in one), the head, the stylesheets with their `?v=` hashes, and one
inline script with the runtime, the page, its layout and its components.
Files are UTF-8. Paths in the manifest use `/` on every platform.

## manifest.json

```json
{
  "version": 1,
  "builtWith": { "compiler": "2.1.2", "cli": "2.1.2" },
  "fingerprint": "9f2c...",
  "slot": "/*__TYLIX_PROPS__*/{}",
  "stylesheets": ["/tailwind.css?v=3f9a1c2b7e"],
  "pages": [
    { "route": "/home", "file": "Home.html", "params": [] },
    { "route": "/posts", "file": "posts/Index.html", "params": [] },
    { "route": "/posts/:id", "file": "posts/[id].html", "params": ["id"] },
    { "route": "/", "file": "Home.html", "params": [] }
  ],
  "notFound": [
    { "prefix": "/", "file": "_not-found.html" },
    { "prefix": "/docs", "file": "docs/_not-found.html" }
  ],
  "errors": { "404": "errors/404.html", "5xx": "errors/5xx.html" },
  "files": {
    "Home.html": { "slot": 48213, "source": "app/pages/Home.tyx" }
  },
  "inputs": { "app/pages/Home.tyx": "<sha256>" },
  "extraInputs": []
}
```

| Field | Meaning |
|---|---|
| `version` | Format version. A server refuses a version it doesn't know. |
| `slot` | The text at each file's slot (below). |
| `pages` | Every page route, **in priority order**. `params` are the route's `:name` segments in order. |
| `notFound` | Every `_not-found` page and the folder it covers. A prefix segment `:name` came from a `[name]` folder. |
| `errors` | Error pages by status (`"404"`) or family (`"4xx"`, `"5xx"`). |
| `files` | Every HTML file once, with the **byte offset** of its slot and the source it was compiled from. One file can serve several routes (`Home.html` serves `/home` and `/`). |
| `builtWith`, `fingerprint`, `inputs`, `extraInputs`, `stylesheets` | Freshness, for servers that run next to the sources (below). |

## The props slot

Every HTML file contains `manifest.slot` (`/*__TYLIX_PROPS__*/{}`) at the
byte offset `files[file].slot`. To send a page, replace exactly those
bytes with the serialized props:

```
bytes[0 .. slot] + serialize(props) + bytes[slot + len(manifest.slot) ..]
```

- Use the offset, never a search. A page can contain the marker text
  itself (a docs page about this format, say); only the offset is the slot.
- Check that the bytes at the offset are the marker before serving the
  file. Node checks every file at startup and fails if one is wrong.
- `serialize(props)` is `JSON.stringify(props)` (keys in the order given,
  no whitespace, non-ASCII as UTF-8, U+2028/U+2029 left as they are),
  then every `</script` in any case becomes `<\/script` and every `<!--`
  becomes `<\!--`, so a prop can't end the script element. These are the
  compiler's own rules for the inline script, so a filled file is byte for
  byte the page the compiler makes for those props.
  `contract/pages/props.json` has the vectors (`npm run test:contract`).
- An unfilled file is a working page with no props.

## Which page a request gets

Only `GET` requests that are browser navigations get pages: `Sec-Fetch-Dest:
document`, or, without that header, an `Accept` header containing
`text/html`. API routes (`/api/...`) and the app's own routes are matched
first; the bundle's routes come after them.

**Pages.** Strip the query string. Split the raw path (still
percent-encoded) on `/`. A route matches when it has the same number of
segments, every static segment is equal (case-sensitive), and every `:name`
segment is non-empty. The **first** matching entry in `pages` wins. Each
param is the percent-decoded segment (a bad escape is a `400`). So `/posts/`
(trailing slash) and `/Posts` don't match `/posts`. Send the page with
status `200`, `Content-Type: text/html` and the params as props, in
`params` order: `{"id":"42"}`.

**Not found.** A navigation no route matched gets the closest `_not-found`
page: percent-decode the path (if that fails, there is none), lowercase it,
split it on `/` dropping empty segments, and take the entry with the most
prefix segments where every prefix segment equals the path segment at the
same position or is a `:name`. A tie goes to the earlier entry. It is sent
with status `404`, `Content-Type: text/html` and props `{}`. With no
`_not-found` page for the path, it is the `404` error page below (same
lookup and props, status `404`, `Content-Type: text/html`); with neither,
the server's built-in 404 page.

**Error pages.** For a navigation that ends in an error status
(`abort(403)`, a crash), look up `errors["<status>"]`, then
`errors["<first digit>xx"]`. Send it with that status, `Content-Type:
text/html; charset=utf-8`, `Cache-Control: no-store`, and these props in
this order:

| Prop | Value |
|---|---|
| `status` | the status, a number |
| `code` | the status as text, unless the error gave its own code |
| `title`, `message` | the error's, else the standard ones for the status |
| `requestId` | the request id, `""` when there is none |
| `path` | the request path without the query string |

With no error page for the status, the server sends its built-in page.

## Freshness

`tylix start` runs next to the app's sources, so it checks that the bundle
still matches them before using it. It recomputes the fingerprint from: the
format version, `builtWith`, the compile settings (`tylix.config` values
such as `loadingBar`, `channels.port` and the PWA head tags), the
stylesheet URLs, and the SHA-256 of every input file (every `.tyx` under
`app/`, `app/useApi/*`, `app/head.html`, `app/index.html`, the lockfile,
and `extraInputs`: `.tyx` files outside `app/` that something imports).
If anything differs it logs which file or setting changed and compiles
pages on their first request instead, so it never serves a stale page.

A server that embeds the bundle at build time (the Rust release binary)
has no sources to compare with and skips this check.

## Size

Every page carries the runtime and every component, so pages are large
(about 2.5 MB each on a 123-page app, 285 MB in all) and nearly identical:
that bundle is 324 KB per page with gzip and 729 KB in all with
`zstd -19 --long=27`. Node reads pages lazily into a 64 MB cache. A server
that embeds the bundle should store it compressed.
