# Tylix Rust backend (`tylix-rs`)

The Rust side of `backend: 'rust'` (see `rfcs/0001-rust-backend.md`). Apps
keep their `.tyx` pages, database and CLI; these crates serve the API, and
in production the pages too, from one binary.

| Crate | Status |
|---|---|
| `tylix` | The crate apps depend on: `App`, `Router` (typed routes, `.auth()`, `.permission()`), `Ctx`, `AuthUser`, `Body<T>`, `Valid<T>`, the built-in auth routes (with OAuth and password resets), permissions, mail, queue, seeders and scheduled tasks (`db:seed`, `schedule:work`), cache, channels, the store (database, Redis, memory) and rate limits. R3-R5. |
| `tylix-macros` | `#[derive(Api)]` (a Rust type as TypeScript, for the typed client), `#[derive(Model)]`, `#[derive(Validate)]`. R4. |
| `tylix-http` | The server: routes, pages, `public/`, error pages, security headers, CSP, cross-site write check, body limits, JSON compression, PWA files, `/health`, `/ready`. Passes `contract/http`. R2. |
| `tylix-pages` | The page bundle (`.tylix/pages`), `public/` and the pack a release binary embeds. R2. |
| `tylix-db` | The app's database (SQLite, MySQL, MariaDB, PostgreSQL), rows as JSON objects in column order, a query builder, models. R3. |
| `tylix-auth` | Password hashes, keyring, tokens (and legacy ones), refresh hashes, cookies, sealed values, the breached-password hash. Passes `contract/auth/vectors.json`. R0/R3. |
| `tylix-mail` | Messages, views and the transports of `@tylix/mail` (log, SMTP, Resend, SendGrid, Postmark, Mailgun, SES, memory). R5. |
| `tylix-core` | `.env` and `.tylix/config.json` settings, `HttpError` / `abort!`, status texts, `toISOString()` times. |

## An app

`create-tylix my-app --backend rust` writes `server/` (a crate on
`tylix`) and `backend: "rust"` in `tylix.config`. Then, as for any app:

```sh
npx tylix dev      # pages from Node; the API from cargo's build, rebuilt on save
npx tylix build    # pages, then one release binary with them inside
npx tylix start    # runs that binary
```

```rust
use tylix::prelude::*;

#[derive(Serialize, Deserialize, Api)]
pub struct Post { id: i64, title: String }

async fn mine(ctx: Ctx, user: AuthUser) -> Result<Json<Vec<Post>>, Error> {
    Ok(Json(ctx.db()?.table("posts").where_eq("user_id", user.user_id).get_as().await?))
}

pub fn routes(r: &mut Router) {
    r.get("/api/posts/mine", mine); // in api.d.ts: auth: true, response: Post[]
}
```

Not in Rust yet: hosted frontends (React, Vue, ...) and permission rules
written in JavaScript. See the status notes in the RFC.

## Working on it

Needs Rust 1.88+ and a C toolchain for linking (`sudo dnf install gcc` /
`sudo apt install build-essential`).

```sh
cd crates
cargo test                                  # unit tests + the auth vectors
cargo clippy --all-targets -- -D warnings
cargo fmt --check
cd ..
node contract/http/run.mjs                  # HTTP: Node vs Rust, byte for byte
node contract/auth/run.mjs                  # auth: both servers on one database
node contract/subsystems/run.mjs            # cache, queue, mail, channels, seeders
node e2e/rust-backend.mjs                   # scaffold, dev, build, start
```

With MySQL, MariaDB, Postgres and Redis running (URLs as in
`tylix-db/tests/drivers.rs`, plus `TYLIX_TEST_REDIS=redis://...`):

```sh
cargo test -- --include-ignored             # in crates/: drivers and stores
node contract/auth/run.mjs --db all
node contract/subsystems/run.mjs --db all --store all
```

## The contract

- `contract/auth/vectors.json` is generated from `@tylix/auth` by
  `node scripts/auth-vectors.mjs`; `crates/tylix-auth/tests/contract.rs`
  replays it, and `--verify-rust` checks the other direction.
- `contract/http/run.mjs` builds `contract/http/fixture` and serves it with
  Node and with Rust (from disk and from a pack): every case must pass, and
  every Rust response must equal Node's (status, headers, body).
- `contract/auth/run.mjs` runs `contract/auth/fixture` (plus `tylix
  make:auth`) on one SQLite database with both servers at once: the same
  scenario on each must give the same responses once tokens, ids and times
  are replaced by placeholders, and the `auth.mixed` steps use both servers
  on the same accounts and sessions.
- `contract/subsystems/run.mjs` runs `contract/subsystems/fixture` with a
  Node and a Rust server, worker and channel server on one database and
  store: what either side caches, queues, mails or broadcasts, the other
  sees, and their rows match.

Change a contract only when the behaviour itself changes, and say so in the
commit.
