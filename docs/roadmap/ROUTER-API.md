# Tylix Router: names and API sketches

Companion to `docs/roadmap/ROUTER.md`. Every example here is a design sketch for naming review, not final syntax or implemented code. Names are frozen at gate RG1.

## 1. Naming principles

1. Reuse what Tylix already has. `use*` hooks in React, Vue and Svelte (`useCan`, `usePwa`, `useHttpError`), `inject*` in Angular (`injectCan`, `injectPwa`, `injectHttpError`), the native global `navigateTo`, the events `tylix:beforenavigate` and `tylix:navigate`.
2. Keep React Router's names where the meaning is identical (`useNavigate`, `useParams`, `useLocation`, `Link`, `Outlet`). Less to learn, and the codemod is trivial.
3. Use Tylix words where Tylix differs. We have `needs`, `prefetch` and `permissions`, not "loaders", so the hook is `useRouteData`, not `useLoaderData`.
4. Same concept, same stem on every framework.
5. Do not collide with existing names: `routes` (the typed API client), `buildPath` (in `@tylix/client`), `navigateTo`, the browser's `location`.
6. Align events with the platform: the Navigation API uses `navigate` and `navigateerror`, so ours are `tylix:navigate` and `tylix:navigateerror`.
7. Page routes and API routes are different things. Tinker already splits them (`routes()` for API, `pages()` for pages). The router adds typed names in a separate generated file.

## 2. Concept names across frameworks

| Concept | React | Vue | Svelte | Angular | Native `.tyx` |
|---|---|---|---|---|---|
| Router object | `useRouter()` | `useRouter()` | `useRouter()` | `injectRouter()` | `router` (global) |
| Navigate | `useNavigate()` | `useNavigate()` | `useNavigate()` | `injectNavigate()` | `navigateTo()` (exists), `router.navigate()` |
| Path params | `useParams()` | `useParams()` | `useParams()` | `injectParams()` | `router.params` |
| Location | `useLocation()` | `useLocation()` | `useLocation()` | `injectLocation()` | `router.location` |
| Search params | `useSearch()` | `useSearch()` | `useSearch()` | `injectSearch()` | `router.search` |
| Matched routes | `useMatches()` | `useMatches()` | `useMatches()` | `injectMatches()` | `router.matches` |
| Route data | `useRouteData()` | `useRouteData()` | `useRouteData()` | `injectRouteData()` | the page's own `needs`/`prefetch` data |
| Navigation state | `useNavigation()` | `useNavigation()` | `useNavigation()` | `injectNavigation()` | `router.state` |
| Leave guard | `useBlocker()` | `useBlocker()` | `useBlocker()` | `injectBlocker()` | `tylix:beforenavigate` event |
| Prefetch | `usePrefetch()` | `usePrefetch()` | `usePrefetch()` | `injectPrefetch()` | `router.prefetch()` |
| Provider | `<RouterProvider>` | `app.use(router)` | `<RouterProvider>` | `provideTylixRouter()` | built in |
| Link | `<Link>` | `<Link>` | `<Link>` | `<a tylixLink>` | plain `<a href>` (exists) |
| Outlet | `<Outlet>` | `<RouterView>` | `<Outlet>` | `<tylix-outlet>` | the page mount (exists) |
| Typed path builder | `href()` | `href()` | `href()` | `href()` | `href()` |

`navigate` is the verb everywhere, with `replace` as an option. `push` (the Vue Router and Next name) is not a second method.

## 3. Route definition keys

Used in the explicit route table and in the manifest. They match the `.tyx` page sections where one exists.

