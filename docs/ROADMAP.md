# Tylix Roadmap

**Vision:** Tylix is the default, batteries-included full-stack framework for JavaScript developers, the way Laravel is for PHP. One schema describes the app. The JS backend and the Rust backend are both generated from it and proven identical by a shared conformance suite.

**Principles**

1. Schema first. Models are declared once, in a language-neutral file. Everything else is generated.
2. Contract first. The HTTP contract is a spec, and every backend must pass the same tests.
3. No shortcuts. A feature is done when it is tested, documented, and secure by default.
4. Hand-rolled where it teaches and differentiates (compiler, router, SMTP, charts). Proven libraries where hand-rolling is a security or correctness risk (crypto, `axum`, `sqlx`).
5. Great defaults, full escape hatches.
6. Never break users silently: semver, deprecation policy, codemods.

**Effort scale:** S (days), M (1-2 weeks), L (3-6 weeks), XL (6+ weeks).

## Decisions

| Date | Decision | Record |
|---|---|---|
| 2026-12-02 | **Rust backend: go.** Gate G2 is decided early by the owner. Apps choose `backend: 'node' \| 'rust'`; pages, auth, database and CLI are shared. The Rust work runs as its own track (R0-R6, Phase 4) next to Phases 1-3 instead of after them, and is gated by the contract, not by the schema DSL. | `rfcs/0001-rust-backend.md` |
| 2026-12-02 | The auth contract is pinned by vectors generated from `@tylix/auth` (`contract/auth/vectors.json`, `npm run test:contract`). Every backend's unit tests must pass them. | `scripts/auth-vectors.mjs` |
| 2026-12-02 | Page bundle format v1: each page's HTML with its props slot at a byte offset recorded in `manifest.json` (never found by searching), props written as the compiler's escaped JSON. `tylix start` serves it only while it matches the sources. | `contract/pages/README.md` |
| 2026-12-02 | Error pages are `app/pages/errors/<status>.tyx` (then `4xx`/`5xx`) for native pages and `app/views/pages/errors/<status>` (then `4xx`/`5xx`) for React, Vue, Svelte and Angular, picked by the same rule everywhere and shared by both backends through the page bundle. | CHANGELOG 2.1.2 |

---

## Overview

| Phase | Name | Effort | Exit gate |
|---|---|---|---|
| 0 | Foundations and cleanup | M | Fresh scaffolds clean on every DB, CI green |
| 1 | `@tylix/schema` (model DSL and IR) | L | Every current model round-trips |
| 2 | JS/TS backend generated from schema | XL | Existing apps behave identically |
| 3 | Contract spec and conformance suite | L | JS backend passes 100% (Rust: decided, see Decisions) |
| 4 | `tylix-rs` (track R0-R6, starts now) | XL | Passes the same suite on all DBs |
| 5 | Subsystem parity (queue, mail, cache, ...) | XL | Per-subsystem conformance |
| 6 | CLI and developer experience | L | `create-tylix --backend rust` end to end |
| 7 | Deploy and operations | L | Deployer ships Rust apps with rollback |
| 8 | Platform extras (admin, auth, payments, ...) | XL | Each extra ships with docs and tests |
| 9 | Docs, ecosystem, governance, 1.0 | XL | 1.0 criteria met |

Cross-cutting tracks (run through every phase): Security, Testing, Observability, Performance, Documentation, DX. See the end of this file.

---

## Phase 0: Foundations and cleanup

**Goal:** a clean, trustworthy base before building on it.

