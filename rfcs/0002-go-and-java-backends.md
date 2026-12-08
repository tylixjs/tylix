# RFC 0002: Go and Java backends (`tylix-go`, `tylix-java`)

- Status: accepted (owner decision, 2026-12-08: gate G5 in
  `docs/ROADMAP.md`). Go first; Java starts when Go reaches G3. B0 is
  the first step.
- Builds on: RFC 0001 (Rust backend). Everything RFC 0001 calls "the
  contract" applies here unchanged.
- Companion: RFC 0003 (hosted frontends on every backend) and
  `docs/roadmap/BACKENDS.md` (the feature-by-feature checklist, auth,
  PDF/Excel, branding).

## Summary

`backend` in `tylix.config` gains two values:

```ts
export default defineConfig({
  backend: 'go', // 'node' (default) | 'rust' | 'go' | 'java'
})
```

As with Rust, only the API server changes. The `.tyx` pages, error pages,
`.env`, migrations, the database, the auth tables and cookies, the typed
`useApi` client and the `tylix` CLI stay the same. An app can move between
any two backends without signing anyone out, and both backends can run
against one database at the same time.

Rust proved the approach: a contract produced by Node and replayed against
the new server, byte for byte. Go and Java follow the same steps, so most
of this RFC covers what is different about each language. The shared
design (page bundle, auth, dev proxy, `TYLIX_DESCRIBE`) is in RFC 0001.

## Why these two

- **Go**: one static binary like Rust, compiles in seconds, so the dev loop
  is faster than cargo. Easier to hire for and to contribute to than Rust.
  `//go:embed` makes "pages inside the binary" a one-liner.
- **Java**: lets teams already on the JVM use Tylix pages with the backend
  language they know. Java 21 virtual threads give blocking-style handlers
  that scale like async ones, so handlers read like the Node ones.

## Non-goals (v1)

The same as RFC 0001: no page compiler or SSR in Go or Java, no MongoDB,
and no migration runner (`tylix migrate` stays the only one). Also:

- Kotlin, Scala or Clojure APIs. Java only; Kotlin works through Java
  interop but gets no dedicated API in v1.
- Spring Boot integration. `tylix-java` is its own small framework so the
  contract stays in our hands (headers, cookies, error bodies). A Spring
  starter can come later if users ask.
- GraalVM native images in v1 (planned as J7, opt-in).

## Keywords at a glance

The same idea in all four backends. Names follow each language's
conventions; behaviour and the responses produced are identical.

| Concept | Node | Rust | Go | Java |
|---|---|---|---|---|
| Register a route | `router.get('/api/posts/:id', show)` | `r.get("/api/posts/:id", show)` | `tylix.Get(r, "/api/posts/:id", show)` | `@GET("/api/posts/:id")` |
| Signed-in only | `.auth()` | `.auth()` or an `AuthUser` argument | `.Auth()` | an `AuthUser` parameter, or `@Auth` |
| Permission | `.permission('posts.create')` | `.permission("posts.create")` | `.Permission("posts.create")` | `@Permission("posts.create")` |
| Check in a handler | `permissions.for(user).authorize('x')` | `ctx.authorize(&user, "x")` | `c.Authorize(user, "x")` | `ctx.authorize(user, "x")` |
| Stop with a status | `abort(404)` | `abort!(404)` / `.or_abort(404)` | `return tylix.Abort(404)` | `throw Abort.of(404)` |
| Route param | `req.params.id` | `Path(id): Path<i64>` | `c.ParamInt64("id")` | `@Param long id` |
| Validated body | generated validator | `Valid<NewPost>` | handler argument `in NewPost` | `@Valid NewPost input` |
| Required field | `required` rule | not `Option<T>` | not a pointer (`*T` is optional) | not `Optional<T>` |
| Model | `Post` (ORM) | `#[derive(Model)]` | `tylix.Model` embedded + tags | `@Model` record |
| Find or 404 | `Post.findOrFail(id)` | `Post::find(..).await?.or_abort(404)?` | `tylix.FindOrFail[Post](c, id)` | `Post.findOrFail(ctx, id)` |
| Queue a job | `dispatch('SendWelcome', payload)` | `ctx.dispatch("SendWelcome", json!(..))` | `c.Dispatch("SendWelcome", payload)` | `ctx.dispatch("SendWelcome", payload)` |
| Handle a job | `export const SendWelcome = { handle }` | `jobs.job("SendWelcome", f)` | `jobs.Handle("SendWelcome", f)` | `@Job("SendWelcome")` |
| Cache | `cache.remember(key, ttl, fn)` | `ctx.cache().remember(..)` | `c.Cache().Remember(key, ttl, fn)` | `ctx.cache().remember(key, ttl, fn)` |
| Broadcast | `broadcast(channel, data)` | `ctx.broadcast(channel, &data)` | `c.Broadcast(channel, data)` | `ctx.broadcast(channel, data)` |
| Typed client | inferred | `#[derive(Api)]` | any exported struct a handler returns | any record a handler returns |

