# Page bundle, format version 2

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
    _assets/runtime.3b9c0d1e2f4a.js     (+ .js.br, .js.gz)
    _assets/app.7d1e5f0a9c2b.js         (+ .js.br, .js.gz)
    Home.html           app/pages/Home.tyx
    posts/Index.html    app/pages/posts/Index.tyx
    posts/[id].html     app/pages/posts/[id].tyx
    _not-found.html     app/pages/_not-found.tyx
    docs/_not-found.html
    errors/404.html     app/pages/errors/404.tyx
    errors/5xx.html
```

Each HTML file is the finished page: the shell (`app/index.html` or the
built-in one), the head, the stylesheets with their `?v=` hashes, two
`<script src>` tags for the shared files, the props block
(`<script type="application/json" id="tylix-props">`, holding the slot) and
a `<script src="/_assets/page.<hash>.js" data-tylix-page>` tag for the page's
own code: the page, its layout and any component it imports differently
from the rest of the app. Page files are assets like the shared ones (below),
so no page needs an inline script and a strict Content-Security-Policy works
(see "Content-Security-Policy" below). The shared files are the same for every page:

- `runtime.<hash>.js`: the reactive runtime and the page runtime. It only
  changes with the compiler.
- `app.<hash>.js`: the capabilities, the `app/useApi` helpers and every
  component under `app/pages/components` (and what those import).

Their names carry a hash of their contents, so a browser downloads them
once and keeps them. Files are UTF-8. Paths in the manifest use `/` on
every platform.

## manifest.json

```json
{
  "version": 2,
  "builtWith": { "compiler": "2.1.2", "cli": "2.1.2" },
  "fingerprint": "9f2c...",
  "buildId": "9f2c4e1a7b3d5c60",
  "slot": "/*__TYLIX_PROPS__*/{}",
  "ssr": false,
  "stylesheets": ["/tailwind.css?v=3f9a1c2b7e"],
  "pages": [
    { "route": "/home", "file": "Home.html", "params": [] },
    { "route": "/posts", "file": "posts/Index.html", "params": [] },
    {
      "route": "/posts/:id", "file": "posts/[id].html", "params": ["id"],
      "id": "posts.$id", "source": "app/pages/posts/[id].tyx", "layouts": ["_layout.tyx"],
      "meta": {}, "permissions": [], "needs": [], "prefetch": ["Posts.latest"]
    },
    { "route": "/", "file": "Home.html", "params": [] }
  ],
  "notFound": [
    { "prefix": "/", "file": "_not-found.html" },
    { "prefix": "/docs", "file": "docs/_not-found.html" }
  ],
  "errors": { "404": "errors/404.html", "5xx": "errors/5xx.html" },
  "files": {
    "Home.html": { "slot": 4821, "source": "app/pages/Home.tyx" }
  },
  "assets": {
    "/_tylix/assets/runtime.3b9c0d1e2f4a.js": {
      "file": "_assets/runtime.3b9c0d1e2f4a.js",
      "br": "_assets/runtime.3b9c0d1e2f4a.js.br",
      "gzip": "_assets/runtime.3b9c0d1e2f4a.js.gz"
    },
    "/_tylix/assets/app.7d1e5f0a9c2b.js": { "file": "...", "br": "...", "gzip": "..." }
  },
  "inputs": { "app/pages/Home.tyx": "<sha256>" },
  "extraInputs": []
}
```

| Field | Meaning |
|---|---|
| `version` | Format version. A server refuses a version it doesn't know. Version 2 added `assets`; a server that reads version 2 also reads version 1 (no `assets`, everything inline in each page). |
| `slot` | The text at each file's slot (below). |
| `pages` | Every page route, **in priority order**. `params` are the route's `:name` segments in order. Bundles built after 2.6.0 also describe each route: `id`, `source`, `layouts`, `title` (when the page has one), `meta`, `permissions`, `needs`, `prefetch`, and `alias` on the second entry of a page served at two paths (`Home.tyx` at `/`). They are defined in `contract/router/manifest.md`. A server needs none of them to serve pages and ignores fields it doesn't know. |
| `permissionsEnforced` | `true` when the app has roles and permissions (`app/permissions`). Then a navigation fetch for a page with `permissions` is checked first ([guards.md](guards.md)). Bundles built after 2.6.0; absent means false. |
| `notFound` | Every `_not-found` page and the folder it covers. A prefix segment `:name` came from a `[name]` folder. |
| `errors` | Error pages by status (`"404"`) or family (`"4xx"`, `"5xx"`). |
| `files` | Every HTML file once, with the **byte offset** of its slot and the source it was compiled from. One file can serve several routes (`Home.html` serves `/home` and `/`). |
| `assets` | The script files, by the URL path they are served at (below): the `file`, and optional `br` and `gzip` copies of it. The two shared files, then each page's own `page.<hash>.js` (bundles built after 3.1), once however many pages share it. |
| `csp` | `{ "scriptHashes": [...] }`: the `'sha256-…'` sources of the inline scripts the pages still have (the theme script, the project's `app/head.html`, the loading screen), sorted, for a Content-Security-Policy without `'unsafe-inline'` (below). Bundles built after 3.1; absent means an older bundle, for which the strict policy is only reported. |
| `ssr` | `true` with `ssr: true` in `tylix.config`: pages are rendered on the server (below). Absent or `false` otherwise. |
| `pages[].prerendered` | The page as `tylix build` rendered it, when it is the same for every visitor: `[{ "locale", "file" }]`, one document per locale with the default first, or one with an empty `locale` without translations (below). Absent when the page is rendered per request (bundles built after 3.1). |
| `builtWith`, `fingerprint`, `inputs`, `extraInputs`, `stylesheets` | Freshness, for servers that run next to the sources (below). |
| `redirects` | `router.redirects`, route IDs turned into paths: `[{ "from", "to", "status" }]`. Apply them to `GET` and `HEAD` before pages, as `contract/router/README.md` ("Redirects") says. Absent when there are none (bundles built after 2.6.0). |
| `localePrefix` | `i18n.prefix`: `{ "locales", "default", "mode" }`. Page URLs may start with a locale (`contract/router/README.md`, "Locale prefixes"). Absent without it (bundles built after 2.6.0). |
| `buildId` | Names the build: the first 16 characters of `fingerprint`, so the same sources and settings give the same ID (bundles built after 2.6.0). |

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
  then every `<` becomes `\u003c`. The slot sits inside
  `<script type="application/json" id="tylix-props">`, so a prop can't end
  that element or open a comment in it. The compiler writes props the same
  way, so a filled file is byte for byte the page the compiler makes for
  those props (bundles built by 3.1 or earlier had the slot in the inline page
  script and used `<\/script` / `<\!--` instead).
  `contract/pages/props.json` has the vectors (`npm run test:contract`).
- An unfilled file is a working page with no props.

## Shared script files

A `GET` or `HEAD` for a URL path that is a key of `assets` (exact match,
no query string) is answered with status `200`, `Content-Type:
text/javascript; charset=utf-8`, `Cache-Control: public, max-age=31536000,
immutable` and `Vary: Accept-Encoding`. The body is the `br` file with
`Content-Encoding: br` when the entry has one and `Accept-Encoding`
matches `/\bbr\b/`, else the `gzip` file with `Content-Encoding: gzip`
likewise (`/\bgzip\b/`), else `file`. These are the rules `res.json()`
compresses by; `tylix build` compresses at the highest levels once, so a
server never compresses these itself. Check at startup that every file is
there, as for pages. Any other path under `/_tylix/assets/` is not found (a
`404` with `{"error":"Not found"}` for a script request). These come
before `public/` files.

## Which page a request gets

A `GET` (or `HEAD`) whose path matches a page route gets the page,
whatever its headers (`contract/http`: `http.pages.any-get`). Not-found and
error pages go only to browser navigations: `Sec-Fetch-Mode: navigate`,
`Sec-Fetch-Dest: document`, or, without those headers, an `Accept` header
containing `text/html`. API routes (`/api/...`) and the app's own routes
are matched first; then `redirects`; the bundle's routes come after them.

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

In format 1 every page carried the runtime and every component, so pages
were large (about 2.5 MB each on a 123-page app, 285 MB in all) and nearly
identical. In format 2 those are in the two shared files and a page holds
only its own code. Node reads pages lazily into a 64 MB cache. A server
that embeds the bundle should store it compressed.

## Page ETags

A `200` HTML answer to `GET` or `HEAD` that is sent in one piece gets a weak
ETag: `W/"` and the first 16 hex digits of the SHA-256 of the document,
before compression. The same document has the same tag on every server.