- [ ] Finish the move to the `tylixjs` GitHub org; repo and npm must always match (no publishing ahead of git)
- [ ] Monorepo layout: `packages/schema`, `packages/contract`, `crates/`, `docs/`, `rfcs/`
- [ ] CI: lint, typecheck, `node --test`, scaffold-and-migrate matrix (TS/JS x MySQL/Postgres/SQLite x pnpm/npm)
- [ ] Release automation: lockstep versioning of all packages, changelog from Conventional Commits, publish script, git tag
- [ ] Fix known scaffold bugs: Post generator emitting `.js` under TypeScript, duplicate migrations, raw-millisecond migration timestamps (use `YYYYMMDDHHMMSS`), `ensureDatabaseExists()` not wired into `bootstrap.js`
- [ ] Fix compiler bugs: `.toLocaleString(...)` after a dot, `<pre>` interpolation, nested mutation reactivity (`postsResource.data`)
- [ ] Finish the security-hardening list: gate `/api/_tylix/*`, register mass-assignment, `make:feature` auth default, per-route `public` in manifest, refuse to start without `AUTH_SECRET` in production, trust-proxy, query users instead of `User.all()`
- [ ] Abuse protection on auth endpoints: forgot-password and register rate limits, per-email and per-IP throttles
- [ ] Debug tooling: MySQL and Postgres error-kind tests
- [ ] RFC process: `rfcs/NNNN-title.md` for every architectural decision
- [ ] `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, license decision, issue and PR templates
- [ ] Threat model document (assets, actors, trust boundaries) used by every later phase

**Exit:** a fresh `create-tylix` scaffold migrates and runs on all three databases with zero manual fixes, enforced in CI.

---

## Phase 1: `@tylix/schema`

**Goal:** one language-neutral source of truth for models.

Example (`app/models/Post.model`):

```
model Post {
  table posts
  timestamps
  softDeletes

  fields {
    id
    title      string(255)  required
    slug       string       unique
    body       text
    published  boolean      default false
    author     belongsTo User
  }

  fillable [title, body, published]
  hidden   []

  relations {
    comments hasMany Comment
  }
}
```

- [ ] Grammar spec (RFC): models, enums, field types, modifiers, relations (belongsTo, hasOne, hasMany, manyToMany, polymorphic), indexes (single, composite, unique, fulltext), casts, defaults, UUID/ULID keys, JSON columns, soft deletes, timestamps
- [ ] Lexer, parser, validator, versioned IR (`schema.json`), line-accurate errors
- [ ] Escape hatches: hooks, computed attributes, policies and scopes as code files referenced by name
- [ ] Multi-tenancy declaration (`tenant scoped`) at the model level
- [ ] Authorization declaration (policy reference per model and action)
- [ ] CLI: `tylix schema:check`, `schema:export`, `schema:import`, `schema:format`, `schema:graph` (ERD output)
- [ ] VS Code extension: `.model` highlighting, diagnostics, go-to-definition for relations
- [ ] `schema:import` reads existing models and migrations so current apps adopt it
- [ ] Golden tests: every model in the starter and the deployer round-trips

**Exit:** all current models parse, validate, and regenerate their original behaviour.

---

## Phase 2: JS/TS backend generated from the schema

- [ ] Snapshot-based migration diffing (`schema.lock`): create and alter migrations generated from schema changes, replacing `field:add` and `field:remove`
- [ ] Destructive-change safety: rename detection, data-loss warnings, `--force` required
- [ ] Zero-downtime migration guidance and lints (add column nullable first, backfill, then constrain)
- [ ] Dialect layer for MySQL, Postgres, SQLite; reserved-word quoting everywhere
- [ ] Generated model classes, `.d.ts`, validators, factories, seeders
- [ ] ORM completion: query builder, transactions, nested relations, eager loading, `withCount`, scopes, pagination (offset and cursor), chunking, upserts, bulk ops, locks, raw queries with bindings
- [ ] N+1 detection in dev (warn in the debug overlay)
- [ ] Query log and slow-query reporting
- [ ] Read-replica support and multiple named connections
- [ ] Events and observers (created, updating, deleted, ...)
- [ ] Soft-delete semantics, restore, force-delete
- [ ] Model serialization rules (hidden, appends, resources)
- [ ] Decision recorded: MongoDB stays JS-only and outside Rust v1

**Exit:** the deployer regenerated from its schema behaves identically to today's.

---

## Phase 3: Contract spec and conformance suite

- [ ] Contract RFC: route naming, request and response envelopes, pagination, filtering and sorting params, error and validation format, status code rules, auth flow (cookie names, refresh rotation, lifetimes), CSRF, rate-limit headers, debug payload
- [ ] Generated OpenAPI 3.1 document (with Tylix extensions)
- [ ] Generated typed client for `useApi`, so `.tyx` pages get end-to-end types
- [ ] API versioning strategy (`/api/v1`) and deprecation headers
- [ ] Black-box conformance runner: takes a base URL and a fixture DB, language-independent
- [ ] Fixture apps covering CRUD, relations, auth, validation errors, uploads, pagination, rate limits
- [ ] Conformance in CI against the JS backend
- [ ] Contract-change process: any change is an RFC plus a suite update

**Exit:** the JS backend passes 100%. **Decision gate:** confirm the cost and value of Rust with real data before writing any.

---

## Phase 4: `tylix-rs`

Design: `rfcs/0001-rust-backend.md`. Runs as a track alongside Phases 1-3;
each step is done when its contract module passes.

- [x] **R0** Rust toolchain in CI, `crates/` workspace, `tylix-auth` (scrypt hashes, HKDF keyring, HS256 tokens, refresh hashes, cookies) passing `contract/auth/vectors.json`, and the reverse check (Rust-made hashes and tokens accepted by `@tylix/auth`). Done 2026-12-02
- [x] **R1** Page bundle: `tylix build` writes `.tylix/pages` (pages, `_not-found`, `errors/`, manifest, props slot); `tylix start` serves from it. Format: `contract/pages/README.md`, props vectors `contract/pages/props.json`. On Tylix Flux (123 pages) all 127 routes answer byte-identical to compiling, a page takes ~5 ms instead of ~100 ms, and a bundle older than the sources is never served. Done 2026-12-02
- [x] **R2** `tylix-http` + `tylix-pages`: pages, error pages, `public/`, security headers, same-origin write check, body limits, JSON compression, PWA files, `/health` and `/ready`. `contract/http/run.mjs`: 77 cases, Rust (from disk and from an embedded pack) matches Node byte for byte on all of them. Done 2026-12-02
- [x] **R3** `tylix-db` (SQLite first) and the auth endpoints on the shared tables: register, verify-email, login (shared throttle), refresh (rotation, grace, reuse detection), logout, logout-all, me, sessions, change-password. `contract/auth/run.mjs`: 56 steps match Node after normalizing tokens/ids/times, plus 26 cross-backend steps (log in on Node, refresh on Rust, and back). Done 2026-12-02
- [x] **R4** `tylix dev` with `backend: 'rust'` (proxy + cargo rebuild), `create-tylix --backend rust`, typed client from `#[derive(Api)]`. `e2e/rust-backend.mjs` scaffolds the starter on Rust and runs it in dev and production. Done 2026-12-02
- [x] **R5** Mail, queue, cache, channels on the shared tables. `contract/subsystems/run.mjs`: 32 steps (a value cached, a job dispatched, a mail sent or a message broadcast by either backend is seen by the other; Node and Rust workers share one queue), on SQLite, MySQL, MariaDB and Postgres with the database and the Redis store. Also the R3/R4 gaps: forgot/reset password, resend verification, social sign-in, roles and permissions, breached passwords, legacy tokens, `#[derive(Model)]`, `#[derive(Validate)]` + `Valid<T>`, `.auth()`/`.permission()` routes, MySQL/MariaDB/Postgres, `tylix.config` in the binary, Rust compile errors in the page overlay (`contract/auth/run.mjs`: 82 steps + 33 mixed, on every database). Done 2026-12-03
- [x] **R6** Deployer site type "Tylix (Rust)" (`tylix-rust`): `tylix build` on the server, cargo output cached across releases, one binary per release, rollback to the previous binary, queue worker on the release binary. Done 2026-12-03 (deployer 319688d), run locally; a deploy + rollback on a real server is still owed. Prebuilt signed binaries and crates.io stay in Phase 7

