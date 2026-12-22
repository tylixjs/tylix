# Router contract, version 1

How a Tylix server or browser matches a URL against a route table. This is part of the router plan, [docs/roadmap/ROUTER.md](../../docs/roadmap/ROUTER.md) (step RT1).

Every implementation must give the answers in `vectors.json`:

- `@tylix/router/match`
- `@tylix/core`'s server `Router`
- The Rust crate `tylix-router` and the Go package `go.tylix.dev/router`, which the Rust and Go page servers match through (RT3)
- The framework adapters (RT6)

`node contract/router/run.mjs` (`--only node,rust,go`) runs every implementation against every case; `cargo test -p tylix-router` and `go test ./router` check the same.

`scripts/router-vectors.mjs` writes that file. The expected answers are written in the script by hand, and the script fails if the JS matcher disagrees with any of them. `npm run test:contract` runs it with `--check`.

The route manifest that `tylix routes` prints and the page bundle carries is in [manifest.md](manifest.md) (step RT2).

These rules describe what Node, Rust and Go already did before the router existed: no app changes behavior. Once released, they are permanent (gate RG2). Anything new, such as redirecting `/posts/` to `/posts`, comes as an explicit, opt-in addition.

## Matching (`matching`)

- **The input is a path without its query or hash.** See `location` below for how a request target is split.
- **The path and each pattern are split on `/`.** `/` gives the segments `["", ""]`, and `/posts` gives `["", "posts"]`.
- **Nothing is normalized.**
  - A trailing slash (`/posts/`), a doubled slash (`//posts`) and a different case (`/Posts`) are all other paths than `/posts`.
  - Static segments are compared as written, still percent-encoded: the pattern `/caf%C3%A9` and the pattern `/café` match different requests.
- **A `:name` segment matches any non-empty segment.** Every other segment matches only its own text.
- **The route table is ordered.** Of the routes that fit a path, the earliest wins. A later route with the same shape never wins. A static route listed after a param route that covers it never wins either.
- **Params are decoded with `decodeURIComponent` after the match.** `/posts/a%2Fb` gives `{ id: "a/b" }`. `+` stays `+`.
- **A bad percent escape in a matched route's param** (`%`, `%zz`, an incomplete or invalid UTF-8 sequence) gives that route with `error: "bad-escape"`, and servers answer 400. It never falls through to a later route, and matching never throws.

In `vectors.json`, each case's `expect` is one of:

- `null`: no route.
- `{ route, params }`: `route` is the index in `routes`, and `params` maps each name to its decoded value.
- `{ route, error: "bad-escape" }`.

## Building paths (`building`)

- **`buildPath(pattern, params, search)` puts each param through `encodeURIComponent`.** A missing, `null` or empty param is an error; `0` is a value.
- **`search` can be an object or a string.**
  - As an object, it is written like `application/x-www-form-urlencoded` (`URLSearchParams`): a space is `+`, a list is the key repeated, and `null` and `undefined` are left out.
  - As a string, it is used as written, with a `?` added if it has none.

## Locations (`location`)

`parseLocation(target)` splits a request target or an absolute URL into `{ pathname, search, hash, query }`:

- `search` keeps its `?` and `hash` its `#`. Both are `""` when absent or empty.
- An empty path is `/`.
- `pathname` stays percent-encoded.
- `query` is read as `application/x-www-form-urlencoded`, as `URLSearchParams` reads it:
  - `+` is a space.
  - A bad escape stays as written.
  - Invalid UTF-8 becomes U+FFFD.
  - Empty pairs are skipped.
  - A key without `=` has the value `""`.
  - A key given more than once is a list, in order.
  - `__proto__` is a key like any other.

## Page files (`pages`)

A page file under `app/pages` (or `app/views/pages`) gives a route and a route ID:

| File | Route | ID |
|---|---|---|
| `Index.tyx` | `/` | `index` |
| `posts/Index.tyx` | `/posts` | `posts.index` |
| `posts/[id].tyx` | `/posts/:id` | `posts.$id` |
| `posts/[id]/Edit.tyx` | `/posts/:id/edit` | `posts.$id.edit` |

- Static segments are lowercased.
- `Index` is left out of the route only when it is the last segment.
- Either slash separates folders.
- The extension (`.tyx`, `.tsx`, `.jsx`, `.ts`, `.js`, `.vue`, `.svelte`) is dropped.
- Catch-all segments (`[...slug]`) are not part of version 1.
- **Groups.** A folder whose name starts with `_` (`_marketing/`) adds nothing to the route or the ID: `_marketing/About.tyx` is `/about`, ID `about`. It groups pages under a layout, a not-found page or a table entry of their own. (Before RT8 such a folder was a segment, `/_marketing/about`.) `_layout`, `_not-found` and `_loading` are files, never groups.