Job names, cache keys, channel names and permission names are plain
strings shared by every backend, so a job dispatched from a Go handler can
be run by a Node, Rust or Java worker that has a handler for it.

## Go (`tylix-go`)

### What an app looks like

```
my-app/
  app/pages/...            unchanged (.tyx)
  database/migrations/...  unchanged (run by `tylix migrate`)
  server/
    go.mod                 requires github.com/tylixjs/tylix/go
    main.go                tylix.New().Routes(routes.All).Run()
    routes/posts.go
    models/post.go
  tylix.config.ts          backend: 'go'
```

### Syntax

Routes and handlers. Handlers are plain functions; generics give the
compiler (and `TYLIX_DESCRIBE`) the request and response types, so a
wrong signature is a compile error, not a startup error.

```go
package routes

import (
    "net/http"

    "github.com/tylixjs/tylix/go/tylix"
    "my-app/server/models"
)

func Posts(r *tylix.Router) {
    tylix.Get(r, "/api/posts", index)
    tylix.Get(r, "/api/posts/:id", show)
    tylix.Post(r, "/api/posts", create).Permission("posts.create")
}

func show(c *tylix.Ctx) (*models.Post, error) {
    return tylix.FindOrFail[models.Post](c, c.ParamInt64("id")) // 404 when missing
}

func create(c *tylix.Ctx, in models.NewPost) (*models.Post, error) {
    user := c.User() // set because the route has .Permission (implies .Auth)
    if err := c.Authorize(user, "posts.publish"); err != nil {
        return nil, err // 403 page or { "error": ... }, as in Node
    }
    c.Status(http.StatusCreated)
    return tylix.Create[models.Post](c, tylix.Map{
        "title": in.Title, "body": in.Body, "user_id": user.ID,
    })
}
```

As built in G1 (2026-12-08), a handler is `func(c *tylix.Ctx) (T, error)`
and `tylix.Post` returns a `*tylix.Route` (`.Use(middleware)` today,
`.Permission(...)` with G4). The typed input (`in models.NewPost`) comes
with validation in G4; until then a handler reads `c.Body()`, the JSON
exactly as Node's `req.body` holds it.

Models and validation are struct tags. JSON names are the column names.

```go
package models

type Post struct {
    tylix.Model `table:"posts" softDeletes:"true" fillable:"title,body,user_id"`

    ID        int64  `json:"id"`
    Title     string `json:"title"`
    Body      string `json:"body"`
    UserID    int64  `json:"user_id" belongsTo:"User"`
    CreatedAt string `json:"created_at"`
    UpdatedAt string `json:"updated_at"`
}

type NewPost struct {
    Title   string  `json:"title" validate:"max_length=255"` // required: not a pointer
    Body    string  `json:"body"`
    Summary *string `json:"summary"`                         // optional
}
```

Jobs and scheduled tasks:

```go
func main() {
    tylix.New().
        Routes(routes.Posts).
        Jobs(func(j *tylix.Jobs) {
            j.Handle("SendWelcome", func(c *tylix.Ctx, p WelcomePayload) error {
                return c.Mail(mail.Welcome(p.Email))
            })
        }).
        Schedule(func(s *tylix.Schedule) {
            s.Every("0 3 * * *", "prune-sessions", pruneSessions)
        }).
        Run()
}
```

### Building blocks

