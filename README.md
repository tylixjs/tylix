# Tylix

> **Build full-stack applications**

Tylix is a batteries-included full-stack framework: its own
reactive `.tyx` pages, or React, Vue, Svelte or Angular on the front; a
Node, Rust or Go server with authentication, an ORM, queues, channels and
observability built in; and a generator-first CLI that ties it together.

---

## Why Tylix?

Modern web development often means assembling a dozen libraries before the
first feature. With Tylix they already work together.

* ⚡ Its own reactive `.tyx` pages (keyed lists, streaming server rendering, client navigation, scoped styles, error boundaries), or React, Vue, Svelte and Angular
* 🖥️ Server-side rendering for every frontend, on every backend
* 🔐 Authentication: sessions, email verification, password reset
* 🛡️ Roles and permissions for any JS framework: wildcards, inheritance, denies, teams, an admin page (`tylix make:permissions`)
* 📲 Installable, offline-ready PWAs for every frontend (`tylix make:pwa`)
* ⏳ A branded loading screen while pages start, and a `PageLoading` indicator on every page that waits for data, in light and dark
* 🗄️ ORM for SQLite, PostgreSQL, MySQL, MariaDB, CockroachDB and MongoDB, with observers and traits
* 🧱 Migrations with indexes, foreign keys, column changes and rollbacks
* ✅ Validation shared by the API and the browser
* 🔗 A typed API client generated from your routes
* 📬 Queues with retries and backoff, scheduled tasks, live channels and mail
* 📈 Laravel-style log channels, request ids, metrics, health checks
* 🧩 Plugins, static site export and deployment adapters
* 🧵 Several workers or servers acting as one (shared store, `--workers`)
* 🦀 Rust and Go backends: the same API, auth, database and frontends from one binary (`--backend rust`, `--backend go`)
* 📄 PDF and Excel documents (`@tylix/pdf`, `@tylix/excel`), from Node, Rust or Go
* 🚧 Maintenance mode that open tabs follow (`tylix off`, `tylix on`)
* 🚀 Generators for features, pages, components, jobs and more
* 🎨 571 icons for every frontend in `tylix-icons`
* 🩺 `tylix doctor` and 🖥️ `tylix tinker`

---

