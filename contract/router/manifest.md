# Route manifest, version 1

One description of an app's routes: its pages and its API routes, in the
order a server matches them: API routes, then redirects, then pages. `tylix routes:export` writes it,
`tylix routes --json` prints it, and the page bundle's `pages` entries
carry the same page fields (`contract/pages/README.md`). The DevTools, the
language server and the typed routes (RT7) will read it.

The pages come from `app/pages`, so they are the same whatever the
backend. The API routes come from the backend: the Node app as it registers
them, or a Rust or Go binary's `TYLIX_DESCRIBE` description
(`contract/describe`).

```json
{
  "version": 1,
  "pages": [
    {
      "id": "posts.show",
      "path": "/posts/:id",
      "params": ["id"],
      "page": "posts/[id].tyx",
      "source": "app/pages/posts/[id].tyx",
      "layouts": ["_layout.tyx"],
      "title": "A post",
      "meta": { "id": "posts.show", "transition": "fade" },
      "permissions": ["posts.view"],
      "needs": ["Auth"],
      "prefetch": ["Posts.latest"],
      "idFrom": "meta"
    },
    { "id": "home", "path": "/", "params": [], "page": "Home.tyx", "...": "...", "alias": "home" }
  ],
  "redirects": [
    { "from": "/old-posts/:id", "to": "/posts/:id", "status": 301, "target": "posts.$id" }
  ],
  "api": [
    { "method": "GET", "path": "/api/posts/:id", "params": ["id"], "auth": false, "permissions": [], "source": "routes" }
  ]
}
```

## Pages

`pages` lists every page route **in match order**: the ranking in
`README.md` (fewer params first, then file order), then `Home.tyx` again at
`/`. API routes are matched before every page.

| Field | Meaning |
|---|---|
| `id` | The route ID. From the file (`README.md`, "Page files") unless the page's `meta` section sets `id "..."`: dot-separated words of letters, digits, `_`, `$` and `-`. IDs are unique; the alias entry shares its page's ID. |
| `path` | The route (`/posts/:id`). |
| `params` | The path's `:name` segments, in order. |
| `page` | The file, relative to `app/pages`, with `/`. |
| `source` | The file, relative to the app, with `/`. |
| `layouts` | The layouts the page renders in, outermost first, relative to `app/pages`: the nearest `_layout.tyx`, and the ones it is nested in (README.md, "Layouts"). |
| `title` | The page's `title`, or `null`. |
| `meta` | The page's `meta` section: keys to strings, numbers, booleans or durations (`"10m"`). |
| `permissions` | The page's `permissions` section: what the viewer must have. |
| `needs` | The page's `needs` section: capabilities, `Auth` among them. |
| `prefetch` | The page's `prefetch` section, as `Capability.member`. |
| `idFrom` | `"file"`, `"meta"` or `"table"`: where the ID came from. |
| `alias` | Only on the second entry of a page served at two paths: the ID it repeats. |

The page bundle's entries have `id`, `source`, `layouts`, `title` (when not
`null`), `meta`, `permissions`, `needs`, `prefetch` and `alias`, next to
its own `route`, `file` and `params`.

## Redirects

`redirects` lists `router.redirects` (README.md, "Redirects"), the valid ones, in order, with `to` as a path. `target` is the route ID it was written as, when it was one. Absent when there are none. The page bundle carries them too, as `{ from, to, status }`, for servers.

## Rules

`rules` lists `router.rules` (README.md, "Route rules"), the valid ones, in the form servers read: one entry per path, with `index` the rule's place in the config. Absent when there are none. `tylix routes:explain` shows the settings a URL gets.

## API routes

`api` lists the API routes in registration order (first registered wins).
Absent with `--pages`.

| Field | Meaning |
|---|---|
| `method` | `GET`, `POST`, `PUT`, `PATCH` or `DELETE`. |
| `path` | The pattern (`/api/posts/:id`). |
| `params` | Its `:name` segments. |
| `auth` | Whether a login is required. |
| `permissions` | The permissions its guards require (Node only, for now). |
| `source` | Where it was registered: `routes` (app/routes), `auth`, `feature`, `plugin`, or the compiled backend (`rust`, `go`). |

## Problems

`tylix routes:check` reports, with file, line and column where there is
one (`--format=github` for annotations); `tylix check` reports the page
errors in the page and the rest as warnings; `tylix doctor` gives the first
one.

| Code | Severity | When |
|---|---|---|
| `duplicate-id` | error | Two pages have the same ID (at the later one's `meta id`, or line 1). |
| `bad-id` | error | `meta id` is not a route ID. |
| `page-error` | error | The page doesn't parse. |
| `path-absolute`, `empty-param`, `duplicate-param` | error | As in `README.md`, "Validation". |
| `unreachable` | warning | An earlier page matches every URL this one does (`/a/:id` before `/a/:slug`). |
| `shadowed-by-api` | warning | A `GET` API route matches every URL of this page. |
| `api-unreachable` | warning | An earlier API route of the same method matches every URL this one does. |
| `to-path`, `to-param`, `status`, `loop`, `unknown-id` | error | A redirect that can't be used (README.md, "Redirects"). |
| `chain`, `shadowed-by-redirect`, `redirect-shadowed-by-api` | warning | A redirect to another redirect, a page a redirect hides, a redirect an API route hides. |
| `rules-type`, `rule-type`, `rule-key`, `rule-path`, `rule-method`, `rule-cache`, `rule-rate`, `rule-body`, `rule-empty` | error | A rule that can't be used (README.md, "Route rules"). |
| `plugin-protected` | error | A plugin route that was not registered (README.md, "Plugin routes"). |
| `offline-guarded` | error | `meta offline` on a page that needs a signed-in visitor (README.md, "Offline pages"). |
| `cache-public-guarded` | error | A rule's shared-cache `Cache-Control` on a page or `GET` API route that needs a signed-in visitor. |

`tylix routes:check --compare` matches sampled URLs with both the way
pages have always been served (`contract/pages`: the list scanned in order)
and `@tylix/router`, and fails on any difference.

## Goldens

`golden/` holds `tylix routes --json` for `contract/http/fixture` on Node
(`packages/cli/src/commands/routes.test.js`) and for the Rust and Go
starters (`e2e/backend.mjs`). `TYLIX_UPDATE_GOLDEN=1` rewrites them; the
Rust and Go starters must list the same pages.