## Ranking folder pages (`ranking`)

Folder pages are matched in this order:

1. Fewer params first, so `/posts/new` comes before `/posts/:id`.
2. Among routes with the same number of params, discovery order: file names sorted by UTF-16 code units, folders walked depth first.

This is the order the CLI writes into the page bundle and registers in the server router, so Node, Rust and Go match pages identically.

## Validation (`validation`)

| Code | Severity | When |
|---|---|---|
| `path-type` | error | the route has no string `path` |
| `path-absolute` | error | the path doesn't start with `/` |
| `empty-param` | error | a `:` without a name |
| `duplicate-param` | error | a param name used twice in one path |
| `duplicate-id` | error | two routes with the same `id` (reported on the later one) |
| `unreachable` | warning | an earlier route matches every path this one does |

`duplicate-id` and `unreachable` also carry `other`: the index of the earlier route. The vectors check `index` and `code` only.

`createMatcher` refuses a table with errors and allows warnings, as folder apps have always been allowed to have them. `tylix routes:check` reports the warnings ([manifest.md](manifest.md), "Problems").

## Redirects (`redirects`)

`router.redirects` in `tylix.config`: an ordered table of `{ from, to, status }`. A server applies it to `GET` and `HEAD` requests that no API route took, **before** pages.

- `from` is a pattern, matched by the rules above: the earliest redirect whose `from` fits wins.
- `to` is a path pattern on the same site: it starts with `/`, not `//`, and has no `\`, `?` or `#`. Every `:name` in it must be a param of `from`. A route ID (`posts.$id`) is turned into its page's path by the CLI, so servers only see paths.
- `status` is 301, 302, 303, 307 or 308; 302 when absent.
- The answer has that status, an empty body and `Location`: `to` with each `:name` replaced by the segment `from` took for it, **as written** (still percent-encoded; a bad escape is no error here), followed by the request's query string. In that text, every byte outside `A-Z a-z 0-9 - . _ ~ ! $ & ' ( ) * + , ; = : @ %` (plus `/` and `?` in the query string) is percent-encoded, so a `\` can never turn the path into `//host`.

The vectors give a table and request targets (a path and a query string), each with the expected `{ status, location }` or `null`. `contract/http` checks the same on the fixture app (`http.redirects.*`), byte for byte on every backend.

Checked by the CLI, never by servers (`tylix routes:check`, `tylix build`): `to-path`, `to-param`, `status`, `loop` (it leads back to itself) and `unknown-id` are errors; `unreachable`, `chain` (it leads to another redirect), `shadowed-by-redirect` (a page it hides) and `redirect-shadowed-by-api` are warnings. A server leaves out a redirect it can't use safely.

## Route rules (`rules`)

`router.rules` in `tylix.config` declares settings per route, applied by every backend to every request whose path a rule covers (API routes, pages, files):

```js
router: {
  rules: [
    { path: '/api/uploads', methods: ['POST'], bodyLimit: '20mb', rateLimit: '10/m' },
    { path: '/docs/**', cache: 'public, max-age=300' },
  ],
}
```

| Key | Meaning |
|---|---|
| `path` | A pattern or a list of them, as `frontend.protected` has them: `/x` exactly, `/x/*` one non-empty segment below `/x`, `/x/**` `/x` and everything below it, `:name` any one non-empty segment. Matched against the raw path (still percent-encoded, no query string) with trailing slashes removed (except `/`), so `/api/uploads/` can't step around a limit. |
| `methods` | The methods it covers (all when absent). `GET` covers `HEAD`. |
| `cache` | The `Cache-Control` of a `GET` or `HEAD` answer with status 200 to 299 or 304. It replaces whatever the route or server set. Or `{ server, stale, control }`: server-rendered pages are kept in the app's store for `server` (at least `"1s"`), then `stale` longer while the next one is rendered (`contract/pages/README.md`, "Page cache"); `control` is the `Cache-Control`, when given. The two are separate settings: a rule with only `server` leaves the `Cache-Control` to a later rule. |
| `rateLimit` | `"count/window"` (`"20/m"`, `"5/10s"`; `s`, `m`, `h`, `d`) or `{ max, window }`. At most `max` requests per client address in any `window`, per rule. With the memory store the count is a sliding window in each server process; with a shared store (`STORE_DRIVER` database or redis, the default database) every worker and server counts together in fixed windows, under the store key `ratelimit:rule:<index>:<client>:<window start in ms>` (expiring with the window), and a store that can't be reached lets the request through. Per rule: the paths of one rule share a count, and each rule keeps its own (a rule with a short window never clears a longer one's). One more is answered `429` with `Retry-After` (whole seconds, at least 1) and `{"error":"Too many requests"}`, before the route runs. |
| `bodyLimit` | The largest request body, in place of `MAX_BODY_BYTES`: a size (`"20mb"`, `"512kb"`, 1024-based) or bytes, at most `1gb`. Over it, the answer is the usual `413`. |

