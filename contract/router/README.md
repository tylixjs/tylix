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
