# @tylix/router

**Preview.** The Tylix router: one routing model for native `.tyx` pages, React, Vue, Svelte and Angular, on the Node, Rust and Go backends. The plan is in [docs/roadmap/ROUTER.md](../../docs/roadmap/ROUTER.md).

This first release has the matcher. Navigation, the framework adapters and route data come in later steps.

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