Crates (Cargo workspace in `crates/`):

- [x] `tylix-core`: `.env` config (same variable names), errors, logging
- [x] `tylix-db`: `sqlx` query layer mirroring the ORM API; migrations are still run by the Tylix CLI, never by Rust
- [x] `tylix-http`: `axum`-based, router built from manifests, middleware pipeline, response helpers, graceful shutdown, `abort!`/`HttpError` and the shared error-page lookup
- [x] `tylix-pages`: serves the precompiled page bundle (embedded in release builds), `public/` with `?v=` hashes, PWA files
- [x] `tylix-auth`: JWT and cookies, refresh rotation, rate limiting, password hashing compatible with the JS backend (switching backends must not reset users)
- [ ] `tylix-validate`: rules generated from the schema, identical error format
- [ ] `tylix-codegen`: structs, handlers, route registration from the IR
- [ ] Debug payload parity (`APP_DEBUG`)
- [ ] Release profile tuning, `cargo deny` and `cargo audit` in CI
- [ ] Supported targets: Linux x86_64 and aarch64 first

**Exit:** passes the Phase 3 suite on MySQL, Postgres and SQLite.

---

## Proposed: more backends, every frontend on every backend

RFC 0002 accepted 2026-12-08 (gate G5); RFC 0003 still a draft:

