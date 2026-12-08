# RFC 0001: The Rust backend (`tylix-rs`)

- Status: accepted (owner decision, 2026-12-02). R0 to R5 done (R0-R4
  2026-12-02, R5 and the R3/R4 gaps 2026-12-03). R6 done in the deployer
  2026-12-03 (site type `tylix-rust`); prebuilt signed binaries and
  crates.io publishing moved to ROADMAP Phase 7.
- Supersedes: decision gate G2 in `docs/ROADMAP.md` ("proceed with Rust?").
- Contract so far: `contract/auth/vectors.json`, `contract/pages/README.md`
  and `contract/pages/props.json` (`npm run test:contract`), and the
  black-box modules `contract/http/run.mjs`, `contract/auth/run.mjs` and
  `contract/subsystems/run.mjs`.

## Summary

A Tylix app picks its backend: **Node** (today's) or **Rust**. Everything
else stays the same app: the `.tyx` pages, layouts, components and error
pages, `.env`, migrations, the database, the auth tables and cookies, the
typed `useApi` client, and the `tylix` CLI. An app can switch backends and
nobody is signed out, no password stops working, and no page changes.

```ts
// tylix.config.ts
export default defineConfig({
  backend: 'rust', // or 'node' (the default)
})
```

## Goals

1. **One frontend.** `.tyx` pages are compiled by the existing compiler, for
   both backends. Rust never reimplements the compiler.
2. **One contract.** Auth, request/response shapes, errors, cookies, headers
   and status codes are specified once and checked against both backends by
   the same black-box suite.
3. **One binary in production.** A Rust app deploys as a single executable
   with its pages and `public/` files embedded. No Node at runtime.
4. **Laravel's ergonomics with Rust's guarantees.** Handlers read like the
   TypeScript ones; the type system catches what Laravel finds at runtime.

## Non-goals (v1)

- A Rust page compiler or SSR in Rust. Pages are compiled ahead of time.
- MongoDB (see ROADMAP "out of scope").
- Running migrations from Rust. `tylix migrate` (Node) stays the only runner,
  so both backends share one migration history.

## What makes it different

Laravel needs PHP-FPM, a web server and a separate Vite build. Rust web
frameworks (Loco, Axum, Actix) stop at the API: the frontend is your
problem. Tylix's Rust backend is designed around four things neither has:

1. **Pages compiled ahead of time and embedded.** `tylix build` turns every
   page into a finished HTML document with a slot for its route params. The
   Rust server fills the slot and sends it: no template engine, no Node, no
   asset pipeline at runtime.
2. **A proven contract instead of "compatible".** `contract/` holds vectors
   and black-box tests produced by the Node backend. The Rust crates run
   them in their own unit tests (`cargo test`) and the HTTP suite runs
   against a live Rust server. Parity is a CI result, not a promise.
3. **End-to-end types across languages.** Rust handlers that return
   `Json<T>` with `#[derive(Api)]` generate the same `app/types/api.d.ts`
   the Node backend writes today, so `useApi('/api/posts')` is typed in the
   page whichever backend serves it.
4. **Mixed fleets.** Both backends share tables (`jobs`, `auth_sessions`,
   `mail_logs`, ...), so a Rust app can run `tylix queue:work` jobs, `tylix
   tinker` works against a Rust app's database, and an app can move one
   route group at a time behind the dev proxy.

## Architecture

```
            tylix build (Node)                     runtime
 app/pages/*.tyx ──compile──► .tylix/pages/   ┐
 app/pages/errors/*.tyx  ──►  .tylix/errors/  ├─ embedded ─► tylix-rs binary
 public/*                 ──► (hashed names)  ┘                │
  server/src/**/*.rs ── cargo build --release ────────────────┘
```

### Page bundle (the contract between the compiler and any server)

Specified in `contract/pages/README.md` (format version 1); this is the
outline. `tylix build` writes `.tylix/pages/`: one HTML file per page,
`_not-found` page and error page, and `manifest.json`:

```json
{
  "version": 1,
  "slot": "/*__TYLIX_PROPS__*/{}",
  "pages": [
    { "route": "/posts/:id", "file": "posts/[id].html", "params": ["id"] }
  ],
  "notFound": [{ "prefix": "/docs", "file": "docs/_not-found.html" }],
  "errors": { "404": "errors/404.html", "4xx": "errors/4xx.html", "5xx": "errors/5xx.html" },
  "files": { "posts/[id].html": { "slot": 48213, "source": "app/pages/posts/[id].tyx" } },
  "stylesheets": ["/tailwind.css?v=3f9a1c2b7e"]
}
```

Each HTML file contains `/*__TYLIX_PROPS__*/{}` at the byte offset
`files[file].slot`, where the page's props go. A server replaces those
bytes with the props as JSON, escaped the way the compiler escapes inline
scripts (`</script` as `<\/script`, `<!--` as `<\!--`), so a route param
can't end the script tag. The slot is found by offset, never by searching:
a page may print the marker text itself.
Route matching follows the Node rules: `pages` is in priority order and
the first match wins (fewest `:params` first, `Index` is the folder,
`[param]` is `:param`, case-sensitive, no trailing slash). Error pages use
the lookup the Node server uses since 2.1.2: `errors/<status>`, then
`errors/<N>xx`, then the built-in page, with props `status, code, title,
message, requestId, path`.

The Node backend uses the same bundle in production: `tylix start` serves
`.tylix/pages` when it matches the sources (it falls back to compiling a
page on its first request when they changed after the build), which keeps
both servers on one code path for pages. On a 123-page app a page takes
~5 ms from the bundle instead of ~100 ms, and the responses are byte for
byte the same.

Pages are large (each carries the runtime and every component: ~2.5 MB,
285 MB for that app) and nearly identical (729 KB in all with zstd
long-range), so the Rust binary embeds the bundle compressed.

### Crates (`crates/`, one Cargo workspace)

| Crate | Does | Built on |
|---|---|---|
| `tylix` | The facade apps depend on: `prelude`, `Ctx`, `abort!`, `App::run()` | all below |
| `tylix-core` | `.env` + `tylix.config` values (same names), logging, request ids, `HttpError` | `tracing` |
| `tylix-http` | Server, router (`/posts/:id`), middleware, security headers, CSP, same-origin write check, body limits, compression, error pages | `axum`, `tokio`, `tower` |
| `tylix-auth` | scrypt hashes, HKDF keyring, HS256 JWTs, refresh rotation with reuse detection, sessions, cookies, 2FA (TOTP) | `scrypt`, `hmac`, `sha2`, `hkdf`, `subtle` |
| `tylix-db` | Pool, query builder mirroring the ORM, `#[derive(Model)]` | `sqlx` (MySQL, MariaDB, Postgres, SQLite) |
| `tylix-pages` | Serves the page bundle, `public/`, the PWA files | `include_dir` / disk in dev |
| `tylix-mail`, `tylix-queue`, `tylix-cache`, `tylix-channels` | Same drivers and tables as the Node side | `lettre`?, `redis` (decided per RFC) |
| `tylix-macros` | `#[derive(Model, Api)]`, `routes!` | `syn`, `quote` |

Crypto is never hand-rolled (PLATFORM.md §12).

### What an app looks like

```
my-app/
  app/pages/...            unchanged (.tyx)
  app/pages/errors/...     unchanged
  database/migrations/...  unchanged (run by `tylix migrate`)
  server/
    Cargo.toml             depends on `tylix`
    src/main.rs            tylix::App::new().routes(routes::all).run()
    src/routes/posts.rs
    src/models/post.rs
  tylix.config.ts          backend: 'rust'
```

```rust
use tylix::prelude::*;

pub fn routes(r: &mut Router) {
    r.get("/api/posts", index);
    r.get("/api/posts/:id", show);
    r.post("/api/posts", create).permission("posts.create"); // signed in + allowed
}

async fn show(ctx: Ctx, Path(id): Path<i64>) -> Result<Json<Post>, Error> {
    Ok(Json(Post::find(ctx.db()?, id).await?.or_abort(404)?))
}

async fn create(ctx: Ctx, user: AuthUser, Valid(input): Valid<NewPost>) -> Result<(StatusCode, Json<Post>), Error> {
    ctx.authorize(&user, "posts.publish").await?; // 403 page / { "error": ... } on failure
    let post = Post::create(ctx.db()?, json!({ "title": input.title, "body": input.body, "user_id": user.user_id })).await?;
    Ok((StatusCode::CREATED, Json(post)))
}

#[derive(Model, Api, Serialize, Deserialize)]
#[model(table = "posts", soft_deletes, fillable(title, body, user_id))]
pub struct Post {
    pub id: i64,
    pub title: String,
    pub body: String,
    #[model(belongs_to = User)]
    pub user_id: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Validate, Api, Deserialize)]
pub struct NewPost {
    #[validate(max_length = 255)]
    pub title: String, // required: not an Option
    pub body: String,
}
```

Validation errors use the shape generated Node controllers return today
(`422`, `{ errors: { field: [messages] } }`); the Phase 3 contract RFC pins it
for both backends.
`abort(403)` in Node and `abort!(403)` / `.or_abort(403)` in Rust produce the
same response.

### Auth (shared byte for byte)

Pinned by `contract/auth/vectors.json` (generated from `@tylix/auth`):

- Passwords: `scrypt$<N>$<r>$<p>$<salt>$<key>`, key 64 bytes, N=2^15 r=8 p=3;
  the salt passed to scrypt is the **hex text**, not the bytes it encodes;
  input is NFC-normalized, with a fallback to the raw input for old hashes.
  Legacy `salt:key` hashes (Node default params) still verify.
- Keys: HKDF-SHA256 from `AUTH_SECRET` (a list during rotation), salt
  `tylix-auth/v2`, info `tylix-auth:hmac:<purpose>`; key ids from info
  `tylix-auth:kid` (9 bytes, base64url).
- Access tokens: HS256 JWT, header `typ: "<type>+jwt"` and `kid`, key per
  type (`jwt:access`, `jwt:email-verify`, ...), `exp` required, 5 s clock
  tolerance, 8 KiB max.
- Refresh: cookie `"<sessionId>.<secret>"`; the database keeps
  base64url(HMAC(`refresh` key, cookie value)) in `auth_sessions.token_hash`,
  rotates on every refresh with a 30 s grace for parallel tabs, and revokes
  the session when an old token is replayed after the grace.
- Cookies: `tylix_access_token` (path `/`) and `tylix_refresh_token` (path
  `/api/auth`), HttpOnly, SameSite=Lax, Secure in production.

### Development

`tylix dev` with `backend: 'rust'`:

1. Starts the Node page server as today (compiler, HMR, Tailwind watcher,
   type checks), with the API routes replaced by a proxy.
2. Runs `cargo build` for `server/`, starts the binary on a private port,
   and proxies `/api/*` (and any route the Rust router claims) to it.
3. On a `.rs` save, rebuilds and restarts the binary; the browser reloads
   when the new one is up. A compile error shows in the same dev error
   page the `.tyx` compiler uses, with the Rust file and line.

### Production

`tylix build` (pages + `cargo build --release`) produces
`target/release/<app>` with the page bundle and `public/` embedded.
`tylix deploy` and the deployer's "Tylix (Rust)" site type run it under
systemd, with the `/health` and `/ready` endpoints the Node server already
exposes.

## Plan

Each step ends with tests in CI. "Done" is the contract passing, not the
code existing.

| Step | Delivers | Proof |
|---|---|---|
| R0 | Toolchain in CI, `crates/` workspace, `tylix-auth` primitives | `cargo test` passes `contract/auth/vectors.json` |
| R1 | Page bundle: `tylix build` writes `.tylix/pages`; `tylix start` serves from it | Node e2e tests unchanged; bundle responses byte-identical to compiled ones (done 2026-12-02) |
| R2 | `tylix-http` + `tylix-pages`: serve pages, error pages, `public/`, security headers | HTTP conformance module `http.*` (done 2026-12-02: 77 cases, Rust = Node byte for byte, from disk and from a pack) |
| R3 | `tylix-db` + auth endpoints (register, login, refresh, logout, me, sessions) on the shared tables | `auth.core`, `auth.sessions` modules; log in on Node, refresh on Rust (done 2026-12-02: 56 steps equal after normalizing, 26 `auth.mixed` steps) |
| R4 | `tylix dev` / `create-tylix --backend rust`, typed client from Rust | scaffold-and-run test (done 2026-12-02: `e2e/rust-backend.mjs`) |
| R5 | Mail, queue, cache, channels | their conformance modules (done 2026-12-03: `contract/subsystems`, 32 steps on SQLite, MySQL, MariaDB and Postgres, with the database and the Redis store) |
| R6 | Deployer site type, release binaries | deploy + rollback a Rust app from the deployer (done 2026-12-03: `tylix-rust` site type, release builds in a cargo cache shared by releases, one binary per release so rollback runs the previous one, queue worker on the release binary; run locally, a real-server run is still owed) |

## Status notes (R2-R5, 2026-12-03)

What exists, and where it still falls short of the design above:

- **Routes.** `tylix::Router` registers handlers as in Node (`/posts/:id`)
  and learns each route's types from the handler's signature (`AuthUser`:
  signed in; `axum::Json<T>`, `Body<T>` or `Valid<T>`: the request body;
  `Json<T>`: the response). `#[derive(Api)]` writes the TypeScript,
  following serde's renames; the binary prints the routes with
  `TYLIX_DESCRIBE=1` and the CLI writes `app/types/api.d.ts` from them.
  `.auth()` and `.permission("posts.create")` guard a route;
  `ctx.can()` / `ctx.authorize()` check in a handler. There is no
  `Created<T>`: return `(StatusCode::CREATED, Json(post))`.
- **Validation.** `#[derive(Validate)]` and `Valid<T>`: the rules and
  messages of `@tylix/shared/validation` and the same `422 { errors }`
  answer. Rules are written on the struct, not generated from a schema.
- **Database.** `tylix-db` speaks SQLite, MySQL, MariaDB and PostgreSQL
  (CockroachDB too, but no suite runs on it yet), with the column types and
  value formats the ORM's migrations use. `#[derive(Model)]` gives `find`,
  `query`, `create`/`update` (fillable columns), soft deletes and
  `belongs_to`/`has_many`.
- **Auth.** Everything the generated AuthController does, on the same
  tables, cookies, tokens, rate-limit keys and store: register, verify and
  resend verification, login, refresh, logout, sessions, change, forgot and
  reset password, social sign-in (Google, GitHub; a flow started on one
  backend finishes on the other), `access` on `/api/me` from the roles
  tables, the breached-password check, and legacy two-part tokens.
- **Mail, queue, cache, channels (R5).** `tylix-mail` has the Node
  transports (log, SMTP, Resend, SendGrid, Postmark, Mailgun, SES, memory),
  the views in `resources/mail` and `mail_logs`. Jobs use the `jobs` table
  with Node's claim and retry rules; a Rust worker only claims jobs it has
  a handler for, so `tylix queue:work` runs the Rust and the JavaScript
  jobs of one app side by side. The cache and `broadcast()` go through the
  app's store (database, Redis or memory, with Node's keys), and the
  binary runs a channel server with Node's protocol (`tylix channels:work`).
