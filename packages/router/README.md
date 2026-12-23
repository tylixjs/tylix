# @tylix/router

The Tylix router: one routing model for native `.tyx` pages, React, Vue, Svelte and Angular, on the Node, Rust and Go backends. The plan is in [docs/roadmap/ROUTER.md](../../docs/roadmap/ROUTER.md).

It has the matcher, redirects, the client navigation engine, and routers for React, Vue, Svelte and Angular apps.

- Zero dependencies.
- The matching rules are a contract with shared vectors, in [contract/router](../../contract/router). Every backend must pass them.
- `@tylix/core`'s server router already matches through it.

```js
import { createMatcher } from '@tylix/router/match'

const matcher = createMatcher([
  { id: 'posts.index', path: '/posts' },
  { id: 'posts.new', path: '/posts/new' },
  { id: 'posts.$id', path: '/posts/:id' },
])

matcher.match('/posts/7')              // { route: { id: 'posts.$id', ... }, params: { id: '7' } }
matcher.match('/posts/new')            // posts.new: the earliest route that fits wins
matcher.match('/posts/%E0%A4%A')       // { route, params: null, error: 'bad-escape' }: answer 400
matcher.match('/posts/')               // null: a trailing slash is another path
matcher.href('posts.$id', { id: 7 })   // '/posts/7'
matcher.href('posts.index', {}, { page: 2 }) // '/posts?page=2'
```

Also exported:
- `parseLocation(url)` returns `{ pathname, search, hash, query }`.
- `parseQuery` and `stringifyQuery` read and write query strings.
- `buildPath(pattern, params, search)` builds a URL from a pattern.
- `pageRoute(file)` and `pageRouteId(file)` give a page file's route and route ID: `posts/[id].tyx` becomes `/posts/:id` and `posts.$id`.
- `rankPages` puts folder pages in matching order.
- `validateRoutes` reports problems in a route table.
- `RouteTree` is the low-level tree that the matcher and core's server router use.
- `validateRedirects` and `createRedirects` check and answer `router.redirects` (from tylix.config): `createRedirects(list).match('/old/7', '?a=1')` gives `{ status, location }`.

## Navigation: `@tylix/router/native`

The engine behind client navigation: links, history, scroll restoration, prefetch, View Transitions (skipped with reduced motion), leave guards, superseding, focus and the title announcement. `.tyx` pages use it with `navigation: { mode: 'client', engine: 'router' }` in tylix.config, and the framework routers below are built on it.

```js
import { createNavigator } from '@tylix/router/native'

const navigator = createNavigator({
  fetch: (href, { signal }) => fetch(href, { signal }).then((res) => res.text()),
  prepare: (html, url) => ({ url: url.href, show: async (nav) => { await nav.commit(() => render(html), true); nav.shown(); return true } }),
})
navigator.install()

const result = await navigator.navigate('/posts/7')   // { status: 'completed', url }
const unblock = navigator.block(() => form.dirty)    // a leave guard
```

`navigate()` resolves to one of `completed`, `redirected`, `cancelled`, `blocked`, `superseded`, `failed` or `reloaded`. Window gets `tylix:beforenavigate`, `tylix:navigate` and `tylix:navigateerror`.

## Hosted frontends: `@tylix/router/react`, `/vue`, `/svelte`, `/angular`

Apps with `frontend: { router: "tylix" }` in tylix.config (every new app) route by their files: every file in `app/views/pages` is a page, and its path is its URL, by the same rules as `.tyx` pages. `pages/Index.jsx` is `/`, `pages/posts/[id].jsx` is `/posts/:id`. `_layout` files wrap the pages, `_not-found` shows for a URL no page has, and `errors/` and `components/` folders hold no pages. The server reads the same folder, so it knows which URLs are pages (`router.strictNotFound` answers the others with a 404) and which pages need a signed-in visitor.

A page module exports its component as `default`, plus optional plain data:

```jsx
// pages/posts/[id].jsx
export const meta = { title: 'Post', auth: true }           // auth: the server protects it too
export const needs = ({ params }) => ({ post: `/api/posts/${params.id}` }) // loaded before it shows

export default function Post() {
  const { post } = useRouteData()        // { ok, status, data, error } per entry
  return <h1>{post.data.title}</h1>
}
```