- `rfcs/0002-go-and-java-backends.md`: `backend: 'go' | 'java'`. A shared
  step B0 first (backend drivers in the CLI, contract runners that take a
  target list, `TYLIX_DESCRIBE` pinned as a contract), then tracks G0-G6
  and J0-J7 mirroring R0-R6, each step gated by the same contract modules.
- `rfcs/0003-hosted-frontends-on-every-backend.md`: React, Vue, Svelte and
  Angular on Rust, Go and Java. A document contract (F0), a build manifest
  (F1), client-rendered documents served natively by each backend (F2),
  SSR through a Node render worker the backend calls (F3), then dev,
  scaffolding and deployer support (F4-F6). Rust first.
- `docs/roadmap/BACKENDS.md`: the checklist for all of it. Every feature
  of every package on Node, Rust, Go and Java with the step that delivers
  it, Rust's own gaps (B1), backend branding in scaffolds, auth, PDF and
  Excel (D0-D5), the reference app, workspaces, and what was taken from
  the external polyglot proposal.

---

## Phase 5: Subsystem parity

Each subsystem gets its own conformance module, JS first, then Rust.

- [ ] Cache: drivers (database, memory, Redis), tags, locks, atomic increments
- [ ] Queue and jobs: drivers (database, Redis), retries and backoff, delayed jobs, batches, chains, unique jobs, failed-jobs table and UI
- [ ] Scheduler: cron expressions, overlap prevention, single-server mode
- [ ] Mail: SMTP (decide hand-rolled vs `lettre` in Rust), templates, queueing, attachments, preview inbox for the log driver
- [ ] Notifications: one API over mail, database, SMS and push channels
- [ ] Events and listeners
- [ ] WebSocket channels: private and presence channels, auth, reconnect, backpressure
- [ ] Server-Sent Events as a lighter realtime option
- [ ] File storage: local, S3-compatible, signed URLs, image processing pipeline, upload validation
- [ ] Localization: translation files, pluralization, locale detection
- [ ] Logging: structured logs, channels, rotation
- [ ] Health endpoints: liveness and readiness

**Exit:** every listed subsystem passes its module on both backends (or is explicitly marked JS-only with a recorded reason).

---

## Phase 6: CLI and developer experience

- [ ] `create-tylix --backend js|rust`, with a clear wizard and sane defaults
- [ ] `tylix dev`: runs the chosen backend (with `cargo watch` for Rust) plus the frontend, with proxying and auto-restart
- [ ] `tylix build`: frontend assets plus release binary or Node bundle
- [ ] `tylix start`, `tylix migrate`, `tylix migrate:rollback`, `migrate:status`, `migrate:fresh`, `db:seed`
- [ ] Backend-aware `make:*` generators (feature, api, model, controller, job, mail, policy, resource, test, ...)
- [ ] `tylix doctor`: Node, Rust toolchain, DB connectivity, env sanity, security checks
- [ ] `tylix tinker` stays Node-based and reads the schema, working for both backends
- [ ] `tylix routes`, `tylix schema:graph`, `tylix upgrade`
- [ ] Rust compile errors rendered in the terminal-style error page
- [ ] Shell completions, `--help` quality, consistent exit codes
- [ ] Dockerfiles and compose for both backends
- [ ] Devcontainer config and one-command onboarding
- [ ] Opt-in anonymous telemetry (off by default, documented)