| Package | Does | Built on |
|---|---|---|
| `tylix` | `App`, `Router`, `Ctx`, `Abort`, generic `Get/Post/...`, models, jobs, schedule | the packages below |
| `tylix/http` | Server, router (`/posts/:id`), security headers, CSP, same-origin write check, body limits, compression, error pages, `/health`, `/ready`. Built in G1 as part of package `tylix` itself: a package named `http` would shadow `net/http` in every file that uses both | `net/http` |
| `tylix/env` | `.env` files and `.tylix/config.json`, layered as Node's `loadConfig` does (G1) | standard library |
| `tylix/pages` | Page bundle, `public/`, PWA files, the embedded pack | `embed`, `klauspost/compress/zstd` |
| `tylix/auth` | scrypt hashes, HKDF keyring, HS256 tokens, refresh rotation, cookies, TOTP | `golang.org/x/crypto` (scrypt, hkdf), `crypto/hmac` |
| `tylix/db` | Pool, query builder mirroring the ORM, ordered rows | `database/sql`, `pgx`, `go-sql-driver/mysql`, `modernc.org/sqlite` |
| `tylix/mail`, `queue`, `cache`, `channels` | Same drivers and tables as Node | `net/smtp` or `wneessen/go-mail`, `redis/go-redis` |
| `tylix/validate` | `@tylix/shared/validation` rules and messages | struct tags + reflection |

`modernc.org/sqlite` is pure Go, so `CGO_ENABLED=0` builds a fully static
binary for every target.

### Go traps to design for up front

- **JSON escaping.** `encoding/json` writes `<`, `>` and `&` as `<`
  etc. Node doesn't, so every response would differ byte for byte. Use an
  encoder with `SetEscapeHTML(false)` everywhere; the page-props slot keeps
  its own escaping (`</script` → `<\/script`, `<!--` → `<\!--`).
- **Key order.** Go maps marshal with sorted keys. Database rows must keep
  column order (the Rust trap with `swap_remove`), so rows are an ordered
  type (`tylix.Row`), never `map[string]any`.
- **Big integers.** Decode request JSON with `UseNumber()` so ids past
  2^53 aren't rounded.
- **Required vs empty.** A missing `"title"` and `"title": ""` both decode
  to `""`. Validation must read presence from the raw JSON, not the struct.
- **Times.** Format as Node's `toISOString()` (`2026-12-04T09:30:00.000Z`,
  always milliseconds, always UTC); read MySQL DATETIME with `loc=UTC` (the
  host-local shift seen with mysql2).
- **scrypt.** ~32 MiB and tens of ms per call: cap concurrent hashes with a
  semaphore so a login burst can't exhaust memory.
- **NFC.** Normalize passwords with `golang.org/x/text/unicode/norm`.

## Java (`tylix-java`)

### What an app looks like

```
my-app/
  app/pages/...            unchanged (.tyx)
  database/migrations/...  unchanged
  server/
    build.gradle.kts       plugins { id("dev.tylix") }, depends on dev.tylix:tylix
    src/main/java/app/Main.java
    src/main/java/app/routes/PostController.java
    src/main/java/app/models/Post.java
  tylix.config.ts          backend: 'java'
```

### Syntax

Controllers use annotations. An annotation processor (part of the
`dev.tylix` Gradle plugin) reads them at compile time to register the
routes and to write their types for `TYLIX_DESCRIBE`, so there is no
classpath scanning or runtime reflection on startup (which also keeps the
door open for native images).

```java
package app.routes;

import dev.tylix.*;
import app.models.*;

@Controller
public final class PostController {

    @GET("/api/posts/:id")
    public Post show(Ctx ctx, @Param long id) {
        return Post.findOrFail(ctx, id); // 404 when missing
    }

    @POST("/api/posts")
    @Permission("posts.create")
    @Status(201)
    public Post create(Ctx ctx, AuthUser user, @Valid NewPost input) {
        ctx.authorize(user, "posts.publish"); // throws: 403 page or { "error": ... }
        return Post.create(ctx, Map.of(
            "title", input.title(), "body", input.body(), "user_id", user.id()));
    }
}
```

`@GET`/`@POST` are upper case so they never clash with a model named
`Post`. An `AuthUser` parameter makes the route signed-in only, as the
`AuthUser` argument does in Rust.

Models are records; components map to columns in snake_case
(`userId` ↔ `user_id`), and the JSON keys are the column names.

