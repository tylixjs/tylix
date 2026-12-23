# @tylix/cli

The `tylix` command: development server, production server, builds,
migrations, generators, background workers and diagnostics.

```sh
npm install -D @tylix/cli    # new apps from create-tylix already have it
```

## Run

| Command | |
| --- | --- |
| `tylix dev [--port 3000]` | development server with hot reload |
| `tylix build` | production build: typechecks pages, minifies CSS, compiles every page into `.tylix/pages` (or bundles a React, Vue, Svelte or Angular frontend) |
| `tylix start [--port 3000] [--workers N\|auto]` | production server, serving the pages `tylix build` compiled; with workers, one process per core sharing the port, replaced when one crashes |
| `tylix migrate` | run new migrations, as one batch |
| `tylix migrate:status` | which migrations have run, and in which batch |
| `tylix migrate:rollback [--step=N]` | undo the last batch (or the last N migrations) |
| `tylix migrate:reset` / `migrate:refresh [--seed]` / `migrate:fresh [--seed]` | undo all; undo and migrate; drop every table and migrate (`--force` in production) |
| `tylix db:seed` | run `app/seeders` |
| `tylix queue:work [--concurrency N]` | run queued jobs, with retries and backoff, N at a time (default `QUEUE_CONCURRENCY` or 1; stops gracefully on SIGTERM) |
| `tylix queue:failed` / `queue:retry <id\|all>` / `queue:flush` | list, retry, delete failed jobs |
| `tylix queue:prune [--days N]` | delete finished jobs older than N days (default `queue.keepDoneDays`, 7); the worker also does it hourly |
| `tylix log:tail [channel] [--level=error]` / `log:clear` | follow or empty the log files |
| `tylix routes:types [--check]` | write the typed API client (`tylix dev` does it on start) |
| `tylix api:docs [--out <file>] [--check] [--stdout]` | write `openapi.json`, an OpenAPI 3.1 document of the app's API |
| `tylix export [--out dir]` | static site: every page and its assets in `dist/static` |
| `tylix deploy:init <adapter> [--force]` | Docker, Fly, Render, Railway, PM2, Netlify, Vercel, GitHub Pages, Cloudflare Pages |
| `tylix plugins` | the plugins loaded and what each adds |
| `tylix schedule:work` | run `app/schedule` tasks |
| `tylix channels:work` | WebSocket channel server; relays `broadcast()` from the app |
| `tylix tinker [--eval "..."]` | a REPL with your models, services and routes |
| `tylix doctor` | checks the project, settings (and where each comes from), database and frontend |

## Make things

| Command | Creates |
| --- | --- |
| `tylix make:feature Invoice title:string total:number` | model, migration, validator, CRUD API |
| `tylix make:migration add_status_to_posts_table status:string:index:default=draft` | a migration; the name says what it does (`create_x_table`, `add_y_to_x_table`, `remove_y_from_x_table`, `--table=`, `--create=`) |
| `tylix make:model`, `make:controller`, `make:validator`, `make:service`, `make:api` | one piece at a time |
| `tylix make:queue-retries` | the `available_at` column retries need, for apps made before 2.0 |
| `tylix make:queue-index` | the `jobs` index the worker's polling needs, for apps made before 2.4 |
| `tylix make:queue-tracing` | the `jobs` column that ties a job to the request that queued it in traces, for apps made before 3.3 |
| `tylix make:page Reports [--auth]` | a page and its route, in your frontend's own format |
| `tylix make:component StatCard` | a component for your frontend |
| `tylix make:job SendInvoice` | a background job (`dispatch('SendInvoice', ...)`) |
| `tylix make:observer Audit --model User` | model lifecycle hooks, enabled on the model |
| `tylix make:trait HasSlug` | reusable model behaviour (`use(Model, HasSlug)`) |
| `tylix make:channel chat` | a channel and a demo page |
| `tylix make:mail Welcome`, `make:auth`, `make:icon` | mail, auth, icons |
| `tylix icons delete` | finds icons of `tylix-icons` by name or meaning, with the import to paste |
| `tylix make:permissions` | roles and permissions: models, migration, seeder, admin API and the `/admin/access` page |
| `tylix permission:create-role`, `permission:create-permission`, `permission:assign`, `permission:revoke`, `permission:show`, `permission:sync` | manage roles from the terminal |
| `tylix make:pwa` | an installable, offline-ready app: icons, offline page, `pwa` config and an update/install prompt |
| `tylix field:add` / `field:remove` | change a feature's fields with a migration |

Fields take modifiers after their type: `slug:string:unique`,
`status:string:index:required:default=draft`, `bio:text:nullable`.

Commands that plugins add run as `tylix <command>`.

## Rust backend

With `backend: "rust"` in `tylix.config` (from `create-tylix --backend rust`):

- `tylix dev` serves pages from Node and the API from cargo's build of
  `server/`, rebuilt on save; a Rust compile error shows in the dev error
  page with its file and line.
- `tylix build` compiles the pages, then one release binary with them
  inside; `tylix start` runs that binary.
- `tylix queue:work` runs Rust jobs in the binary and `app/jobs` in Node,
  each claiming only its own; `tylix channels:work` runs the binary's
  channel server when the app has Rust channels.
- `tylix db:seed` runs the binary's seeders (`App::seeders`, `--class Name`
  for one), then `app/seeders/DatabaseSeeder` if the app still has it;
  `tylix schedule:work` runs the binary's tasks (`App::schedule`), else
  `app/schedule`.
- `make:feature`, `make:api`, `make:service` and `make:job` write Rust in
  `server/src/`; `make:mail` writes only the view; `make:auth` and
  `make:permissions` write only migrations, views and `app/permissions`.
  `make:controller`, `make:validator`, `make:model`, `make:observer` and
  `make:trait` say what to do instead.
- Migrations stay TypeScript or JavaScript: `tylix migrate` runs them for
  both backends.

See the [Rust backend README](../../crates/README.md).

## Testing

```js
import { createTestClient } from '@tylix/cli/testing'

const client = await createTestClient()
const res = await client.get('/api/posts', { as: user })
```

Calls your routes in-process, with no server running.

TypeScript projects are detected from `tsconfig.json` and run through
`tsx`.

## License

MIT