**Exit:** a new developer goes from zero to a running app on either backend in under 5 minutes.

---

## Phase 7: Deploy and operations

- [ ] Deployer site type "Tylix (JS)" and "Tylix (Rust)": build on server or pull a prebuilt artifact, run under supervisor or systemd
- [ ] Atomic releases, health-checked swap, one-click rollback
- [ ] Env and secrets management, encrypted at rest
- [ ] Zero-downtime migrations workflow
- [ ] Prebuilt binaries per platform, signed, with checksums
- [ ] Release channels: stable, beta, nightly
- [ ] Tylix Hub integration: changelog, status page, version checks
- [ ] Backups: scheduled DB dumps and restore tests
- [ ] Preview environments per branch
- [ ] Server metrics (CPU, memory, disk) with the charts package
- [ ] Alerting hooks (email, webhook)

**Exit:** deploy, roll back, and migrate a production Rust app entirely from the deployer.

---

## Phase 8: Platform extras

Ordered by differentiation:

- [ ] **Generated admin panel** from the schema (Nova/Filament equivalent): list, filter, edit, relations, bulk actions, permissions-aware
- [ ] **Auth extras:** OAuth/social login, magic links, TOTP 2FA, passkeys (WebAuthn), API tokens with scopes, session management and device list, email change flow
- [ ] **Authorization:** policies, roles and permissions package, audit log
- [ ] **Payments package:** Paystack, Stripe, M-Pesa (Daraja C2B/STK), webhooks with signature verification and idempotency
- [ ] **Webhooks:** outbound delivery with retries, inbound verification helpers
- [ ] **Search:** database full-text first, pluggable engines later
- [ ] **Multi-tenancy:** schema-driven tenant scoping (row-level first), tenant-aware queues and cache
- [ ] **Charts:** finish `@tylix/charts` (sparkline, line, bar, then area, pie), optional at scaffold time
- [ ] **Icons:** grow `tylix-icons`, `make:icon`
- [ ] **UI kit:** accessible components built in `.tyx`
- [ ] **Forms:** schema-generated forms and client-side validation sharing server rules
- [ ] **Optional GraphQL** layer generated from the schema
- [ ] **Plugin SDK:** third parties publish capabilities and generators

---

## Phase 9: Docs, ecosystem, governance, 1.0

- [ ] Docs site (built with Tylix): getting started, guides, reference, cookbook, "Coming from Laravel" and "Coming from Express/Next" guides
- [ ] Generated API reference for every package
- [ ] Interactive examples and a playground
- [ ] Example apps: blog, SaaS starter, e-commerce, admin dashboard
- [ ] Starter kits: auth, SaaS, API-only, admin
- [ ] Video walkthroughs
- [ ] Community: Discord or forum, GitHub Discussions, good-first-issue labels, contributor guide
- [ ] Governance: maintainers, RFC decisions, release manager role
- [ ] Semver policy, deprecation policy (minimum two minor versions of warnings), LTS releases
- [ ] Codemods and `tylix upgrade` for every breaking change
- [ ] Independent security review before 1.0, public disclosure policy, CVE process
- [ ] Reproducible benchmarks vs Laravel, Express, Next, and plain axum, published with methodology
- [ ] Accessibility audit of generated UI

**1.0 criteria**

1. Conformance green on both backends.
2. No known high or critical security issues; external review done.
3. Docs cover every public API and every CLI command.
4. Upgrade path tested from every 0.x minor.
5. Three real production apps (including the deployer) running on it.

---

## Cross-cutting tracks

**Security (every phase)**
- Secure defaults: auth required unless declared public, hashed passwords, strict cookies, CSRF protection, CORS config, security headers and CSP, input size limits
- Secrets never in config files; `.env` only
- Dependency policy: minimal deps, lockfiles, `npm audit` and `cargo audit` in CI, SBOM per release, provenance-signed publishes
- Encryption helpers, encrypted columns declared in the schema
- Regular fuzzing of the `.tyx` parser, schema parser, and HTTP parsers