```java
@Model(table = "posts", softDeletes = true, fillable = {"title", "body", "user_id"})
public record Post(
    long id,
    String title,
    String body,
    @BelongsTo(User.class) long userId,
    String createdAt,
    String updatedAt
) {}

public record NewPost(
    @MaxLength(255) String title,   // required: not Optional
    String body,
    Optional<String> summary        // optional
) {}
```

Jobs and scheduled tasks:

```java
@Job("SendWelcome")
public final class SendWelcome implements JobHandler<WelcomePayload> {
    public void handle(Ctx ctx, WelcomePayload p) {
        ctx.mail(Welcome.to(p.email()));
    }
}

@Scheduled(cron = "0 3 * * *", name = "prune-sessions")
public void pruneSessions(Ctx ctx) { ... }
```

### Building blocks

| Module | Does | Built on |
|---|---|---|
| `dev.tylix:tylix` | `App`, annotations, `Ctx`, `Abort`, models, jobs, schedule | the modules below |
| `tylix-http` | Server, router, security headers, CSP, write check, body limits, compression, error pages, `/health`, `/ready` | Jetty 12 (virtual threads) |
| `tylix-pages` | Page bundle, `public/`, PWA files, the pack in the jar | `zstd-jni` |
| `tylix-auth` | scrypt, HKDF, HS256, refresh rotation, cookies, TOTP | JDK `javax.crypto` (HMAC), Bouncy Castle (scrypt, HKDF) |
| `tylix-db` | Pool, query builder, ordered rows | JDBC, HikariCP, MySQL/MariaDB/Postgres/xerial SQLite drivers |
| `tylix-mail`, `queue`, `cache`, `channels` | Same drivers and tables as Node | Jakarta Mail (Angus), Lettuce |
| `tylix-processor` | Annotation processor: routes, `describe`, validators | `javax.annotation.processing` |
| `dev.tylix` Gradle plugin | Wires the processor, `tylix build` packaging, dev restarts | Gradle |

Java 21 is the floor (virtual threads, records, pattern matching).

### Java traps to design for up front

- **JSON.** Jackson with `LinkedHashMap` rows (column order), no pretty
  printing, `WRITE_DATES_AS_TIMESTAMPS` off, and numbers written the way
  `JSON.stringify` writes them (`1.0` must be `1`).
- **Headers.** Jetty adds `Server` and `Date` headers and may change header
  casing; the contract compares headers, so turn the extras off and test.
- **Times.** JDBC drivers shift DATETIME into the JVM zone: set
  `connectionTimeZone=UTC` (MySQL) and run the JVM with `-Duser.timezone=UTC`
  in the scaffold.
- **scrypt.** CPU-bound and memory-heavy: run it on a small bounded pool,
  not on unlimited virtual threads.
- **NFC.** `java.text.Normalizer`.
- **Start time.** The JVM starts in ~0.5-1 s; the dev proxy must hold API
  requests during a restart instead of answering 502 (Rust has the same
  window, shorter).

## Shared work first: B0, a backend-neutral harness

Rust's contract runners, CLI hooks and e2e test know about exactly two
backends (`--only node|rust|rust-pack`, `rustBackend.js`, `rustConfig.js`).
Before Go or Java code is written, make that list open:

- **Backend drivers in the CLI.** `packages/cli/src/server/backends/` with
  one module per backend (`rust.js`, `go.js`, `java.js`) behind one
  interface: `toolchain()`, `build({ release })`, `start({ port, env })`,
  `describe()`, `parseCompileErrors(output)`, `scaffold(dir)`,
  `generators`. `tylix dev`, `build`, `start`, `doctor`, `tinker` and
  `make:*` call the interface, never a language by name.
- **Contract runners take a target list.** `contract/*/run.mjs --only
  node,go`, each non-Node target starting its fixture server through the
  same driver. Every fixture app (`contract/*/fixture`) gets a `server-go/`
  and `server-java/` next to the Rust example, registering the same
  routes.
- **`TYLIX_DESCRIBE` becomes a contract.** Pin the JSON the binary prints
  (`contract/describe/schema.json`) and check that each backend's output for
  the fixture produces the same `api.d.ts`.
- **e2e per backend.** `e2e/rust-backend.mjs` becomes `e2e/backend.mjs
  --backend rust|go|java`.

Proof: the Rust suites pass unchanged through the new driver interface.

