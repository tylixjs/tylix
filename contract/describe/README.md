# What every backend binary does (`contract/describe`, format version 1)

The `tylix` CLI is one Node program for every backend (RFC 0002,
"Commands"). For an app with a compiled backend (Rust, Go, Java) it builds
the binary, then runs it. This file pins how: the command line, what
`TYLIX_DESCRIBE=1` prints, exit codes and signals. A new backend is wired
into the CLI by a driver (`packages/cli/src/server/backends/`) and is
correct when `node contract/describe/run.mjs --only <name>` passes.

## The app binary

```
<bin>                          serve: PORT, HOST and the rest from .env
<bin> queue:work [--poll <ms>] run the jobs this binary registers (default 2000 ms,
                               at least 50)
<bin> schedule:work            run the scheduled tasks (checks every 30 s, as Node)
<bin> channels:work            the channel server on CHANNELS_PORT (Node's protocol)
<bin> db:seed [--class <Name>] run the seeders in order, or just one
TYLIX_DESCRIBE=1 <bin>         print the description (below) and exit 0
```

The working directory is the app's folder (where `.env` and `.tylix/`
are). Settings come from the environment, then `.env`, then
`.tylix/config.json` (written by the CLI before every build), then the
defaults, as Node's `loadConfig` layers them.

`TYLIX_DESCRIBE=1` wins over any argument. It must not open the database
or bind a port: `tylix dev` runs it after every build, before the server.

### Exit codes

| Code | When |
|---|---|
| 0 | served until SIGTERM/SIGINT and stopped cleanly; a command finished; described |
| 1 | could not start (bad setting, port in use, database unreachable); a command failed (a seeder threw, `--class` names no seeder, nothing registered for `queue:work` / `schedule:work`) |
| 2 | unknown command (the first argument doesn't start with `-` and isn't one above), with a message naming the commands |

### Signals

SIGTERM and SIGINT: stop taking requests, finish the open ones (and the job
a worker is running), then exit 0. `tylix dev` sends SIGTERM before a
restart and SIGKILL after 3 s.

### Output

Log lines go to stdout/stderr. In development `tylix dev` relays them
prefixed with `[<backend>]` and drops the "listening on" line. Writing
`storage/logs` in Node's format is B1 (`docs/roadmap/BACKENDS.md` §5.8).

## The description (`TYLIX_DESCRIBE=1`)

One line of JSON on stdout. Shape: `schema.json`. Example (from the
subsystems fixture):

```json
{
  "version": 1,
  "backend": "rust",
  "routes": [
    { "method": "POST", "pattern": "/api/cache/set", "auth": false, "permission": null, "body": "Named", "response": "unknown" }
  ],
  "definitions": ["export interface Named {\n  name: string\n  value: unknown | null\n  ttl: number | null\n  at: unknown | null\n}"],
  "jobs": ["RustEcho", "RustFails", "RustFlaky"],
  "channels": ["chat"],
  "seeders": ["First", "Second"],
  "schedule": []
}
```

- `routes`: in registration order. `body` and `response` are TypeScript
  types; `definitions` holds every declaration they name, complete, so the
  CLI can write `app/types/api.d.ts` without knowing the language.
- `validation` (optional, per route): the body's rules when the route
  checks them (Node `validated(schema)`, Rust `Valid<T>`, Go `PostJSON` /
  `PutJSON` / `PatchJSON`), as `[{ "field", "rules": [{ "rule", "value"?,
  "flags"?, "message"? }] }]`, in field and rule order. Only the rules the
  browser runs (the names in schema.json); `unique` and custom rules are
  left out. `value` is the number, the `oneOf` values, the pattern source
  (a leading `(?i)`, `(?s)` or `(?m)` moves to `flags`), or `confirmed`'s
  other field; `message` only when the rule has its own. The CLI writes
  these to `app/types/api.rules.json` for `form … from` in `.tyx` pages.
- `upload` (optional, per route): the route takes files
  (`contract/http/uploads.md`), with its rules `{ maxBytes, maxFiles,
  types }`. The typed client's body is then `FormData`, and `body` types
  the text fields.
- Field types follow the same rules on every backend: a required field is
  its type, an optional one is `T | null`; JSON numbers are `number`, any
  JSON is `unknown`; names are the JSON names (after renames).
- `jobs`, `channels`, `seeders`: names, plain strings shared with every
  other backend (a job dispatched by Node runs on whichever worker
  registers its name).
- `serverBuild` (optional): present only when the binary serves a
  server-rendered hosted frontend. It is the `serverBuild` from the
  frontend manifest the binary embeds, the digest its render workers must
  report (`contract/frontend/render.md`). `tylix doctor` compares it with
  `dist/server`.

`golden/subsystems.json` is the description of the subsystems fixture
with the backend's own job names written as `<Label>Echo`, ... Every
backend's fixture must print exactly it, so `useApi` gets the same types
whichever backend serves the API.

## Fixture servers (for the other contract modules)

Each backend brings one fixture program per module
(`contract/lib/backends.mjs`): it registers the same routes, jobs and
channels as `contract/<module>/fixture` and takes the app folder as an
argument instead of the working directory:

```
<fixture> --app <dir> [--pack <file>]          serve (contract/http: --pack serves the
                                               pages and public/ from a pack)
<fixture> queue:work --app <dir> [--poll <ms>] contract/subsystems
<fixture> channels:work --app <dir>            contract/subsystems
<fixture> db:seed --app <dir> [--class <Name>] contract/subsystems
```

In `contract/subsystems` the fixture's jobs are `<Label>Echo`,
`<Label>Flaky` (fails its first attempt) and `<Label>Fails` (always fails
with "gave up"), with `<Label>` the backend's label (`Rust`, `Go`, `Java`).
Each writes a `job_results` row with `worker` set to the backend's name
(`rust`), and its seeders `First` and `Second` write rows with worker
`<name>-seeder`.