**Native `.tyx` pages**
- `docs/roadmap/TYX.md`: performance, scalability and new language features for native pages, in steps T1-T4 (T1, the runtime fundamentals, done 2026-12-10), measured with `bench/client/`

**Testing**
- `tylix test`: HTTP tests, DB transactions per test, schema factories, fakes for mail, queue, storage, and time
- Browser tests for `.tyx` apps
- Snapshot tests for generators
- Conformance suite (Phase 3) is the backbone for backend parity

**Observability**
- Structured logs, request IDs, metrics, OpenTelemetry tracing
- Error reporting hook
- Dev profiler (queries, memory, timings) in the debug overlay

**Performance**
- [x] `tylix start` (R1): pages served from the `.tylix/pages` bundle, ~5 ms instead of ~100 ms a page on a 123-page app
- [ ] Page size: every page inlines the runtime and every component (~2.5 MB a page on a 123-page app, ~320 KB gzipped). Split the shared code into one cached script
- [x] `tylix dev` (2.1.2): Tailwind in watch mode, type checks on a worker thread, cached page renders and component compiles, lazy CLI commands, drivers and TypeScript. 123-page app: ready 4.2 s → 1.5 s, repeat page 0.7 s → 30 ms
- Benchmarks in CI with regression alerts
- Connection pooling, query caching, response compression, HTTP/2
- Frontend: code splitting, prefetch, small runtime budget

**Frontend and compiler (parallel track, not blocked on the backend)**
- [ ] Template language: arrow functions, `.map`/`.filter`, spread, template literals, compound assignment, full expression coverage
- [ ] Reactivity: nested mutation tracking, stores, derived state, effects
- [ ] File-based routing with nested layouts and route groups
- [ ] Data loading and mutations with a built-in cache layer (the capabilities and resource system)
- [ ] SSR with streaming and hydration, then optional static export
- [ ] HMR, source maps, accurate compile-error pages
- [ ] `npm run build` producing deployable output for every site type
- [ ] User-owned HTML shell (DOCTYPE, fonts, favicon), editable loading indicator page
- [ ] SEO helpers: meta, sitemap, robots, Open Graph
- [ ] Image optimization, asset hashing, CSS handling (Tailwind optional)
- [ ] i18n in templates, accessibility lints in the compiler
- [ ] Component devtools and a component test runner
- [ ] PWA support (optional)

**Developer experience**
- Editor support beyond VS Code (LSP so any editor gets diagnostics and completions)
- Error messages that explain and suggest fixes
- Consistent naming and Laravel-like ergonomics where they are good, better where they are not

---

## Explicitly out of scope (for now)

- MongoDB in the Rust backend
- Windows as a production server target
- A hosted SaaS version of the deployer
- Mobile and desktop app targets
- Non-Linux Rust release binaries beyond best-effort

Revisit this list at each phase gate.

---

## Decision gates

| Gate | When | Question |
|---|---|---|
| G1 | End of Phase 1 | Is the DSL pleasant to write? Adjust before generators depend on it |
| G2 | ~~End of Phase 3~~ | ~~Do we proceed with Rust?~~ Decided 2026-12-02: yes (RFC 0001) |
| G3 | End of Phase 5 | Which subsystems stay JS-only? |
| G4 | Before 1.0 | Do the 1.0 criteria hold? |
| G5 | ~~Now (R6 is done)~~ | ~~Go and Java backends (RFC 0002)?~~ Decided 2026-12-08: yes, Go first, Java when Go reaches G3. Hosted frontends on Rust (RFC 0003, F0-F4) do not wait for Go |

---

## Working agreements

- Work on `main`, Conventional Commits, tag each phase milestone
- Every phase starts with an RFC and ends with docs plus tests
- Nothing is "done" until it is covered by CI, documented, and scaffold-tested
- Update this file at each gate; it is the source of truth for status