## Commands

The `tylix` CLI stays one Node program for every backend. Each command is
one of five kinds, and that kind decides what a new backend has to build.

1. **Neutral**: works on files, the database or the page bundle, never on
   backend code. Nothing to build.
2. **Delegated**: the CLI runs the app's binary (or jar) with a
   subcommand. The backend must implement that subcommand.
3. **Generator**: writes backend code. Each backend needs its own
   templates.
4. **Lifecycle**: builds, runs or checks the server. Implemented once per
   backend in its CLI driver (B0).
5. **Refused**: writes Node-only code. A non-Node app gets an error that
   says what to do instead (as `makeRust.js` does for Rust).

| Command | Kind | Node | Rust today | Go / Java |
|---|---|---|---|---|
| `dev` | lifecycle | in-process | cargo build + proxy, rebuild on save | `go build` / Gradle continuous build + proxy |
| `build` | lifecycle | pages + CSS (+ Vite) | + `cargo build --release`, bundle embedded | + `go build` (embed) / jar (+ `jlink`) |
| `start` (`--workers`) | lifecycle | Node cluster | runs the binary (one process, multi-threaded) | runs the binary / `java -jar`; `--workers` ignored with a note |
| `check` | neutral | `.tyx` typecheck | **gap**: `.tyx` only, no `cargo check` errors (B1) | same; plus `go vet` / `javac` errors in the same report |
| `list:features` | neutral | `app/Features` | **gap**: shows Node features only | every backend lists its routes from `describe` (B0) |
| `doctor` | lifecycle | Node, DB, env | + cargo, crate | + Go toolchain / JDK version, Gradle |
| `tinker` | delegated | REPL on the app | builds and starts the binary for `api()` calls | same as Rust, via the driver |
| `routes:types` | delegated | from the router | `TYLIX_DESCRIBE=1` | `TYLIX_DESCRIBE=1` (pinned in B0) |
| `migrate`, `migrate:*`, `make:migration` | neutral | Node runner | Node runner | Node runner (the only one, by design) |
| `db:seed` (`--class`) | delegated | `app/seeders` | `<bin> db:seed` | `<bin> db:seed` |
| `queue:work` | delegated | Node worker | Rust jobs in the binary, JS jobs in Node, side by side | same split: each worker claims only jobs it has a handler for |
| `queue:failed`, `queue:retry`, `queue:flush`, `queue:prune` | neutral | `jobs` tables | same | same |
| `schedule:work` | delegated | `app/schedule` | `<bin> schedule:work` | `<bin> schedule:work` |
| `channels:work` | delegated | Node channel server | `<bin> channels:work` | `<bin> channels:work` |
| `off` / `on` (aliases `down` / `up`) | neutral | maintenance file | read by the binary | read by the binary (`contract/http` cases) |
| `make:queue-index`, `make:queue-retries` | neutral | write migrations | same | same |
| `log:tail`, `log:clear` | neutral | `storage/logs` files | **gap**: the binary logs to stdout only | write Node's log files and format (B1) |
| `export` | neutral | static pages | same | same |
| `deploy:init` | lifecycle | docker, fly, render, railway, pm2, static hosts | **gap**: templates assume Node | per-backend templates (B1) |
| `plugins`, plugin commands | neutral | Node plugins | CLI-side only | CLI-side only; plugins can't add backend code in v1 |
| `role:*` / permission commands | neutral | shared roles tables | same | same |
| `make:page`, `make:component`, `make:capability`, `make:error-page`, `make:icon`, `make:pwa` | neutral | frontend files | same | same |
| `make:feature`, `make:api`, `make:service` | generator | JS/TS | Rust in `server/` | Go / Java in `server/` |
| `make:job`, `make:mail`, `make:auth`, `make:permissions` | generator | JS/TS | Rust | Go / Java |
| `make:channel` | generator | JS | **gap**: writes JS only | Go / Java (and Rust, B1) |
| `make:pdf`, `make:export` | generator | `@tylix/pdf`, `@tylix/excel` | **gap**: none | see "PDF and Excel" below |
| `make:controller`, `make:validator`, `make:model`, `make:observer`, `make:trait` | refused | JS/TS | refused with a hint | refused with a hint |
| `field:add`, `field:remove`, `remove:feature` | refused | JS/TS | refused with a hint | refused now; generated for every backend once models come from the schema (Phase 1-2) |