| Key | Meaning |
|---|---|
| `id` | Stable name, for example `users.$id` or `users.show` |
| `path` | `/users/:id` |
| `page` | The page file, relative to `app/pages` (or `app/views/pages`) |
| `layout` | The layout in use, from `_layout` by default |
| `group` / `children` | Nesting without a path segment / with one |
| `redirect` | `{ to, status }` |
| `meta` | Title, description, transition, anything the page adds |
| `permissions`, `roles` | Same words as the `.tyx` `permissions` block and `@tylix/permissions` |
| `needs`, `prefetch` | Same words as the `.tyx` sections |
| `search` | Typed search params, using `@tylix/shared/validation` rules |
| `cache` | Route cache header settings (RT10) |

## 4. Route IDs

- Derived from the file path: `Index` is `index`, `users/Index` is `users.index`, `users/[id]` is `users.$id`, `blog/[...slug]` is `blog.$$slug`.
- A page may override its ID (mechanism decided in RT0). The override becomes the ID everywhere.
- API route IDs (`posts.show`) and page route IDs live in separate generated types, so they never collide.
- Generated files: `app/types/router.d.ts` for native pages, `app/views/router.generated.ts` for hosted frontends. They export `PageId`, `PageParams<Id>`, `PageSearch<Id>` and `href()`.

## 5. Examples

### 5.1 React: `useNavigate` and friends

```tsx
// app/views/pages/posts/Edit.tsx
import { useState } from 'react'
import {
  Link,
  useBlocker,
  useNavigate,
  useNavigation,
  useParams,
  useRouteData,
} from '@tylix/router/react'
import { routes } from '../../api.generated' // the typed API client
import PageLoading from '../../components/PageLoading'

export default function EditPost() {
  const navigate = useNavigate()
  const { id } = useParams<'posts.$id.edit'>()          // { id: string }
  const post = useRouteData<'posts.$id.edit'>()          // from the route's needs/prefetch
  const navigation = useNavigation()                     // { status: 'idle' | 'loading', to, from }
  const [title, setTitle] = useState(post.title)
  const dirty = title !== post.title

  // Ask before leaving with unsaved changes.
  const blocker = useBlocker(dirty)

  async function save() {
    const result = await routes.posts.update({ id }, { title })
    if (result.ok) {
      // typed: the route ID must exist and its params must match
      await navigate({ to: 'posts.$id', params: { id }, replace: true })
    }
  }

  if (navigation.status === 'loading') return <PageLoading compact />

  return (
    <form onSubmit={(e) => { e.preventDefault(); save() }}>
      <input value={title} onChange={(e) => setTitle(e.target.value)} />
      <button type="submit">Save</button>
      <Link to={{ to: 'posts.$id', params: { id } }}>Cancel</Link>

      {blocker.state === 'blocked' && (
        <p>
          You have unsaved changes.
          <button type="button" onClick={blocker.proceed}>Leave anyway</button>
          <button type="button" onClick={blocker.reset}>Stay</button>
        </p>
      )}
    </form>
  )
}
```

The forms of `navigate` (all return a promise of `{ status }`, where status is `completed`, `cancelled`, `redirected`, `blocked`, `failed` or `superseded`):

```tsx
const navigate = useNavigate()

await navigate('/posts/7')                                       // a path
await navigate({ to: 'posts.$id', params: { id: 7 } })          // typed route ID
await navigate({ to: 'products.index', search: { page: 2, status: 'active' } })
await navigate({ to: 'posts.index', replace: true })             // no new history entry
await navigate(-1)                                               // back
await navigate({ to: 'posts.index', transition: false })         // skip the View Transition
```

Search params and prefetch:

```tsx
import { useSearch, usePrefetch, Link } from '@tylix/router/react'

function Products() {
  const [search, setSearch] = useSearch<'products.index'>()
  // search: { page: number; status: string }, typed from the route's `search` rules
  const prefetch = usePrefetch()

  return (
    <>
      <button onClick={() => setSearch({ page: search.page + 1 })}>Next page</button>
      <Link
        to={{ to: 'products.show', params: { id: 3 } }}
        prefetch="intent"                       // 'intent' | 'viewport' | 'render' | 'none'
        onMouseEnter={() => prefetch({ to: 'products.show', params: { id: 4 } })}
      >
        Product 3
      </Link>
    </>
  )
}
```