- **Development.** `tylix dev` builds `server/` with cargo, runs it on a
  private port and proxies the API to it. A saved `.rs` file rebuilds and
  restarts it, refreshes the typed client and reloads the tabs. A compile
  error shows on every page in the dev error page, with the Rust file,
  line and code frame, and API calls answer `502` with the output.
- **Production.** `tylix build` compiles the pages, writes
  `.tylix/config.json` (what `tylix.config` sets, without secrets), then
  `cargo build --release`, whose `build.rs` packs `.tylix/pages`, the
  config, `resources/mail` and `public/` into the binary. `tylix start`
  runs it.
- **Settings.** The binary layers `.env` and the environment over
  `.tylix/config.json` over the defaults, as Node's `loadConfig` does.
- **Not yet.** Hosted frontends (React, Vue, Svelte, Angular) need the
  Node backend: their SSR, session injection and `frontend.protected`
  redirects run in Node. Resource rules written in JavaScript
  (`app/permissions`) don't run in Rust (register Rust ones with
  `Permissions::rule`). The crates are not on crates.io: the scaffold
  depends on them by git. The deployer ships Rust apps (R6, site type
  `tylix-rust`); its default deploy script doesn't run `tylix migrate`
  yet, for Node or Rust Tylix sites.

## Risks

- **Two implementations drift.** Mitigation: nothing ships without its
  contract module; contract changes are RFCs.
- **Compile times in dev.** Mitigation: the page server never waits on
  cargo; only `/api` waits, and only after a `.rs` save.
- **scrypt cost.** N=2^15 is ~32 MiB and tens of ms per login; Rust must run
  it on a blocking thread (`spawn_blocking`), never on the async executor.