### The binary's own command line

"Delegated" commands need every backend binary to accept the same
arguments. Pinned (B0, 2026-12-08) in `contract/describe/README.md`, from
what the Rust binary does:

```
<bin>                          serve (PORT, HOST from .env)
<bin> db:seed [--class X]      run seeders, exit 0 / 1
<bin> queue:work [--poll <ms>] the jobs this binary registers
<bin> schedule:work
<bin> channels:work
TYLIX_DESCRIBE=1 <bin>         print { version, backend, routes, definitions, jobs, channels, seeders, schedule } and exit
```

Exit codes (2 for an unknown command), `SIGTERM` handling (finish open
requests and the current job, then exit) are part of the same contract;
`contract/describe/run.mjs` checks them with `schema.json` and a golden
description every backend's fixture must print. `queue:work --batch` is
Node-only for now (the binary claims 5 at a time); the log line format
comes with B1.

## Beyond the API: everything else that must match

Things a Node app gets today that are not HTTP routes. Each one needs a
contract case or a documented "Node only" decision (gate G3), on every
backend.

| Area | Node today | Rust today | Plan for Go / Java (and Rust where it lags) |
|---|---|---|---|
| Debug page (`APP_DEBUG`) | full payload and page (`buildDebugPayload`) | message only | same payload JSON from every backend; Node's page renders it (B1) |
| Log files and format | `storage/logs`, channels, levels | stdout/stderr | Node's files, line format and channels (B1) |
| Metrics (`METRICS=true`, `/metrics`) | Prometheus text format | path exempt from maintenance, not served | same metric names and format; a `contract/http` case (B1) |
| Rate limits | shared store keys | shared keys | shared keys (in `contract/auth`) |
| Maintenance mode | file + allow list + bypass | same | same |
| PWA files, service worker | `@tylix/pwa` | served from the bundle | served from the bundle |
| Permissions rules in code | `app/permissions` (JS) | `Permissions::rule` | `Permissions.Rule` / `@Rule`; roles and grants stay in shared tables |
| PDF and Excel (`@tylix/pdf`, `@tylix/excel`) | yes | none | each backend builds the document description (plain data); the Node sidecar or a queued Node job renders it; an embedded JS engine later where vectors pass. Steps D0-D5 in `docs/roadmap/BACKENDS.md` §3 |
| Testing (`@tylix/cli/testing`) | in-process client on the real DB | none for Rust handlers | each language gets its own test client (`cargo test`, `go test`, JUnit) on the same `{ status, data }` shape; black-box tests can use `tylix test --backend` against the running binary |
| Observers / model events | yes | not run (writes come from Rust) | handler-level hooks only; document that Node observers don't fire for writes made by another backend |
| Plugins | Node | none | out of scope for v1 (CLI-side plugins still work) |
| OpenTelemetry / request ids | request ids | request ids | request ids now; tracing with each language's OTel SDK later |

**B1 (Rust catch-up)** runs right after B0, beside the Go steps: logs,
debug payload, metrics, `make:channel`, deploy templates. Rust's TOTP and
recovery codes landed first (2026-12-08); the owner then started G1. Go
and Java copy Node's bytes (the contract), so a Rust gap doesn't block
the Go step that closes the same gap.

## Plan

Steps mirror R0-R6. Each step is done when its contract module passes on
the new backend, not when the code exists. Go runs first; Java starts
when Go reaches G3, so B0's interfaces have been used by two languages
before a third depends on them.