The object form, for code that needs everything:

```tsx
const router = useRouter()
router.navigate({ to: 'posts.index' })
router.replace({ to: 'posts.index' })
router.back(); router.forward(); router.go(-2); router.reload()
router.prefetch({ to: 'posts.$id', params: { id: 7 } })
router.href({ to: 'posts.$id', params: { id: 7 } })   // '/posts/7'
router.state                                           // the navigation state
router.current                                         // { id, path, params, search, hash, matches }
```

### 5.2 Vue

```vue
<!-- app/views/pages/posts/Edit.vue -->
<script setup lang="ts">
import { ref, computed } from 'vue'
import { Link, useBlocker, useNavigate, useParams, useRouteData } from '@tylix/router/vue'
import { routes } from '../../api.generated'

const navigate = useNavigate()
const params = useParams<'posts.$id.edit'>()     // reactive: params.id
const post = useRouteData<'posts.$id.edit'>()    // reactive ref
const title = ref(post.value.title)
const dirty = computed(() => title.value !== post.value.title)
const blocker = useBlocker(dirty)                 // accepts a ref, a getter or a boolean

async function save() {
  const result = await routes.posts.update({ id: params.id }, { title: title.value })
  if (result.ok) await navigate({ to: 'posts.$id', params: { id: params.id }, replace: true })
}
</script>

<template>
  <form @submit.prevent="save">
    <input v-model="title" />
    <button type="submit">Save</button>
    <Link :to="{ to: 'posts.$id', params: { id: params.id } }">Cancel</Link>
    <p v-if="blocker.state === 'blocked'">
      Unsaved changes.
      <button type="button" @click="blocker.proceed()">Leave anyway</button>
      <button type="button" @click="blocker.reset()">Stay</button>
    </p>
  </form>
</template>
```

```ts
// app/views/main.ts
import { createApp } from 'vue'
import { createRouter, RouterView } from '@tylix/router/vue'
import { routes } from './router.generated'      // the route table from the manifest
import App from './App.vue'

createApp(App).use(createRouter({ routes })).mount('#app')
```

### 5.3 Svelte

```svelte
<!-- app/views/pages/posts/Edit.svelte -->
<script lang="ts">
  import { Link, useBlocker, useNavigate, useParams, useRouteData } from '@tylix/router/svelte'
  import { routes } from '../../api.generated'

  const navigate = useNavigate()
  const params = useParams<'posts.$id.edit'>()     // reactive: params.id
  const post = useRouteData<'posts.$id.edit'>()    // reactive: post.title
  let title = $state(post.title)
  const dirty = $derived(title !== post.title)
  const blocker = useBlocker(() => dirty)

  async function save() {
    const result = await routes.posts.update({ id: params.id }, { title })
    if (result.ok) await navigate({ to: 'posts.$id', params: { id: params.id }, replace: true })
  }
</script>

<form onsubmit={(e) => { e.preventDefault(); save() }}>
  <input bind:value={title} />
  <button type="submit">Save</button>
  <Link to={{ to: 'posts.$id', params: { id: params.id } }}>Cancel</Link>
  {#if blocker.state === 'blocked'}
    <p>
      Unsaved changes.
      <button type="button" onclick={blocker.proceed}>Leave anyway</button>
      <button type="button" onclick={blocker.reset}>Stay</button>
    </p>
  {/if}
</form>
```

### 5.4 Angular