**Status: stable (3.0).** Tylix follows [semantic versioning](https://semver.org):
3.x releases add features and fix bugs without breaking your app; anything
that would break it waits for 4.0. See the [changelog](CHANGELOG.md),
[Upgrading from 2.x](#upgrading-from-2x) and
[Upgrading from 1.x](#upgrading-from-1x).

---

# Installation

```bash
npm create tylix@latest
```

Requires Node.js 22.13 or later. The installer asks for:

* Frontend: native Tylix, React, Vue, Svelte or Angular
* Backend, for any frontend: Node.js, Rust or Go
* JavaScript or TypeScript
* SQLite, PostgreSQL, MySQL, MariaDB, CockroachDB or MongoDB
* Styling: Tailwind CSS or plain CSS
* Installable app (PWA), also `--pwa`

Every app is the full Starter App (landing page, posts, dashboard) with
authentication built in: login, registration, Google/GitHub sign-in, email
verification and password reset.

---

# Start Development

```bash
cd my-app
npm run dev
```

Visit `http://localhost:3000`.

Saving a file shows up in the browser without restarting anything: pages,
components, styles and `app/index.html` reload the open tab; a new or
deleted page is routed; backend files (controllers, models, routes,
`.env`, `tylix.config`) restart the server, and the tab reloads once it is
back. React, Vue, Svelte and Angular frontends hot-reload through Vite.

---

# Native `.tyx` Pages

A native Tylix page:

```tyx
page Home

state
  count: 0

computed
  doubled() {
    return this.count * 2
  }

action
  increment() {
    this.count++
  }

template
  <div>
    <h1>Counter</h1>
    <p>Count: {{ count }}, doubled: {{ doubled }}</p>
    <button onclick="{{ increment }}">Increment</button>
  </div>
```

Saving it as `app/pages/Home.tyx` serves it at `/`, and `tylix make:page`
writes a new one. Updates are fine-grained: changing `count` touches the
two text nodes that show it and nothing else.

A fuller page loads data, lists it, and keeps a failing part from taking
the rest down:

```tyx
page Posts

import StatsChart from "./components/StatsChart"

title "Posts"

state
  posts: []
  query: ""

watch
  query(value) {
    this.posts = (await getApi(`posts?q=${value}`)).data.data
  }

onMount
  async {
    this.posts = (await getApi("posts")).data.data
  }

template
  <input bind:value="{{ query }}" placeholder="Search" />
{{#snippet card(post)}}
  <article><h2>{{ post.title }}</h2><p>{{ post.excerpt }}</p></article>
{{/snippet}}
{{#each post in posts key post.id}}
  {{@render card(post)}}
{{/each}}
{{#try}}
  <StatsChart lazy />
{{#catch error, retry}}
  <p>The chart failed: {{ error.message }}</p>
  <button onclick="{{ retry() }}">Try again</button>
{{/try}}

style scoped
  article { padding: 1rem; }
```

What `.tyx` pages and components have:

* **Sections** for `props`, `state`, `computed` (cached until what it
  reads changes), `watch`, `form`, `action`, `onMount`, `onDestroy`,
  `template` and `style`, in JavaScript or TypeScript, with readable operators
  (`is`, `not`, `has`).
* **Keyed lists**: `{{#each}}` keeps the rows of items still in the list,
  so adding, removing or reordering moves only those rows, and focus and
  typed text survive. `key post.id` matches data fetched again as new
  objects. `virtual 32` builds only the rows in view, for lists of
  thousands; `virtual` alone measures rows of different heights.
* **Typed forms**: `form signup` with `email: required, isEmail` per
  field. Messages show as the visitor types, with the same rules and
  messages as the API, and `signup.submit("/api/signup")` puts a 422's
  messages on the fields. `form signup from POST /api/signup` takes the
  fields and rules from the route instead, on Node, Rust and Go.
* **Transitions**: `transition:fade`, `in:fly`, `out:slide` when a block
  adds or removes an element, `animate:flip` for reordered rows, your own
  keyframe functions (`in:pop`), and `crossfade()` for items moving
  between two lists.
* **Blocks**: `{{#if}}`, `{{#each}}`, `{{#await}}`, `{{#try}}` (error
  boundaries with a `retry()`), `{{#key}}` to start content over when a
  value changes, and `{{#snippet}}` / `{{@render}}` for markup written once
  and used several times.
* **Title and head tags**: `title "{{ post.data.title }} · Blog"` and a
  `head` section of `<meta>` / `<link>` tags that follow the page, rendered
  into the HTML with SSR for link previews.
* **Loading data**: `load` with `posts: GET "/api/posts"` gives `data`,
  `error`, `loading` and `refresh()`. Pages wait for it (on the server
  with SSR, and the browser doesn't fetch it again), and it loads again
  when what its URL reads changes. `required` makes a failed load the
  page's answer: a 404 page, or with SSR that status and your error page.
  `stream` lets the page go out without it (the answer follows on the same
  response), and `every 30s` keeps it fresh while the tab is visible.
* **State that survives a reload**: `draft: "" persist` keeps a field in
  localStorage (`persist session`: sessionStorage), and with SSR it is
  read back after the browser takes the page over.
* **Portals**: `<Portal to="body">` puts modals, menus and toasts at the
  end of another element, out of `overflow: hidden`, while they still
  belong to the block around the tag.
* **Refs and actions**: `bind:this` for the element itself (focus, canvas,
  measuring), and `use:tooltip="{{ text }}"` for behaviour you attach to
  any element, with a cleanup when it goes away.
* **Components** with props, slots, `provide` / `inject` for components
  that work together (tabs and their buttons), `lazy` ones built only when
  they scroll into view, and `onDestroy` when an `{{#if}}` or `{{#each}}`
  removes them.
* **Capabilities** (`uses Auth`) for state the whole app shares, and
  `needs` for the ones whose data must load first (with server rendering,
  it is in the first paint).
* **Server rendering** with `ssr: true`: the HTML goes out before the
  scripts run, `{{#await}}` blocks stream in on the same response as their
  data arrives, and the browser takes the HTML over instead of building it
  again.
* **Client navigation** with `navigation: "client"`: links swap the page
  without a reload, with view transitions if you want them.
* **Translations**: `app/lang/<locale>.json` and `{{ t("cart.items", {
  count }) }}`, with plural forms, values formatted for the locale, and
  `setLocale("fr")` to switch without a reload. With SSR the page is
  rendered in the visitor's language, and `tylix check` flags unknown keys.
* **Scoped styles**: `style scoped` applies a page's or component's CSS to
  its own elements only (`:global(...)` opts out).
* **Component tests**: `render("app/pages/components/Cart.tyx", { props })`
  from `@tylix/cli/testing` runs a component or page in jsdom, with
  `click`, `type` and `submit`, and API answers given by the test.
* **Small, fast output**: templates compile to cloned HTML with constants
  folded in, updates are batched per event handler, and `tylix check`
  typechecks templates too.

Keyed lists, server rendering, client navigation, lazy components, scoped
styles, `watch`, snippets, `provide` / `inject`, `{{#try}}`, virtual
lists, forms, transitions, refs, actions, `{{#key}}`, `load`, dynamic
title and head, persisted state, portals, custom transitions, translations
and component tests are new in 2.6.
See [docs/roadmap/TYX.md](docs/roadmap/TYX.md) for how each was built.

## React, Vue, Svelte and Angular

With React, Vue, Svelte or Angular, pages are ordinary components. Data
comes from providers, and API calls live in services, so pages only
render:

```jsx
import { usePublicPosts } from '../providers/PostsProvider'
import PageLoading from '../components/PageLoading'

export default function Posts() {
  const { posts, loading } = usePublicPosts()
  if (loading) return <PageLoading compact label="Loading posts" />
  return posts.map((post) => <p key={post.id}>{post.title}</p>)
}
```

`PageLoading` comes with every React, Vue, Svelte and Angular starter
(`<PageLoading />`, `<app-page-loading />` in Angular): the Tylix mark,
lit stroke by stroke, in light and dark. It waits 150ms before showing, so
fast loads never flash it. `label` adds a caption; `compact` sizes it for
one section instead of a whole page.

---

# Generate a Feature

```bash
tylix make:feature Post title:string body:text total:number
```

Generates a model, a migration, a validator and a CRUD API under
`/api/posts`, immediately usable.

---

# ORM

```javascript
const posts = await Post.where('published', true)
  .orderBy('created_at', 'DESC')
  .limit(10)
  .get()
```

Observers (`created`, `updated`, ...), traits (`use(Model, Searchable({ fields: ['title'] }))`),
pagination and atomic `updateWhere` are built in.

Drivers: `sqlite`, `postgres`, `mysql`, `mariadb`, `cockroach` and `mongodb`
(`DATABASE_DRIVER` in `.env`). CockroachDB uses the PostgreSQL driver and
counts ids 1, 2, 3 like everyone else. `DATABASE_URL` and `DATABASE_SSL=true`
connect PostgreSQL or CockroachDB to a hosted cluster.

MySQL and MariaDB on another machine: `DATABASE_SSL=true` connects with TLS
and checks the certificate and host name. If the provider has its own CA,
download its certificate and set `DATABASE_SSL_CA=path/to/ca.pem`. On a
private network you trust, such as Docker Compose,
`DATABASE_ALLOW_PUBLIC_KEY_RETRIEVAL=true` logs in to MySQL 8 without TLS.

## Migrations

```javascript
export const up = async (schema) => {
  await schema.createTable('posts', (table) => {
    table.increments('id')
    table.string('title', 200).notNullable()
    table.string('slug').unique()
    table.enum('status', ['draft', 'published']).default('draft').index()
    table.decimal('price', 10, 2).default(0)
    table.foreignId('user_id').constrained().cascadeOnDelete()
    table.timestamps()
    table.index(['status', 'created_at'])
  })
}

export const down = async (schema) => {
  await schema.dropTable('posts')
}
```

A later migration changes the table:

```javascript
export const up = async (schema) => {
  await schema.alterTable('posts', (table) => {
    table.string('subtitle').nullable()                    // add
    table.string('title', 500).notNullable().change()      // change type, null, default
    table.renameColumn('body', 'content')
    table.dropIndex(['status'])                            // by columns or name
    table.dropForeign(['user_id'])
    table.dropColumn('legacy')
  })
}
```

Every column type works on every SQL database. MySQL and MariaDB keep
indexes inside `CREATE TABLE`. SQLite can't change a column in place, so
it rebuilds the table, keeping its rows, indexes and foreign keys.
`hasTable`, `hasColumn`, `renameTable` and `raw` are there too, and so are
Laravel's names (`schema.create`, `schema.table`, `schema.dropIfExists`).
On MongoDB, indexes, renames and dropped fields apply, and the rest is
ignored.

```bash
tylix make:migration add_status_to_posts_table status:string:index:required:default=draft
tylix make:migration create_tags_table name:string:unique
tylix make:migration tune_posts --table=posts      # an empty alterTable
tylix migrate
tylix migrate:status
tylix migrate:rollback            # the last batch; --step=2 for the last two migrations
tylix migrate:refresh --seed      # roll everything back, migrate, seed
tylix migrate:fresh               # drop every table, migrate (--force in production)
```

Field modifiers (`make:feature`, `field:add`, `make:migration`): `unique`,
`index`, `required`, `nullable`, `default=<value>`. On SQLite and
PostgreSQL each migration runs in a transaction, so one that fails
changes nothing.

---

# Validation

```javascript
import { validate, required, isEmail, minLength } from '@tylix/shared/validation'

const result = validate(req.body, {
  email: [required, isEmail],
  password: [required, minLength(8)],
})
```

The same rules run in the browser: the starters' login and register forms
import the app's own `AuthValidator`.

---

# Authentication

Enable it when creating the project and Tylix generates the models,
controller, validator and mailer, plus login, register, password reset and
dashboard pages for your frontend.

```
POST   /api/register
POST   /api/login
POST   /api/auth/logout
POST   /api/auth/refresh
POST   /api/auth/forgot-password
POST   /api/auth/reset-password
GET    /api/auth/verify-email
GET    /api/me
```

Users can turn on two-factor sign-in with an authenticator app and recovery
codes. Sessions use httpOnly cookies with refresh tokens, stay in sync across
tabs, and survive server rendering. Sign-up and password-reset limits are
shared by every worker.

---

# Background Work and Live Updates

```javascript
import { dispatch, broadcast, cache } from '@tylix/core'

await dispatch('SendWelcomeEmail', { userId })      // tylix queue:work
await broadcast('chat', { text: 'Deploy finished' }) // tylix channels:work
const stats = await cache.remember('stats', 60, computeStats)
```

## Job retries with backoff

```javascript
// app/jobs/SendInvoice.js            (tylix make:job SendInvoice)
export const SendInvoice = {
  tries: 3,                       // attempts in total
  backoff: [10, 60, 300],         // seconds before each retry; or 30, or 'exponential'
  timeout: 120,                   // an attempt that takes longer counts as failed
  async handle(payload, job) { /* job.attempt is 1, 2, 3 */ },
  async failed(payload, error) { /* once, after the last attempt */ },
}

await dispatch('SendInvoice', { invoiceId }, { delay: 60 })  // run in a minute
```

`queue: { tries, backoff, timeout }` in `tylix.config` (or `QUEUE_TRIES`,
`QUEUE_BACKOFF`, `QUEUE_TIMEOUT`) sets the defaults. Throw a
`PermanentJobError` to fail without retrying. `tylix queue:failed` lists
failed jobs, `tylix queue:retry <id|all>` queues them again, and
`tylix queue:flush` deletes them. Apps made before 2.0 run
`tylix make:queue-retries && tylix migrate` once to add the `available_at`
column that delays need.

Workers look after the jobs table themselves. A job whose worker stopped
mid-run (a crash, `kill -9`, a lost machine) goes back on the queue after
5 minutes without a heartbeat, and that lost run counts as an attempt.
Finished jobs are deleted after `queue.keepDoneDays` (default 7, `0`
keeps them; `QUEUE_KEEP_DONE_DAYS`); `tylix queue:prune [--days N]` does
it on demand. Apps made before 2.4 run
`tylix make:queue-index && tylix migrate` once, so polling for pending
jobs doesn't read the whole table.

---

# Logging

Log channels work the way they do in Laravel:

```javascript
import { Log } from '@tylix/core'

Log.info('Invoice sent', { invoiceId: 12 })
Log.warning('Disk almost full', { pct: 91 })
Log.channel('payments').error('Charge failed', { error })
Log.stack(['daily', 'slack']).critical('Payments are down')
Log.withContext({ tenant: 3 })          // added to every later entry
```

The eight levels are `debug`, `info`, `notice`, `warning`, `error`,
`critical`, `alert` and `emergency`. The default `stack` channel writes to
the console and to a daily file, `storage/logs/tylix-2026-11-15.log`:

```
[2026-11-15 10:22:01] production.ERROR: Charge failed {"orderId":7} {"requestId":"4d36..."}
[stacktrace]
Error: card declined
    at ...
```

```javascript
// tylix.config
logging: {
  default: 'stack',                                       // LOG_CHANNEL
  channels: {
    stack: { driver: 'stack', channels: ['console', 'daily'] },  // LOG_STACK
    daily: { driver: 'daily', path: 'storage/logs/tylix.log', days: 14 },  // LOG_DAILY_DAYS
    payments: { driver: 'single', path: 'storage/logs/payments.log', level: 'warning' },
    slack: { driver: 'custom', via: (config) => ({ write(entry) { /* send it */ } }) },
  },
}
```

Drivers: `stack`, `single`, `daily`, `console`, `stderr`, `null`, `custom`,
plus any registered with `Log.extend('name', factory)` or by a plugin.
`tylix log:tail [channel] [--level=error]` follows a log file, and
`tylix log:clear` empties the log files.

---

# Typed API Client

The routes the app registers become a typed client. `tylix dev` writes it
when it starts, and `tylix routes:types` writes it on demand (`--check`
fails CI when it is stale). The client goes in `app/views/api.generated.ts`
for React, Vue, Svelte and Angular, and the types go in
`app/types/api.d.ts` for native pages.

```typescript
import { routes } from './api.generated'

const page = await routes.posts.index({ query: { page: 2 } })   // ApiResult<Paginated<Post>>
const post = await routes.posts.show({ id: 7 })                 // ApiResult<{ data: Post }>
await routes.posts.update({ id: 7 }, { title: 'New title' })    // body typed as PostInput
await routes.login({ email, password })
await routes.$request('DELETE /api/posts/:id', { params: { id: 7 } })
```

Feature routes are typed from their fields, and auth routes from their
request bodies. Other routes are typed by their method and path
parameters. It runs on `api()` from `@tylix/client`, so session refresh
and the `{ ok, data, error }` results work the same way.

---

# Plugins

```javascript
// app/plugins/audit.js  (or plugins: [audit()] in tylix.config)
import { definePlugin } from '@tylix/core'

export default definePlugin({
  name: 'audit',
  config(config) { return { observability: { ...config.observability, slowRequestMs: 500 } } },
  register({ use, logger }) { use((req, res, next) => next()) },   // middleware
  routes(router, { auth }) { router.get('/api/audit', auth(listAudit)) },
  boot(app) {},
  close() {},
  logDrivers: { slack: (config) => ({ write(entry) {} }) },
  commands: { 'audit:prune': { description: 'Delete old rows', run(args) {} } },
  deployAdapters: { mycloud: { name: 'mycloud', label: 'My Cloud', files: () => ({ 'mycloud.json': '{}' }) } },
})
```

`plugins` in `tylix.config` takes plugin objects, package names, file
paths and `[specifier, options]` pairs. Files in `app/plugins/` are loaded
after them. Plugin routes come after the app's own routes, so the app
can override them. `tylix plugins` lists what each plugin adds, and
`tylix <command>` runs a plugin's command.

---

# Running in Production

```bash
npm run build
npx tylix migrate
npx tylix start --workers auto
```

* `tylix build` compiles every page into `.tylix/pages`, so `tylix start`
  only puts each request's route params into a finished page (about 5 ms
  instead of about 100 ms for a page on a 123-page app). If a page, the
  config or the CSS changed after the build, `tylix start` says which and
  compiles pages on their first request instead.
* One process per CPU core, sharing the port; a crashed worker is replaced.
* `STORE_DRIVER=database` (default) or `redis` shares the cache, rate limits
  and channel messages between workers and servers.
* `/health` and `/ready` for load balancers; `/metrics` for Prometheus
  with `METRICS=true`.
* JSON logs carrying each request's `X-Request-Id`; warnings for slow
  requests and slow queries.
* `OTEL_EXPORTER_OTLP_ENDPOINT` sends traces to an OpenTelemetry collector.
* `DATABASE_REPLICA_HOSTS` adds read replicas, `DATABASE_QUERY_TIMEOUT_MS`
  stops slow statements, and `STORAGE_DRIVER=s3` keeps uploads in a bucket.

Every setting is documented in the generated `.env`, and `tylix doctor`
shows each value and where it came from.

## Deployment adapters

```bash
tylix deploy:init              # list the adapters
tylix deploy:init fly          # Dockerfile + fly.toml (web and queue processes)
```

Server adapters (they run `tylix start`): `docker`, `fly`, `render`,
`railway`, `pm2`. Static adapters (they publish `tylix export`):
`netlify`, `vercel`, `github-pages`, `cloudflare-pages`. Existing files
are kept unless you pass `--force`. Plugins can add adapters.

## Static site generation

```bash
tylix build && tylix export     # dist/static
```

`tylix export` runs the production app on a private port, renders `/`,
every page without parameters and every page linked from them, then
writes the HTML, the scripts, styles and images they use, `public/`, and
a `404.html`. Pages with parameters go in `export.paths`:

```javascript
// tylix.config
export: {
  paths: async () => (await Post.all()).map((post) => `/posts/${post.id}`),
  exclude: ['/dashboard'],
}
```

API routes are not exported, so a page that loads data in the browser
still needs the backend.

---

# Rust and Go Backends

An app can serve its API in Rust or Go instead of Node, while keeping its
pages (`.tyx`, React, Vue, Svelte or Angular), migrations, database, auth
tables and cookies, and the CLI:

```bash
npx create-tylix@latest my-app --backend rust     # or --backend go
npx create-tylix@latest my-app --frontend react --backend go
```

This writes `server/` (a Cargo crate on the `tylix` crate, or a Go module
on `go.tylix.dev`) and sets `backend` in `tylix.config`. `tylix dev`,
`tylix build`, `tylix start`, `tylix test` and `tylix check` work as usual.
`tylix dev` rebuilds the binary when you save, and a compile error shows
in the tab. The build produces one release binary with the pages inside.

```rust
use tylix::prelude::*;

#[derive(Serialize, Deserialize, Api)]
pub struct Post { id: i64, title: String }

async fn mine(ctx: Ctx, user: AuthUser) -> Result<Json<Vec<Post>>, Error> {
    Ok(Json(ctx.db()?.table("posts").where_eq("user_id", user.user_id).get_as().await?))
}

pub fn routes(r: &mut Router) {
    r.get("/api/posts/mine", mine);
}
```

```go
type Post struct {
	ID    int64  `json:"id"`
	Title string `json:"title"`
}

func mine(c *tylix.Ctx) ([]Post, error) {
	rows, err := c.DB().Table("posts").Where("user_id", userID(c)).Get(c.Context())
	if err != nil {
		return nil, err
	}
	return db.DecodeAll[Post](rows)
}

func postRoutes(r *tylix.Router) {
	tylix.Get(r, "/api/posts/mine", mine).Auth()
}
```

Both cover the whole AuthController (password resets, social sign-in,
permissions), SQLite, MySQL, MariaDB, PostgreSQL and CockroachDB,
models and validation with the same rules and messages, file uploads, mail,
queues, cache, channels, seeders, scheduled tasks, PDF and Excel documents, API
tests in a rolled-back transaction, and `make:*` generators that write
Rust or Go. The handlers' types become the typed API client. A Rust or Go
app's server code is all Rust or Go; only its migrations stay TypeScript
or JavaScript. Node, Rust and Go share tables and the store, so they can
run against one database. The conformance suites in `contract/` check
that every backend answers the same, byte for byte.

React, Vue, Svelte and Angular are served by the binary as well. With
server rendering, the binary starts a few Node render workers that only
render; their data calls come back through the binary's own routes.

Not yet: MongoDB on Rust or Go. The crate is not on crates.io and the Go
module has no tagged release yet: scaffolds depend on them from git. See
[`crates/`](crates), [`go/`](go), [RFC 0001](rfcs/0001-rust-backend.md),
[RFC 0002](rfcs/0002-go-and-java-backends.md) and
[RFC 0003](rfcs/0003-hosted-frontends-on-every-backend.md).

---

# CLI

```bash
tylix dev
tylix build
tylix start --workers auto
tylix test                     # the backend's tests (node, cargo test, go test)
tylix check                    # parse and typecheck every .tyx file
tylix migrate
tylix off                      # maintenance mode; tylix on to return

tylix make:feature Invoice title:string total:number
tylix make:page Reports --auth
tylix make:component StatCard
tylix make:job SendInvoice
tylix make:observer Audit --model User
tylix make:trait HasSlug
tylix make:channel chat

tylix queue:work
tylix queue:failed
tylix queue:retry all
tylix schedule:work
tylix channels:work

tylix log:tail --level=error
tylix routes:types
tylix api:docs
tylix export
tylix deploy:init fly
tylix plugins

tylix doctor
tylix tinker
```

`tylix tinker` opens a console on your app: its models, services and API.
In production it needs `--production` and is read-only until you add
`--write`, which asks before it deletes. `--read-only` makes the database
refuse every write anywhere, and `--connection <url>` uses another database
user. `help()` lists the rest.

`tylix check` reports every problem in your `.tyx` pages, components,
layouts and capabilities with its file, line and column, and exits 1 when
there are any. In TypeScript projects it typechecks too (`--typecheck` /
`--no-typecheck` to choose). A template name that nothing declares and a
component tag no component has are warnings: they show nothing when the
page runs, and don't fail the check. `--format=json` is for scripts, and
`--format=github` prints annotations that show up on pull requests.
With a Rust or Go backend it also runs `cargo check` or `go vet`
(`--no-backend` leaves that out, `--backend` runs only that).
`tylix build` runs the same check, without those warnings.

---

# Editor and DevTools

* **VS Code**: install **Tylix (.tyx)** (`tylix.tyx-language`) from the
  Extensions view. It adds highlighting, snippets, and a language server
  with errors as you type, type checking, completion (members,
  capabilities, imported components), hover, go to definition and an
  outline, plus the Tylix Dark/Light color themes and a Tylix file and
  folder icon theme. Source: [`editors/vscode`](editors/vscode)
  (`npm run build:editor` builds `tylix.vsix`).
* **Other editors**: [`@tylix/language-server`](packages/language-server)
  runs over stdio (`tylix-language-server --stdio`). Its README has Neovim
  and Helix setup.
* **Error pages and overlay**: under `tylix dev`, a compile error opens a
  page with the failing file (the component or capability itself, not the
  page that used it), the line marked in the code around it, every other
  problem in that file, and an *Open in editor* link. It reloads by itself
  when you save a fix. Errors in the browser open an overlay with the
  message and where it happened: the `.tyx` line (template expression,
  handler, action or script), or the `.tsx` / `.vue` / `.svelte` line
  through source maps, with the code and the stack. A 500 from your API
  shows there too, placed in your route or handler, on Node, Rust and Go.
* **Tylix DevTools**: a Chrome and Firefox extension (Chrome Web Store:
  *Tylix DevTools*; source in [`devtools/extension`](devtools/extension)). It adds a *Tylix* panel that
  shows the live page, layout, components and capabilities. You can edit
  state, run actions, and highlight a component on the page. Its list of
  navigations shows whether the server's HTML was kept, and errors caught
  by `{{#try}}`. Run
  `npm run build` there and load `devtools/extension/dist` unpacked. It
  works on pages served by `tylix dev` and asks for no site permissions.

---

# Project Structure

```
app/
├── controllers/      request handlers
├── models/           one class per table
├── routes/           API routes (web.js)
├── services/         business logic
├── middleware/
├── validators/       rules shared with the frontend
├── jobs/             background work
├── observers/        code that runs when models change
├── traits/           reusable model behaviour
├── mail/
├── seeders/
├── plugins/          plugins loaded at start
├── pages/            native .tyx pages
└── views/            React, Vue, Svelte or Angular (app/frontend before 2.0)
    ├── pages/
    ├── providers/
    ├── services/
    └── api.generated.ts   typed API client

database/migrations/
storage/logs/         daily log files
tests/
public/
tylix.config.js
```

Each folder has a README saying what goes there and which command makes it.

---

# Packages

| Package | |
| --- | --- |
| [`create-tylix`](packages/create-tylix) | creates an app |
| [`@tylix/cli`](packages/cli) | the `tylix` command |
| [`@tylix/core`](packages/core) | server, router, store, cache, queue, channels, observability |
| [`@tylix/orm`](packages/orm) | models and database adapters |
| [`@tylix/shared`](packages/shared) | validation, settings, naming helpers |
| [`@tylix/auth`](packages/auth) | authentication |
| [`@tylix/permissions`](packages/permissions) | roles and permissions for any JS app: wildcards, inheritance, denies, teams |
| [`@tylix/pwa`](packages/pwa) | installable, offline-ready PWAs for every frontend |
| [`@tylix/mail`](packages/mail) | email |
| [`@tylix/pdf`](packages/pdf) | PDF documents: tables, charts, QR codes, HTML, Unicode fonts; any JS runtime |
| [`@tylix/excel`](packages/excel) | Excel (.xlsx) and CSV, writing and reading; any JS runtime |
| [`@tylix/compiler`](packages/compiler) | the `.tyx` compiler |
| [`@tylix/language-server`](packages/language-server) | `.tyx` language server for any LSP editor |
| [`@tylix/generator`](packages/generator) | code generators |
| [`@tylix/client`](packages/client) | browser client: API, session, channels |
| [`@tylix/react`](packages/react), [`@tylix/vue`](packages/vue), [`@tylix/svelte`](packages/svelte), [`@tylix/angular`](packages/angular) | frontend bindings and SSR |
| [`tylix-icons`](packages/tylix-icons) | icons for every frontend |
| [`@tylix/charts`](packages/charts) | SVG charts for `.tyx` pages |
| [`crates/`](crates) | the Rust backend (`tylix`, `tylix-http`, `tylix-db`, `tylix-auth`, `tylix-mail`, ...) |
| [`go/`](go) | the Go backend, module `go.tylix.dev` (`tylix`, `db`, `auth`, `validate`, `queue`, `mail`, `documents`, `tylixtest`, ...) |

---

# Roadmap

## Done

* Reactive compiler and runtime, file-based pages, hot reload
* React, Vue, Svelte and Angular frontends with server-side rendering
* ORM for SQLite, PostgreSQL, MySQL, MariaDB, CockroachDB and MongoDB; observers and traits
* Migrations with indexes, foreign keys, column changes and rollbacks
* Authentication, validation shared with the browser
* Queues, scheduler, channels, mail
* Logs, metrics, health checks; workers and a shared store
* Feature generator, doctor, tinker, benchmarks (`bench/`)
* VS Code extension and language server, DevTools panel, `tylix check`
* Typed API client generated from the routes
* Job retries with backoff
* Laravel-style log channels
* Static site generation
* Plugin system
* Deployment adapters
* Roles and permissions (`@tylix/permissions`, `tylix make:permissions`)
* Installable, offline-ready PWAs (`@tylix/pwa`, `tylix make:pwa`)
* PDF and Excel (`@tylix/pdf`, `@tylix/excel`)
* Maintenance mode (`tylix off`, `tylix on`)
* Rust backend ([RFC 0001](rfcs/0001-rust-backend.md)) and Go backend ([RFC 0002](rfcs/0002-go-and-java-backends.md))
* React, Vue, Svelte and Angular on Rust and Go, with server rendering ([RFC 0003](rfcs/0003-hosted-frontends-on-every-backend.md))
* Native `.tyx` pages: keyed lists, server rendering with streaming, client navigation, lazy components, template cloning, scoped styles, `watch`, snippets, `provide` / `inject`, error boundaries, transitions, virtual lists, typed forms, refs, actions, `{{#key}}`, `load` (`required`, `stream`, `every`), dynamic title and head, persisted state, portals, custom transitions and `crossfade`, forms from the route, measured virtual rows, translations, component tests with `render()` (2.6)
* A dev error overlay that places frontend and backend (Node, Rust, Go) errors on their exact file and line (2.6)
* The Tylix router ([RFC 0004](rfcs/0004-tylix-router.md)): one matcher for Node, Rust and Go, the default client navigation engine for `.tyx` pages, folder pages for React, Vue, Svelte and Angular, nested layouts, route groups, redirects, route rules, sitemaps, locale prefixes, offline pages, `tylix routes` and DevTools routes (3.0)

## In progress

* Rust and Go: deploys with rollback, the crate on crates.io, a tagged Go module
* Java backend, planned ([RFC 0002](rfcs/0002-go-and-java-backends.md), [docs/roadmap/BACKENDS.md](docs/roadmap/BACKENDS.md))

See [docs/ROADMAP.md](docs/ROADMAP.md) for the whole plan.

---

# Upgrading from 2.x

```bash
npm install @tylix/cli@^3 @tylix/core@^3 @tylix/orm@^3 @tylix/shared@^3   # and any other @tylix/* you use
npx tylix router:compat                            # first: what changes, page by page
npx tylix routes:check --compare && npx tylix build
```

* **Client navigation uses the router engine.** Only apps with
  `navigation: 'client'` notice: `navigateTo()` resolves to `{ status }`,
  focus moves to the new page, and pages with `permissions` navigate in
  place after the server checks the visitor. To keep the 2.x engine for
  now, set `navigation: { mode: 'client', engine: 'classic' }` (kept
  through 3.x).
* **Route groups:** a page folder named `_name` is no longer part of the
  URL (`_marketing/Pricing.tyx` is `/pricing`). Rename the folder or add
  `router.redirects` for the old URLs.
* **Plugin routes** that overlap a guarded route or Tylix's own paths are
  skipped with a warning.
* React, Vue, Svelte and Angular apps keep their own router until they run
  `tylix upgrade`. Rust and Go servers read 2.x and 3.0 page bundles.

See the [changelog](CHANGELOG.md) for everything new in 3.0.

---

# Upgrading from 1.x

```bash
npm install @tylix/cli@^2 @tylix/core@^2 @tylix/orm@^2 @tylix/shared@^2   # and any other @tylix/* you use
npx tylix make:queue-retries && npx tylix migrate                     # once: the column job delays need
```

* **`app/frontend` is now `app/views`** for React, Vue, Svelte and Angular.
  Nothing has to move: when only `app/frontend` exists, every command uses
  it. To rename it, also change `app/frontend` in your `package.json`
  scripts and Tailwind `content` globs.
* **Logs also go to files.** The default `stack` channel writes to the
  console and to `storage/logs/tylix-<date>.log`. Add `storage/logs/*.log`
  to `.gitignore`, or set `LOG_STACK=console` where files aren't wanted
  (containers, read-only disks).
* **Jobs** keep running once each, as before, unless a job or `queue` in
  `tylix.config` sets `tries`. Until the `available_at` migration runs,
  retries happen at once and `dispatch(..., { delay })` throws.
* **Migrations** you already have run unchanged, and columns are still
  nullable unless you say `notNullable()`. The `migrations` table gets a
  `batch` column the first time `tylix migrate` runs.
* **`tylix dev` writes a typed API client** (`app/views/api.generated.ts`,
  or `app/types/api.d.ts` for native pages). Set `typedRoutes: false` in
  `tylix.config` to turn that off.
* **create-tylix** has no Blank template; `--template blank` creates the
  Starter App. Since 2.1 every app includes authentication and a database
  (`--auth no` and `--database none` no longer apply).

---

# Contributing

```bash
git clone https://github.com/tylixjs/tylix.git
cd tylix
npm install
npm test
```

* `npm run test:e2e -- <url>` runs the browser checks against a running app.
* `npm run test:e2e:frontends` scaffolds the React, Vue, Svelte, Angular and
  native starters from this checkout and runs the browser checks (auth,
  routing, SSR, hydration, hot reload, error pages) against each, under
  `tylix dev` and `tylix start`. `--only react,vue` picks some.
* `npm run test:compat` runs each frontend adapter's tests against the
  oldest and newest framework major it supports.
* `npm run verify` is the release check: unit tests, then the frontend
  matrix.
* `npm run test:editor` builds the VS Code extension (language server
  bundled), runs its grammar tests and runs the LSP protocol test against
  the bundle.
* `npm run bench` compares the server with Node, Fastify, Hono and Express.
* `npm run release -- <version> bump|dry|publish` versions and publishes
  every package together.

Contributions, ideas and bug reports are welcome.

---

# License

[MIT](LICENSE)