- A request whose `If-None-Match` has the tag (weak or not, in a list, or
  `*`) is answered `304` with no body, no `Content-Type` and no
  `Content-Length`. `Vary: Accept-Encoding` stays when the page is big
  enough to be compressed.
- No tag: a page sent in pieces (a server render that streams), another
  status, `Cache-Control: no-store` (from the route or a rule), or an
  answer that already has an `ETag`, `Content-Encoding`, `Accept-Ranges`
  or `Content-Range`.

`contract/http` checks this (`http.pages.*`).

## Prerendered pages

With `ssr: true`, `tylix build` renders every page that is the same for
every visitor at every time into `_prerendered/<hash>.html` (the hash is the
first 16 hex digits of the document's SHA-256), and lists it in the page's
`prerendered`. These documents have no props slot. A page qualifies when:

- its route has no params, it has no `permissions` and no `meta auth true`;
- its render makes no load, logs no error, and reads neither the clock
  (`new Date()`, `Date.now()`) nor random numbers;
- a second render, with another origin and user agent, gives the same
  document.

`meta prerender false` in the page turns it off. With translations every
locale gets a document; with `i18n.prefix` nothing is prerendered.

A server that renders pages sends the document as it is, with
`Cache-Control: private, no-cache` and its ETag, to a `GET` or `HEAD` for
exactly the page's route with no query string, signed in or not. With several
locales it picks one as a render does: the `tylix_locale` cookie, then
`Accept-Language`, then the first. A navigation fetch gets the plain document,
and any other URL is rendered.

## Page cache

A route rule `cache: { server: '30s', stale: '5m' }` (`contract/router`,
"Route rules") keeps server-rendered pages, native and hosted, in the app's
cache, so every worker and server that shares the store answers them.

**Which requests.** `GET` and `HEAD`, in production, for a URL of at most 512
characters, with no `Authorization` header and no `tylix_access_token` or
`tylix_refresh_token` cookie. For a native page also no navigation fetch; for a
hosted one, a page the visitor may see and the app has. Every other request is
answered as if there were no rule: it neither reads the cache nor fills it.

**What is kept.** Only whole renders with status 200. The page is rendered as
nobody: its loads carry no cookie, no `Authorization`, no `Accept-Language`, no
user agent and the address `127.0.0.1`, and its language is the locale picked
for the visitor. A render whose load answered `429` or `5xx` isn't kept, nor
is a document over 4 MB. When there is nothing to keep, or the store fails,
the request is rendered for its visitor. An app that personalises pages by a
cookie of its own must not put a rule on them.

**How much is kept.** Any query string makes another page, so a process puts at
most 256 MB of pages in the cache whose time isn't up. Over that, a page that
isn't in the cache is rendered for its visitor, as if there were no rule.

**The entry.** `cache.remember(name, server, render, { stale })`: one process
renders a missing page while the others wait, and a stale one is answered at
once while one process renders the next. The value is `{ "html", "by" }`, `by`
being a random ID of the request that rendered it. The name is

```
page:<path and query>:<hash>
```

with the path and query cut to 150 characters (anything but printable ASCII as
`?`) and the hash the first 32 hex digits of the SHA-256 of these lines, joined
with `\n`: `1`, the origin, the URL, the locale (empty without translations or
when the URL names it), the hex SHA-256 of the document before it was rendered,
and a hosted frontend's `serverBuild` (else empty). So a new build never
answers an old page, and `cache.clear('page:/posts')` drops the pages below
`/posts` after a change.

**The answer.** `Cache-Control: private, no-cache` (or the rule's `control`),
`Cache-Status: Tylix; hit` or `Tylix; fwd=miss`, and the ETag.

Servers keep the Brotli and gzip copies of kept, prerendered and unrendered
pages in memory (up to 32 MB), so each is compressed once.

`contract/http` (`ssr.page-cache.*`, `ssr.prerender.*`) and
`contract/frontend` (`frontend.page-cache.*`) check these.

## Content-Security-Policy

Every server sends the same CSP headers. `CSP_MODE` is `off`,
`report-only` (the production default) or `enforce`; `CSP_POLICY` replaces
the policy. The default policy still has `'unsafe-inline'` in
`script-src`, for bundles built by 3.1 or earlier. The **strict policy** is the
default one with `'unsafe-inline'` taken out of `script-src` and these
sources put right after `'self'`, sorted, each once:

- the built-in pages' inline scripts: the status page's theme script and
  the maintenance page's script (`'sha256-'` plus the base64 SHA-256 of
  the script's text);
- `manifest.csp.scriptHashes` of the page bundle, and the hosted
  frontend's `scriptHashes` (`contract/frontend/README.md`).

`CSP_STRICT` says how the strict policy goes out (only with the default
`CSP_POLICY`; a custom one is sent as it is):

| `CSP_MODE` | `CSP_STRICT` | Headers |
|---|---|---|
| `enforce` | `enforce` (default) | `Content-Security-Policy`: the strict policy |
| `enforce` | `report` | `Content-Security-Policy`: the policy; `Content-Security-Policy-Report-Only`: the strict policy |
| `report-only` | `enforce` or `report` | `Content-Security-Policy-Report-Only`: the strict policy |
| any | `off` | the policy alone, as in 3.1 and earlier |
| `off` | any | none |

`enforce` needs pages made for it. When the bundle has no `csp`, or the
hosted frontend's manifest has no `scriptHashes` (Node makes that list
from the shell instead), the server treats
`enforce` as `report`, and with `CSP_MODE=enforce` logs one warning at
startup.

Pages are made for the strict policy: props are a JSON block, the page's
code is a script file, the channels port is
`<meta name="tylix-channels-port">`, and a server render's payload and
streamed pieces are JSON blocks (`render.md`). Node, which can render a
page per request (development, or production without a bundle), adds that
page's own inline scripts to its response.

`CSP_TRUSTED_TYPES=true` puts `; require-trusted-types-for 'script';
trusted-types tylix default dompurify vue svelte-trusted-html angular
angular#bundler goog#html` at the end of the strict policy, wherever that goes
(with `CSP_STRICT=report` it is only reported; with a custom `CSP_POLICY` or
`CSP_STRICT=off` it does nothing). The page runtime makes the `tylix`
policy: its own markup and script files pass through it, and so does
`{{@html}}` with `sanitizeHtml()` or `trusted()`. Off by default: a script
of the app's own that sets `innerHTML` from a string stops working.

## Other security headers

Every response carries `X-Content-Type-Options: nosniff`,
`Referrer-Policy: strict-origin-when-cross-origin`, `X-Frame-Options: DENY`,
`Permissions-Policy`, `Cross-Origin-Opener-Policy: same-origin-allow-popups`
and `Cross-Origin-Resource-Policy: same-origin`, unless the route set its own.

| Setting | Header |
|---|---|
| `CROSS_ORIGIN_RESOURCE_POLICY` | `same-origin` (default), `same-site`, `cross-origin`; `off` sends none |
| `HSTS_INCLUDE_SUBDOMAINS=true` | `Strict-Transport-Security: max-age=31536000; includeSubDomains` |
| `HSTS_PRELOAD=true` | `Strict-Transport-Security: max-age=31536000; includeSubDomains; preload` |

`Strict-Transport-Security` is sent over HTTPS only (or
`X-Forwarded-Proto: https` with `TRUST_PROXY=true`); by default it is
`max-age=31536000`.

## Client navigation

With `navigation: 'client'` in `tylix.config`, the page runtime installs a
click handler: a link to another page of the app fetches that
URL with `fetch()` (`Accept: text/html`, no `Sec-Fetch-Dest: document`),
reads the props block, the page script's `src`, the title and
`<style data-tylix-style>` from the answer, loads the page script, and
swaps the page in place. It only does so when the answer is
`text/html` and loads the same two shared files (and stylesheets) as the
current page; anything else is loaded normally. A server needs nothing
more than the rules above: pages for any `GET`, and anything else (a
`404`, an error) as it would answer a script.

## Client navigation

- [guards.md](guards.md): how a server checks a page's `permissions` block when client navigation asks for the page.
- [navigation-data.md](navigation-data.md): `/_tylix/nav`, a page's data for client navigation when the app has `ssr`.