Each adapter is the same core (`@tylix/router/client`, `createRouter`) with the framework's own names:

| | React | Vue | Svelte | Angular |
|---|---|---|---|---|
| Provide | `<RouterProvider router>` | `app.use(router)` | `setRouter(router)` | `provideTylixRouter(router)` |
| Render the page | `<Outlet />` | `<RouterView />` | `useView()` store | `injectPage()` + `NgComponentOutlet` |
| Links | `<Link>`, `<NavLink>` | `<RouterLink>` | `<a href>` | `<a href>` |
| Params, search | `useParams()`, `useSearch()` | `useRoute()`, `useParams()`, `useSearch()` | stores | signals (`injectParams()`, `injectSearch()`) |
| Leave guard | `useBlocker(when)` | `useBlocker(when)` | `useBlocker(when)` | `injectBlocker(when)` |

```js
// main.jsx
import { createRouter, pages, RouterProvider } from '@tylix/router/react'

const router = createRouter({ pages: pages(import.meta.glob(['./pages/**/*.jsx', '!./pages/errors/**'])) })
router.ready().then(() => createRoot(root).render(<RouterProvider router={router}><App /></RouterProvider>))
```

### Forms before the page is ready

On a server-rendered page, what a visitor types before the scripts have run stays: the React, Vue and Angular adapters put it back once the framework has taken over, with the `input`, `change` and `click` events typing fires, so your state has it too (Svelte does this itself). There is nothing to call. For a page you hydrate without an adapter, `keepTyped()` from `@tylix/router/typed` does it: call it right before, and the function it returns right after.

### Search params and typed routes

A page can say what its query string holds. The router then hands it typed values, with the defaults filled in:

```jsx
// pages/posts/Index.jsx
export const search = {
  page: { type: 'integer', default: 1, min: 1 },   // ?page=2 → 2; ?page=0 → 1, with the message in searchErrors
  status: ['active', 'draft'],                      // one of these strings
  tags: 'string[]',                                 // ?tags=a&tags=b → ['a', 'b']
}

export default function Posts() {
  const [search, setSearch] = useSearch()           // { page: 1, tags: [], ... }
  return <button onClick={() => setSearch({ page: search.page + 1 })}>Next</button> // ?page=1 is left out of the URL
}
```

A rule is a type name (`string`, `integer`, `number`, `boolean`, each with `[]` for a list), a list of allowed strings, or `{ type, default, min, max, minLength, maxLength, oneOf }`. The messages are `@tylix/shared/validation`'s. `normalizeSearchRules`, `parseSearch` and `serializeSearch` are exported for use elsewhere.

The Tylix CLI writes `app/views/router.generated.ts` (`.d.ts` in a JavaScript app) from the pages. It registers them with `@tylix/router/client`, so TypeScript checks route IDs, params and search wherever the app links:

```tsx
router.href('posts.$id', { id: 7 })          // '/posts/7'
router.href('posts.$id')                      // error: needs { id }
<Link to="post.index">                        // error: no such page
navigate({ to: 'posts.index', search: { status: 'gone' } }) // error: not an allowed value
navigate(nextPath(search.next))               // fine: a string only known at run time
const [search] = useSearch<'posts.index'>()   // { page: number; status?: 'active' | 'draft'; tags: string[] }
```

`tylix check` reports the same mistakes in JavaScript, `.vue` and `.svelte` files.

Native `.tyx` pages use the same rules in a `search` section, and `href()` / `navigateTo()` take route IDs (`@tylix/router/search` is what the compiler puts in those pages).

On the server, `createRouter({ pages, url, load })` resolves the page and its `needs` for one request (`router.ready()`, then `router.redirect` or `router.serverData()`). The router hands plain clicks on any same-site link to the navigation engine. That gives prefetch on hover, scroll restoration, focus on the new page, and View Transitions (`viewTransitions: true`). A page whose code fails to load after a deploy reloads the app. The frameworks are optional peer dependencies: an app installs only its own.