For each setting, the **first** rule that covers the request and sets it wins, so a broad rule goes last. The client address is the one the server logs (`X-Forwarded-For` only with `TRUST_PROXY=true`).

The CLI checks the rules (`tylix routes:check`, `tylix build`): `rules-type`, `rule-type`, `rule-key`, `rule-path`, `rule-method`, `rule-cache`, `rule-rate`, `rule-body` and `rule-empty` are errors, and so is `cache-public-guarded`: a `cache` with `public` or `s-maxage` on a page with `permissions` or `meta auth`, or on a `GET` API route that needs a login.

**Servers** read the result, not the config. Node normalizes `tylix.config` itself (`@tylix/router/rules`); the Rust and Go servers read `config.router.rules` in `.tylix/config.json`, which `tylix dev` and `tylix build` write before every backend build (and a release binary embeds): `[{ path, methods, cache, serverCache: { ttlMs, staleMs }, rateLimit: { max, windowMs }, bodyLimit, index }]`, one entry per path, `methods` upper-case (`HEAD` added to `GET`) or absent, sizes in bytes, windows in milliseconds, and `index` the rule's place in the config (the count's key). Rules with mistakes are not written.

The vectors give rules in that form and requests (`method`, `target`), each with the settings that apply: `{ cache, serverCache, rateLimit: { max, windowMs, index }, bodyLimit }`, absent ones left out. `contract/http` checks `429`, `413` and `Cache-Control` on the fixture app (`http.rules.*`).

## Sitemap

`sitemap` in `tylix.config` (`true`, or `{ baseUrl, exclude, robots }`) gives the app a `sitemap.xml` and a `robots.txt`, made by the CLI from the route table; servers only serve files.

- **Listed pages.** Every page route with no `permissions`, no `meta auth` and no `meta sitemap false` (or `meta noindex true`), in route order. A page with params is listed once for each entry of its `export.paths` (below), and never by its pattern. `Home.tyx` is listed at `/` only. `exclude` takes coverage patterns (as rules do) or regular expressions.
- **Entries.** `<loc>` is `baseUrl` (else `app.url`; one of them is required) plus the path, XML-escaped. `meta priority` (0 to 1) and `meta changefreq` (`always` ... `never`) add those elements. Past 50,000 URLs, `sitemap.xml` is a `<sitemapindex>` of `sitemap-1.xml`, `sitemap-2.xml`, ...
- **robots.txt.** `User-agent: *`, `Disallow: /api/`, and a `Sitemap:` line with the sitemap's address. `robots` may give the file's own text (the `Sitemap:` line is added unless it has one) or `false` for none.
- **`export.paths` per route.** An object from route ID (or path) to a list of params, or a function returning one (it may be async; it runs in `tylix build`): `{ 'posts.$id': async () => (await Post.all()).map((p) => ({ id: p.id })) }`. A page with one param may list plain values. `tylix export` exports the same paths. The list and function forms (URLs) still work for the export.