| Step | Go | Java | Proof |
|---|---|---|---|
| B0 | (shared) | (shared) | Rust suites green through the driver interface; `contract/describe` pinned (descriptions + binary command line). Done 2026-12-08: `packages/cli/src/server/backends/`, `contract/lib/backends.mjs` (`--only`), `contract/describe`, `contract/validation/vectors.json`, `tylix test`, `e2e/backend.mjs` |
| B1 | (Rust catch-up) | (Rust catch-up) | log files, debug payload, `/metrics`, `make:channel` and deploy templates on Rust, each with a contract case |
| 0 | **G0** module in `go/`, CI (`go vet`, `staticcheck`, `go test -race`), `tylix/auth`. Done 2026-12-08: `go/auth`, `go/ordered` (JSON in key order, `JSON.stringify` bytes), vectors both ways | **J0** Gradle build in `jvm/`, CI (`gradle check`, Error Prone), `tylix-auth` | `contract/auth/vectors.json` both ways |
| 1 | **G1** `tylix/http` + `tylix/pages`: pages, error pages, `public/`, headers. Done 2026-12-08: packages `tylix`, `pages`, `env`, `cmd/tylix-pack`; 88/88 from disk and from a pack | **J1** same on Jetty | `contract/http`: every case passes and equals Node byte for byte, from disk and from the embedded pack |
| 2 | **G2** `tylix/db` (SQLite first) + auth endpoints on the shared tables | **J2** same on JDBC | `contract/auth` on one database with Node: same steps, plus the `auth.mixed` steps (log in on Node, refresh on Go/Java, and back) |
| 3 | **G3** `tylix dev` (go build + restart), `create-tylix --backend go`, typed client from `describe` | **J3** same with Gradle continuous build | `e2e/backend.mjs --backend go\|java`: scaffold, dev, build, start |
| 4 | **G4** models, validation, permissions, all four databases, OAuth, resets | **J4** same | `contract/auth --db all`; validation cases in `contract/http` |
| 5 | **G5** mail, queue, cache, channels, seeders, schedule | **J5** same | `contract/subsystems --db all --store all` with mixed workers (Node + Rust + Go + Java on one queue) |
| 6 | **G6** generators (`make:feature`, `make:api`, ...), `doctor`, `tinker`; deployer site type `tylix-go` in the Tylix family, on the deployer's existing `go` runtime plus Node for `tylix build` (as `tylix-rust` does) | **J6** same; `tylix-java` on the existing `java` runtime (JDK already installed by the deployer) | deploy and roll back from the deployer |
| 7 | (none) | **J7** opt-in GraalVM native image | `contract/http` + `contract/auth` on the native binary |

Hosted frontends (React, Vue, Svelte, Angular) on Go and Java are RFC 0003
steps F1-F3, done per backend as part of G3/J3 (client-rendered) and
G6/J6 (server-rendered).

Effort (ROADMAP scale): B0 M, B1 M, Go track XL, Java track XL.

Every step also ships its commands. A command is done for a backend when
the command table above says what it does there and `e2e/backend.mjs`
runs it (`db:seed`, `queue:work` with a mixed queue, `schedule:work`,
`channels:work`, `off`/`on`, `log:tail`, `routes:types`, `tinker --eval`).

## Production

- **Go:** `tylix build` compiles the pages, writes `.tylix/config.json`,
  then `CGO_ENABLED=0 go build -trimpath`. A `go:generate` step packs the
  bundle, config, `resources/mail` and `public/` for `//go:embed`. One
  static binary, no Node and no runtime libraries.
- **Java:** `tylix build` produces one runnable jar (`build/libs/app.jar`)
  with the same pack as a resource, plus a `jlink` runtime image when
  asked (`--runtime`), so the server needs no system JDK. Native image is
  J7.

Both expose `/health` and `/ready`, read `.env` over `.tylix/config.json`
over the defaults (as Node's `loadConfig` does), and run under systemd from
the deployer.

## Risks

- **Four implementations drift.** Same answer as RFC 0001, made stricter:
  a contract change is an RFC and must land on every Tier 1 backend in the
  same release. Proposed tiers: Tier 1 (Node, Rust) blocks releases; Go and
  Java are Tier 2 until they pass every module, then move to Tier 1.
- **Maintenance cost.** Every new auth or subsystem feature is written four
  times. Mitigation: features land in Node first with their contract
  module; the other backends get a tracking issue, not a blocker, while
  Tier 2. Gate G5 decides whether the cost is worth it.
- **Java dependency weight.** Jetty, Jackson, Bouncy Castle, HikariCP and
  drivers are a large tree next to Go's. Mitigation: `dependencyCheck` and
  an SBOM in CI; keep the module list above closed unless an RFC adds one.
- **Ecosystem expectations.** Java developers expect Spring and Go
  developers expect `net/http` handlers. Mitigation: `tylix.Router` accepts
  any `http.Handler` for an escape hatch (outside the contract), and a
  Spring starter is possible later.