```ts
// app/views/pages/posts/edit.ts
import { Component, computed, signal } from '@angular/core'
import {
  TylixLink,
  injectBlocker,
  injectNavigate,
  injectParams,
  injectRouteData,
} from '@tylix/router/angular'
import { routes } from '../../api.generated'

@Component({
  selector: 'app-edit-post',
  standalone: true,
  imports: [TylixLink],
  template: `
    <form (submit)="$event.preventDefault(); save()">
      <input [value]="title()" (input)="title.set($any($event.target).value)" />
      <button type="submit">Save</button>
      <a [tylixLink]="{ to: 'posts.$id', params: { id: params().id } }">Cancel</a>
      @if (blocker.state() === 'blocked') {
        <p>
          Unsaved changes.
          <button type="button" (click)="blocker.proceed()">Leave anyway</button>
          <button type="button" (click)="blocker.reset()">Stay</button>
        </p>
      }
    </form>
  `,
})
export default class EditPost {
  navigate = injectNavigate()
  params = injectParams<'posts.$id.edit'>()          // Signal<{ id: string }>
  post = injectRouteData<'posts.$id.edit'>()         // Signal<Post>
  title = signal(this.post().title)
  dirty = computed(() => this.title() !== this.post().title)
  blocker = injectBlocker(this.dirty)

  async save() {
    const result = await routes.posts.update({ id: this.params().id }, { title: this.title() })
    if (result.ok) await this.navigate({ to: 'posts.$id', params: { id: this.params().id }, replace: true })
  }
}
```

```ts
// app/views/main.ts
import { bootstrapApplication } from '@angular/platform-browser'
import { provideTylixRouter } from '@tylix/router/angular'
import { routes } from './router.generated'
import { App } from './app'

bootstrapApplication(App, { providers: [provideTylixRouter({ routes })] })
```

### 5.5 Native `.tyx`

Links already navigate without a reload when `navigation: "client"` is on. `navigateTo` stays. The additions are a `router` global and `href()`.

```tyx
page PostEdit

state
  title: ''
  saving: false

computed
  dirty() {
    return this.title !== router.data.title
  }

action
  async save() {
    this.saving = true
    const result = await useApi(`/api/posts/${router.params.id}`, {
      method: 'PUT',
      body: { title: this.title },
    })
    this.saving = false
    if (result.ok) {
      router.navigate({ to: 'posts.$id', params: { id: router.params.id }, replace: true })
    }
  }

template
  <form onsubmit="{{ save }}">
    {{#if router.state.status === 'loading'}}
      <p>Loading…</p>
    {{/if}}
    <input bind:value="{{ title }}" />
    <button disabled="{{ saving }}">Save</button>
    <a href="{{ href('posts.$id', { id: router.params.id }) }}">Cancel</a>
  </form>
```

Unsaved-change protection with the existing event (this works today; the router keeps it byte-compatible):

```js
window.addEventListener('tylix:beforenavigate', (event) => {
  if (formIsDirty && !confirm('Leave without saving?')) event.preventDefault()
})
```

Opting a link out of client navigation (exists today): `data-tylix-reload`, or `rel="external"`.

New event, for error reporting:

```js
window.addEventListener('tylix:navigateerror', (event) => {
  report(event.detail) // { url, from, trigger, error }
})
```

### 5.6 The explicit route table (optional source)

```ts
// tylix.config.ts
export default {
  navigation: { engine: 'router', mode: 'client', viewTransitions: true },
  router: {
    strictNotFound: true,                    // hosted frontends: unknown URLs answer 404 (opt-in)
    routes: [
      { id: 'home', path: '/', page: 'Index' },
      {
        group: 'dashboard',
        layout: 'DashboardLayout',
        permissions: ['dashboard.view'],
        children: [
          { id: 'dashboard.index', path: '/dashboard', page: 'dashboard/Index' },
          {
            id: 'products.index',
            path: '/dashboard/products',
            page: 'dashboard/products/Index',
            search: { page: 'number', status: 'string' },
          },
          { id: 'products.show', path: '/dashboard/products/:id', page: 'dashboard/products/Show' },
        ],
      },
    ],
    redirects: [{ from: '/old-products', to: 'products.index', status: 301 }],
  },
}
```