`tylix build` writes the files into `.tylix/public/`. **Every server serves `.tylix/public/` like `public/`, right after it** (and before a hosted frontend's `dist/client`), so a file the app has in `public/` wins; a release binary embeds the folder. `tylix dev` makes the files on each request, with the request's host when no address is set. `contract/http` checks them on the fixture (`http.sitemap.*`).

## Offline pages

A page with `offline true` in its `meta` (`export const meta = { offline: true }` in a hosted frontend) works offline when the app has `pwa` in `tylix.config`. Only public pages: one with `permissions` or `meta auth` is an `offline-guarded` error (`tylix routes:check`) and is left out.

- The CLI writes the pages into the service worker's config (`offlinePages`): paths of pages without params (`urls`) and a regular expression per page with params (`patterns`, `:name` as `[^/]+`). The worker is built once, so every backend serves the same one (`http.pwa.offline-pages`).
- The worker keeps an anonymous copy of each page: fetched **without cookies**, so it never holds a signed-in visitor's data, and not kept when the answer is not HTML or says `no-store`. Pages in `urls` are fetched when the worker installs; the others after a visit, refreshed at most every five minutes while online.
- Online, a navigation goes to the network as before. When the network fails, an offline page gets its copy; any other page gets the offline page. Client navigation that fails falls back to a document load, which the worker answers.

## Plugin routes

A plugin's `routes()` hook registers API routes on the Node server, after the app's own and auth's and before pages (the first match wins, so the app always wins a tie). A plugin route is **not registered**, with a warning at startup and a `plugin-protected` error in `tylix routes:check`, when it could answer for something it must not:

- a route of the app's that needs a login or permissions, of the same method, when the two patterns could match one URL (each segment equal, or a param on either side): a plugin uses its own prefix;
- a page of the app's with `permissions` or `meta auth`, for a `GET` route (the page guard would never run);
- Tylix's own paths, served after plugin routes: `/_tylix/...`, `/health`, `/ready`, `/metrics`, `/sw.js`, `/manifest.webmanifest` (any pattern that could match them, such as `/:slug`), and auth's: a route under `/api/auth/` or `/api/_tylix/`, or `/api/me` itself.

The Rust and Go servers have no plugin hooks. A plugin's routes are checked in the order it registers them.

## Locale prefixes (`locales`)

With `i18n: { prefix: true }` in `tylix.config` (and translations in `app/lang`), page URLs carry the locale: `/fr/about` is the page `/about` in `fr`, and the default locale has no prefix. With `prefix: 'all'`, every locale has one (`/en/about`). The locales are `i18n.locales` (else the `app/lang` files) and the default is `i18n.default`.

For a `GET` or `HEAD` request that no API route, redirect or file took, a server finds the page like this (`matchLocalized`):

1. When the path's first segment is one of the locales (exactly; `pt-br` is not `pt-BR`), its rest (`/fr` and `/fr/` give `/`) is matched against the pages. A page there is served in that locale, unless the locale is the default and the default has no prefix: then the answer is `301` to the rest, query string kept (`/en/about?x=1` -> `/about?x=1`).
2. Otherwise the path is matched as written (so a page of the app's own at `/fr/legal` still works). With `prefix: 'all'` and no locale segment, a page there is answered `302` to the default locale's URL (`/about` -> `/en/about`, `/` -> `/en`).
3. No page: the not-found lookup on the path as written, as before.

A redirect's `Location` is escaped as a redirect built from the request is (each segment and the query string; a `\` becomes `%5C`), so it can never point off-site. A bad escape in the rest is a `400`, as for any page. API routes and files never carry a locale. The page bundle's `localePrefix` (`{ locales, default, mode }`, `mode` `except-default` or `all`) tells Rust and Go; Node reads the config.

In the page, the URL decides the locale (before the `tylix_locale` cookie and the browser's languages), on the server render too (`<html data-tylix-locale-prefix>`); `href()` gives the page in the current locale, `setLocale()` goes to the page's URL in the new one, and client navigation between locales updates `t()` everywhere, layouts included. The sitemap lists every page once per locale.

The vectors give the settings, a route table and request targets, each with `{ route, params, locale }` (or `error: "bad-escape"`), `{ redirect: { status, location } }` or `null`. `contract/http` checks them on the fixture (`http.locales.*`). Hosted frontends don't have locale prefixes yet.

## Layouts

A page renders in the nearest `_layout` file in its folder or above it, as it always did.

- **Nested layouts.** A layout that asks for it renders inside the nearest layout above its own folder: in `.tyx`, `nested true` in the layout's `meta` section; in a hosted frontend, `export const meta = { nested: true }` from the layout module. That layout may ask in turn, so a page has a chain of layouts, outermost first. Without it, a layout replaces the ones above it (the behavior before RT8).
- Between two pages, the layouts both chains share from the outside in stay mounted; the rest are replaced.
- The manifest's `layouts` and the page bundle's `layouts` list the chain, relative to the pages folder.

## Route table

An app may list its pages in `router.routes` (`tylix.config`) instead of letting folders name them. Then the table is the page routes, in its order (the earliest route that fits wins, with `unreachable` warnings as for any table), and folder pages that it doesn't list are not routes. Not-found and error pages still come from the folders.

| Key | Meaning |
|---|---|
| `page` | The page file, relative to the pages folder, with or without its extension. |
| `path` | The route. In `children`, a path that doesn't start with `/` is joined to the parent's (`''` is the parent's own). |
| `id` | The route ID; the page file's ID when absent. |
| `layout` | A layout file, a list (nested, outermost first), or `null` for none. Absent: the folders decide (above). |
| `meta`, `permissions` | Added to the page's own sections; for a `meta` key both name, the table's value wins. |
| `group` + `children` | Nesting without a segment: the group's `layout`, `meta` and `permissions` apply to every child. |
| `path` + `children` | Nesting with a segment. |

`@tylix/router/table` (`normalizeRouteTable`) turns the table into flat routes and its problems. A page keeps its own `search` section. Errors (`unknown-page`, `unknown-layout`, `path-type`, `page-and-children`, `group-children`, `entry-type`, `table-type`, `children-type`, `page-type`, `layout-type`, plus the validation codes above), and `page-conflict` (one page file listed twice with other layouts or permissions; servers compile a page file once) fail `tylix routes:check` and `tylix build`; unknown keys are warnings. Servers only see the result, in the page bundle. `tylix routes:export --table` writes the table a folder app's routes would need.
