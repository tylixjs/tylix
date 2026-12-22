# Tinker roadmap

Companion to `docs/ROADMAP.md` (Phase 6: "`tylix tinker` stays Node-based
... working for both backends") and `docs/roadmap/BACKENDS.md` §5.11.

Source: an external review of the Tinker documentation (December 3,
2026), checked against `packages/cli/src/commands/tinker.js` on
2026-12-04. Every item below says what exists today, what changes, and how
it is tested. Items the review asked for that already exist are listed as
such, so nobody builds them twice.

**Status (2026-12-22):** P0 (T1-T6) is built, in
`packages/cli/src/commands/tinker.js` and `packages/cli/src/tinker/`, with
tests in both places. The table below describes Tinker before that. Where
the build differs from the text:

- T3 asks about what is typed into Tinker. Code of the app that it calls
  (a service, a route through `request()`) isn't asked about. When the
  number of rows can't be told (a join, a `LIMIT`), the question says so.
  Answering anything but yes throws, so the rest of a script doesn't run.
- T2: on a read-only connection the database store (cache, rate limits)
  keeps its writes in the process's memory, so a `GET` that is rate
  limited or caches still works. `TYLIX_DB_READ_ONLY=1` does the same for
  any Tylix server.
- T5: `reload.routes()` came with it (it is part of T7).
- An option Tinker doesn't know is an error, so a mistyped `--read-only`
  never opens a session that writes.

**Status (2026-12-22), P1-P3:** T7-T14 and T16-T18 are built
(`packages/cli/src/tinker/`: `framework.js`, `show.js`, `help.js`,
`script.js`, `exportRows.js`, `tableModels.js`; table structure in
`packages/orm/src/schema/introspect.js`). T15 waits for an event system;
`observers(Post)` exists. Where the build differs from the text:

- T7: `reload()` on a Rust or Go app only rebuilds the backend when it is
  running already; otherwise the next `request()` builds it.
- T13: jobs keep no worker heartbeat of their own, so `diagnostics()` warns
  when the oldest waiting job is over five minutes old.
- T14: the last run isn't shown, because no process records it.
- T17: `.xlsx` is streamed too (`saveXlsx`), so nothing is capped.
- T18: the models of a Rust or Go app come from its tables, not from
  `TYLIX_DESCRIBE`: no backend has to list them, and columns, soft deletes
  and foreign keys are read from the database. Rows with `deleted_at` are
  hidden, as in those backends.

## Principles (keep these)

1. Node's REPL underneath, with implicit `await`. No custom interpreter.
2. Models and services are globals, as now.
3. `request()` runs the real router, middleware, validation and
   permissions in-process (or against the backend binary for Rust, Go and
   Java).
4. `--eval` stays for scripts, CI and deploy checks.
5. Degraded mode stays: when the API fails to build, the database helpers
   still work.
6. Tinker is JavaScript, not a second CLI. New helpers expose framework
   features that already exist. Tinker never gets its own ORM API or
   command language.
7. Keep the API small. A helper is added only if it uses something Tylix
   has (a model, the queue, the scheduler, the router), not because
   another REPL has it.

## Checked against the code

| Review claim | Fact (2026-12-04) |
|---|---|
| No production protection | **True.** `tinker.js` never checks the environment |
| No read-only mode | **True** |
| History file needs mode 0600 | **Already true:** Node's `setupHistory` creates it with mode 600 (checked) |
| History should be ignored by git | **Gap:** `.tylix_tinker_history` is not in the scaffold's `gitignore.template` |
| `reload()` only reloads models | **True** (`loadModels(modelsDir, ...)`) |
| `transaction()` must be imported | **True:** the ORM exports `transaction(fn)` but Tinker doesn't put it in scope |
| Nested transactions / savepoints | **Not in the ORM** (BACKENDS.md §5.4). Tinker doesn't add them on its own |
| `Post.with("user")` eager loading | **In the ORM since 2026-12-21** (`static relations`), so it works in Tinker |
| `events()`, `listeners()`, `emit()` | **No event system exists yet** (ROADMAP Phase 5). Model observers exist |
| Queue helpers | `dispatch()` exists. Failed / retry / flush / prune exist as CLI commands (`queueWork.js`) that Tinker can call |
| Schedule inspection | The scheduler exists (`@tylix/core` scheduling, Rust `schedule`). No Tinker helper |
| Rust: first `request()` triggers a cargo build | **True.** No way to build up front |

## P0: safety and reliability (built)

### T1. Environment guard and `--production`

- Tinker reads the environment the app would run in (`APP_ENV`, else
  `NODE_ENV`) and prints it, with the database host and name, in the
  banner, in red for production.
- **Production needs an explicit flag.** `tylix tinker` with a production
  environment and no `--production` exits with: "This is the production
  database (<host>/<name>). Run `tylix tinker --production` to continue,
  or `--read-only` to inspect it safely."
- With `--production`, an interactive session also asks for the app name
  to be typed back (`--eval` and `--file` skip the prompt but still need the
  flag).
- **Production defaults to read-only** (T2). Writing needs `--production
  --write`.
- Tinker never changes the target environment or database by itself.

### T2. Read-only mode (`--read-only`), enforced by the database

Hiding write helpers is not enough: `db.run()` and model writes must fail
at the connection.

| Driver | How |
|---|---|
| SQLite | Open the file read-only (`mode=ro`) |
| PostgreSQL, CockroachDB | `SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY` on every pooled connection |
| MySQL, MariaDB | `SET SESSION TRANSACTION READ ONLY` on every pooled connection |
| MongoDB | No session-level switch. Writes are refused in the adapter, and the banner says only a read-only database user enforces it |

Also:

- `TINKER_DATABASE_URL` (or `--connection <url>`), when set, is used
  instead of the app's URL. A database user with only `SELECT` rights is
  the strongest form of read-only, and the docs recommend it for
  production.
- `request()` in read-only mode refuses `POST`, `PUT`, `PATCH` and `DELETE`
  with a clear message, and its database connection is read-only too (so a
  `GET` handler that writes fails instead of writing).
- `dispatch()`, `migrate()`, `seed()`, `cache.set/forget/clear` and the
  queue helpers are refused in read-only mode.
- **Other backends:** the Rust binary that Tinker starts gets
  `TYLIX_DB_READ_ONLY=1`, and `tylix-db` applies the same session settings.
  Go and Java get the same variable (G2 / J2). Contract case: a write
  through a read-only server returns an error and changes nothing.

### T3. Confirming destructive operations (`--safe`, on by default in production)

Before a delete or a bulk update runs, Tinker counts the rows and asks:

```
About to DELETE 37 rows
  Model:       Post (posts)
  Condition:   where status = "draft"
  Environment: production (db.example.com/app)
Continue? (yes/no)
```

- Covers `Model.delete`, `destroy`, `updateWhere`, query `.delete()`, and
  `db.run()` statements that start with `DELETE`, `UPDATE`, `DROP`,
  `TRUNCATE` or `ALTER`.
- `--safe` turns it on anywhere; `--production --write` always has it.
  `--eval`/`--file` need `--yes` to skip the prompt.
- The ORM's existing rule stays: a query delete needs at least one
  condition.

### T4. History

- Add `.tylix_tinker_history` to `create-tylix`'s `gitignore.template`. `tylix
  doctor` warns when an existing app's `.gitignore` lacks it.
- Mode 600 already comes from Node; keep a test that checks it.
- Lines that look like secrets are not saved: string literals passed as
  `password`, `token`, `secret` or `apiKey` fields, and anything matching
  the masking rules `config()` and `env()` already use. They still run,
  they just aren't written to the file.
- `history.clear()` empties the file and the session's history;
  `--no-history` (or `TINKER_HISTORY=0`) turns saving off. Production
  sessions don't save history unless `--history` is given.

### T5. Errors that say what to do

- A model or service file that fails to import is reported by file and
  line, the others still load, and that name stays undefined, never half
  set up.
- Degraded mode (API failed to build) lists what still works
  (`db`, models, `tables()`) and how to retry (`reload.routes()`).
- An error in `--eval` / `--file` exits non-zero with the message only (the
  stack with `--verbose`), so CI logs stay readable.

### T6. `transaction()` as a global

```js
await transaction(async () => {
  await Account.update(1, { balance: 50 })
  await Account.update(2, { balance: 150 })
})
```

The ORM's own `transaction(fn)`: commit when `fn` resolves, roll back when
it throws. No savepoints until the ORM has them. Refused in read-only
mode.

## P1: developer experience

### T7. Reloading everything

```js
reload()            // models, services, routes, in that order
reload.models()
reload.services()
reload.routes()     // rebuild the app's router (or rebuild and restart the backend binary)
```

Reload rules, stated in `help("reload")`:

- Modules are re-imported with a fresh cache-busting URL, so edited files
  are actually read again.
- **Old references go stale.** A variable holding a row or a model
  instance from before the reload keeps the old class. Tinker prints which
  globals were replaced, and says so.
- A file that fails to import keeps its previous version loaded and is
  reported (T5).
- Rust, Go, Java: `reload.routes()` rebuilds the binary and restarts it on
  the same private port (what `tylix dev` already does on save).

### T8. Discovery

- `help()` stays the overview. `help("Post")` shows a model's table,
  fillable fields, relations and row count (same data as `info`).
  `help("request")`, `help("db")`, `help("reload")` and so on give the
  details for one helper.
- `globals()` lists everything Tinker put in scope, grouped: models,
  services, helpers.
- No separate `commands()`: CLI commands are `tylix --help`, and Tinker isn't
  a CLI (principle 6).
- `help()` says plainly that bulk updates and query deletes skip
  observers, and that writes made by a Rust, Go or Java backend never run
  Node observers.

### T9. Database structure

```js
describe("users")      // columns: name, type, nullable, default, key
indexes("users")
foreignKeys("posts")
```

Built on adapter introspection: SQLite `PRAGMA table_info / index_list /
foreign_key_list`, MySQL/MariaDB and PostgreSQL/CockroachDB
`information_schema`. MongoDB: `describe()` samples documents and says so.
The same functions later feed `schema:import` (ROADMAP Phase 1), so they
belong in `@tylix/orm` adapters, not in `tinker.js`.

### T10. Better `show()`

- Aligned columns, `null` dimmed, dates in ISO, JSON columns compact, long
  text cut with `…`.
- More rows than fit are paged (`--more--`), or capped with a count of what
  was left out when output isn't a terminal.
- Works on one row, an array of rows, `db.all()` results and paginated
  results (shows the meta line).

## P2: framework integration

### T11. `app()` and `diagnostics()`

```js
app()           // { name, environment, backend, frontend, versions, database, store, queue, mail }
diagnostics()   // runs the checks below and prints ✓ / ✗ per line
```

`diagnostics()` checks the database connection and migration status
(pending count), the store (database / Redis / memory) and cache,
whether the queue has a worker heartbeat and how many jobs are failed,
the mail transport (configured, not sent), routes built or degraded,
models and services loaded with any import failures, and the backend
binary built and its version (Rust, Go, Java). It reuses `tylix doctor`'s
checks instead of a second implementation, and never prints secrets
(same masking as `config()`).

### T12. Relations

```js
relations(Post)   // user → belongsTo User (user_id)
relations(User)   // posts → hasMany Post (user_id)
```

Read from what models declare (`static relations`), which `Post.with("user")`
loads.

### T13. Queue

```js
jobs()                        // pending and reserved, newest first
jobs({ status: "failed" })
failedJobs()
retryJob(12)
forgetJob(12)
```

These call the functions behind `tylix queue:failed` / `queue:retry` /
`queue:flush` (in `queueWork.js`) and never edit the tables directly. They
show which backend handles each job name (Node, Rust, Go, Java, from
`TYLIX_DESCRIBE`).

### T14. Schedule

```js
schedule()   // name, cron, next run, last run, which backend runs it
```

From the Node scheduler and the backend's `TYLIX_DESCRIBE` `schedule`
list.

### T15. Events (after ROADMAP Phase 5)

`events()`, `listeners("UserRegistered")` and `emit("UserRegistered",
{...})` only once the event system exists. Until then, `observers(Post)`
lists a model's observers, which do exist.

## P3: advanced

### T16. `--file`

```sh
npx tylix tinker --file scripts/fix-orders.js [--production --write --yes]
```

Runs a file with the same scope as `--eval` (implicit `await`, every
helper, `return` prints). The same environment rules apply (T1-T3). Good
for maintenance scripts kept in the repo and run from the deployer's site
commands.

### T17. Export

```js
exportRows(Post.query().where("status", "paid"), "paid.csv")   // or .json, .xlsx
```

- Named `exportRows` because `export` is a reserved word in JavaScript.
- CSV and JSON stream in pages (`limit`/`offset` by primary key) so a large
  table never sits in memory. `.xlsx` goes through `@tylix/excel` and is
  capped (it builds in memory).
- Writes only under the app folder, never overwrites without `{ overwrite:
  true }`, and is allowed in read-only mode (it reads).

### T18. Tinker on Rust, Go and Java apps

What works today on Rust: `request()`, `routes()`, `seed()`, `db`, `tables()`,
config and env. The Node models are absent because the app's models are
Rust.

| Item | Change |
|---|---|
| Prebuild | `tylix tinker --build` builds (and starts) the binary before the prompt; `--eval`/`--file` that call `request()` build first instead of mid-script |
| Models in a non-Node app | The binary's `TYLIX_DESCRIBE` lists its models (table, fillable, soft deletes, relations, from `#[derive(Model)]` and its Go and Java equivalents). Tinker creates table-backed Node models from that, so `Post.find(1)` works in every app. Writes from them go through the Node ORM, which is why read-only (T2) and confirmation (T3) apply the same way |
| `request()` as a user | Mints a token with the app's keyring (same as now). In production (T1) each impersonation is written to the app log with the user id and the operator's OS user, so it can be audited |
| Go, Java | Same as Rust through the backend driver (RFC 0002 B0: `start`, `describe`), part of G6/J6 |

Contract: `e2e/backend.mjs` runs `tylix tinker --eval` against each backend
(`request`, a model `find`, `routes()`), and the read-only case from T2.

## Order and tests

| Phase | Items | Effort |
|---|---|---|
| P0 | T1 environment guard, T2 read-only, T3 confirmations, T4 history, T5 errors, T6 `transaction()` | M |
| P1 | T7 reload, T8 help/globals, T9 schema, T10 show | M |
| P2 | T11 app/diagnostics, T12 relations, T13 queue, T14 schedule (T15 waits for events) | M |
| P3 | T16 `--file`, T17 export, T18 non-Node backends | M |

Every item is tested in `packages/cli/src/commands/tinker.test.js` through
`--eval` / `--file` against SQLite, plus MySQL and PostgreSQL for T2 and
T9 (the read-only settings and introspection differ per driver). P0 lands
before anything else in this file, because Tinker already runs against
production databases from the deployer's site commands.
