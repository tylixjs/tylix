# @tylix/router

**Preview.** The Tylix router: one routing model for native `.tyx` pages, React, Vue, Svelte and Angular, on the Node, Rust and Go backends. The plan is in [docs/roadmap/ROUTER.md](../../docs/roadmap/ROUTER.md).

It has the matcher, redirects and the client navigation engine. The framework adapters and route data come in later steps.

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

The engine behind client navigation: links, history, scroll restoration, prefetch, View Transitions (skipped with reduced motion), leave guards, superseding, focus and the title announcement. `.tyx` pages use it with `navigation: { mode: 'client', engine: 'router' }` in tylix.config. The framework adapters will use it in later steps.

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