Folder apps need none of this. `tylix routes:export` writes this table from the folders.

### 5.7 CLI output (sketch)

```
$ tylix routes
TYPE      METHOD  PATH                      ID                    AUTH  SOURCE
page      GET     /                         index                 no    app/pages/Index.tyx
page      GET     /posts/:id                posts.$id             no    app/pages/posts/[id].tyx
page      GET     /dashboard                dashboard.index       yes   app/pages/dashboard/Index.tyx
redirect  GET     /old-products             -> products.index     -     tylix.config (301)
api       GET     /api/posts/:id            posts.show            no    app/routes/web.ts

$ tylix routes:explain /posts/7
Matched   posts.$id   (app/pages/posts/[id].tyx)
Params    { id: "7" }
Layouts   _layout.tyx
Guards    none
Lost to   (none)  also matches: posts/:slug  -> lost: same shape rule? no, more params

$ tylix routes:check --compare
Classic and router agree on 127 routes and 40 sampled URLs.
```

### 5.8 Server-side names

```
Node   import { createMatcher } from '@tylix/router/match'
       const matcher = createMatcher(routes)
       matcher.match('/posts/7')   // { route, params } or null
       matcher.href('posts.$id', { id: 7 })

Rust   tylix_router::Matcher::new(&routes)?.matches("/posts/7")

Go     m, err := router.New(routes)
       hit, ok := m.Match("/posts/7")
```

## 6. Contested names and recommendation

| Question | Options | Recommendation |
|---|---|---|
| Familiar or Tylix-specific | `useNavigate`, `useParams`, `Link`, `Outlet` (React Router) versus new names | Familiar for what is identical; Tylix names (`useRouteData`, `useBlocker`, `usePrefetch`) for what differs |
| `navigate` or `push` | `navigate`, `push`, `go` | `navigate` with `replace` as an option, and `back`, `forward`, `go(n)` on the router object |
| Route data hook | `useLoaderData`, `useRouteData`, `usePageData` | `useRouteData` (we have `needs` and `prefetch`, not loaders) |
| Path builder | `href()`, `route()` (Laravel), `pathFor()`, `buildPath()` | `href()`. `route()` reads as "the current route" in React and Vue. `buildPath` stays the low-level name in `@tylix/client` |
| Native global | `router`, `route`, `$route`, `location` | `router`. `location` shadows the browser global, and `route` clashes with Laravel's `route()` |
| Search hook | `useSearchParams` (React Router), `useSearch` (TanStack) | `useSearch`, returning typed values, with a setter that merges partial updates |
| Guard key | `beforeEnter`, `guard`, `permissions` | Declarative `permissions` and `roles` (same words as `.tyx` and `@tylix/permissions`). A function guard is `guard`, and is UX only |
| Provider | `RouterProvider`, `Router` | `RouterProvider` (React, Svelte), `createRouter` and `app.use` (Vue), `provideTylixRouter` (Angular, since `provideRouter` is Angular's) |
| Angular link | `<tylix-link>`, `<a tylixLink>` | `<a tylixLink>`, because it keeps real anchors |
| Event names | `navigate-error`, `navigateerror` | `navigateerror`, matching the platform and the existing `beforenavigate` |
| ID separator | dots, slashes | Dots (`users.$id`), matching the typed API client (`posts.show`) |

## 7. Name collisions to avoid

- `routes` is the typed API client (`import { routes } from './api.generated'`). The page equivalent is exported from `router.generated`.
- `buildPath` already exists in `@tylix/client`. Decide in RT0 whether it moves into `@tylix/router/match` and `@tylix/client` re-exports it.
- `app/routes/` holds API routes. The explicit page route table lives in `tylix.config`.
- Tinker's `routes()` (API) and `pages()` (pages) stay as they are. `tylix routes` lists both with a TYPE column.
- `location` and `history` are browser globals and are never reused as `.tyx` globals.