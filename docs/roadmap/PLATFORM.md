# Tylix Platform Roadmap: full feature scope

Companion to `docs/ROADMAP.md`. That file defines the phases and gates. This file defines **every feature** the platform must have, and which phase and backend each lands in.

**Legend**
- Phase: the phase in `ROADMAP.md` where the feature ships
- Backend: JS = JS/TS backend, RS = Rust backend, Both = must pass the same conformance module
- Every checked item needs: tests, docs, a scaffold-level default, and a conformance case if it touches the HTTP contract

---

## 1. Laravel parity matrix

| Laravel feature | Tylix equivalent | Phase | Backend |
|---|---|---|---|
| Eloquent ORM | Schema-generated models + ORM | 1-2, 4 | Both |
| Migrations, seeders, factories | Schema-diff migrations, seeders, factories | 2 | Both (CLI-run) |
| Routing, middleware | File/manifest routes, middleware pipeline | 3-4 | Both |
| Form requests, validation | Schema-generated validators + custom rules | 2-4 | Both |
| API resources | Resource transformers | 2-4 | Both |
| Sanctum, Fortify, Breeze | Auth core + starter kits | 3, 8 | Both |
| Passport | OAuth2/OIDC server | 8 | JS first |
| Socialite | Social login providers | 8 | Both |
| Gates, policies | Policies + roles/permissions | 8 | Both |
| Mail, Mailables | Mail system | 5 | Both |
| Notifications | Multi-channel notifications | 5 | Both |
| Queues, Horizon | Queue + jobs dashboard | 5 | Both |
| Scheduler | Scheduler | 5 | Both |
| Cache | Cache drivers | 5 | Both |
| Sessions | Session store (cookie + server-side) | 5 | Both |
| Filesystem/Storage | Storage drivers | 5 | Both |
| Events, listeners | Events | 5 | Both |
| Broadcasting, Reverb | WebSocket + SSE channels | 5 | Both |
| Localization | i18n | 5 | Both |
| Logging | Structured logging | 5 | Both |
| Exception handling | `app/pages/errors/<status>.tyx` (done in JS, 2.1.2), `abort()`, reporting | 5 | Both |
| HTTP client | Outgoing HTTP client | 5 | Both |
| Process | Process runner | 5 | JS first |
| Artisan, Prompts | `tylix` CLI + prompts | 6 | JS (CLI) |
| Tinker | `tylix tinker` | 6 | JS |
| Telescope | Dev inspector | 6 | Both |
| Pulse | Production metrics dashboard | 7 | Both |
| Pennant | Feature flags | 8 | Both |
| Scout | Search | 8 | Both |
| Cashier | Payments package | 8 | Both |
| Nova/Filament | Generated admin panel | 8 | Frontend + both |
| Dusk | Browser testing | 9 | JS |
| Pint | Formatter (`tylix format`) | 6 | JS |
| Sail | Docker dev environment | 6 | Both |
| Forge/Envoyer/Vapor | Tylix Deploy | 7 | Both |
| Livewire/Volt/Inertia | `.tyx` reactive runtime | Parallel | Frontend |
| Folio | File-based routing | Parallel | Frontend |
| Octane | Rust backend | 4 | RS |
| Collections, helpers | `@tylix/support` | 2 | JS (Rust equivalents as needed) |
| Service container, providers | DI container, providers | 2 | JS; Rust uses traits + state |

---

## 2. Authentication and identity

### 2.1 Core (contract-level, ships first, Phase 2-3)

- [ ] Register, login, logout, current user (`me`)
- [ ] Access + refresh token model with rotation and reuse detection (revoke the whole family on reuse)
- [ ] Cookie mode (HttpOnly, Secure, SameSite configurable) and bearer-token mode for API clients
- [ ] Password hashing: argon2id default; bcrypt verification for imported users; transparent rehash on login
- [ ] Hash compatibility across JS and Rust backends (switching backends never resets users)
- [ ] Password policy: min length, denylist of common passwords, optional breached-password check (k-anonymity, opt-in), no composition theatre
- [ ] Forgot/reset password with single-use, expiring, hashed tokens
- [ ] Email verification (required/optional per app), resend with throttle
- [ ] Change email (verify new address first), change password (re-auth, revoke other sessions)
- [ ] Remember-me semantics and configurable lifetimes
- [ ] Account lockout and progressive throttling per email and per IP
- [ ] Generic error messages (no user enumeration), constant-time comparisons
- [ ] Secret key rotation: accept multiple `AUTH_SECRET`s during rotation
- [ ] Refuse to boot in production without strong secrets (carried from Phase 0)

### 2.2 Sessions and devices

- [ ] Server-side session records (device, IP, user agent, last seen)
- [ ] "Sign out other devices", per-session revoke, "revoke all"
- [ ] Login history and new-device notification email
- [ ] Idle and absolute session timeouts
- [ ] Re-authentication ("sudo mode") for sensitive actions

### 2.3 Multi-factor and passwordless

- [ ] TOTP 2FA with QR enrolment, recovery codes (hashed, single-use)
- [ ] Email OTP and SMS OTP as optional factors (pluggable drivers)
- [ ] Passkeys (WebAuthn): register, login, manage, as primary or second factor
- [ ] Magic-link login
- [ ] 2FA enforcement policies (per role, per team, per app)
- [ ] Trusted-device cookie with expiry

### 2.4 Social and federated login

- [ ] OAuth2/OIDC client with providers: Google, GitHub, Microsoft, Apple (plus a generic OIDC provider)
- [ ] Account linking and unlinking, with safe handling of email collisions
- [ ] PKCE and state validation by default
- [ ] Later: SAML/SSO for enterprise tenants (Phase 9, opt-in)

### 2.5 Tokens and machine access

- [ ] Personal access tokens with abilities/scopes, expiry, last-used tracking, revoke
- [ ] Hashed storage (show token once)
- [ ] Service-to-service tokens
- [ ] Later: Tylix as an OAuth2/OIDC provider (Passport equivalent), authorization-code + PKCE, client credentials

### 2.6 Authorization

- [ ] Gates and policies declared in the schema and implemented as referenced code
- [ ] Roles and permissions package (DB-backed, cached), super-admin bypass with audit
- [ ] Per-model, per-action policy enforcement in generated CRUD (default-deny)
- [ ] Team/tenant roles, invitations, accept/decline flows, ownership transfer
- [ ] Impersonation with mandatory audit trail and visible banner
- [ ] Row-level scoping through the schema (`tenant scoped`)

### 2.7 Abuse and compliance

- [ ] CSRF protection for cookie mode (double-submit or token), tested in conformance
- [ ] Bot protection hooks: reCAPTCHA, Turnstile, hCaptcha
- [ ] Rate-limit presets per auth endpoint with `Retry-After`
- [ ] Audit log: who did what, when, from where (auth events, permission changes, impersonation)
- [ ] Account deletion with grace period, and personal data export
- [ ] Consent and legal-acceptance tracking (terms and privacy versions)
- [ ] Security notifications (password changed, 2FA disabled, new login)

### 2.8 Starter kits

- [ ] Auth kit (login, register, reset, verify, profile, sessions, 2FA pages in `.tyx`, TS and JS variants)
- [ ] SaaS kit (teams, invitations, roles, billing hooks)
- [ ] API-only kit (tokens, no UI)
- [ ] Every kit is accessible, themeable, and covered by browser tests

### 2.9 Conformance modules

`auth.core`, `auth.sessions`, `auth.2fa`, `auth.oauth`, `auth.tokens`, `auth.authorization`, `auth.abuse`. Each runs black-box against both backends.

---

## 3. Mail

### 3.1 Transport

- [ ] Drivers: SMTP (hand-rolled client in JS), `log`, `array`/fake (tests), `sendmail`, and HTTP-API drivers (Postmark, SES, Mailgun, Resend)
- [ ] SMTP client: implicit TLS and STARTTLS, AUTH PLAIN/LOGIN/XOAUTH2, connection pooling, timeouts, pipelining where safe
- [ ] MIME builder: multipart/alternative, attachments, inline images (CID), correct encoding (quoted-printable, base64, RFC 2047 headers, UTF-8)
- [ ] DKIM signing
- [ ] Failover mailer (try provider B if A fails), round-robin mailer
- [ ] Rust: decide hand-rolled vs `lettre` at Gate G3, with a recorded RFC
- [ ] RFC-compliance test corpus run against both implementations

### 3.2 Mailables and templates

- [ ] Mailable classes (`make:mail`): envelope (from, to, cc, bcc, reply-to), subject, view, attachments, headers, tags, metadata
- [ ] Templates in `.tyx`-style syntax rendered server-side to HTML and a plain-text alternative
- [ ] Layout and component system (header, button, panel, footer) with inline-CSS, dark-mode-safe, tested across major clients
- [ ] Markdown mail
- [ ] Localized mail (per-recipient locale)
- [ ] Attachments from file, storage, and in-memory data
- [ ] Mail previews: `/_tylix/mail/preview` in dev, plus a dev inbox UI capturing everything sent by the `log` driver
- [ ] Mail preview tests in CI (render snapshot per mailable)

### 3.3 Sending behaviour

- [ ] Queue integration (`queue()` / `later()`), retries with backoff, failure handling
- [ ] Per-recipient and per-provider rate limiting
- [ ] `List-Unsubscribe` and `List-Unsubscribe-Post` headers for non-transactional mail
- [ ] Bulk send with chunking and per-message personalization
- [ ] Idempotency (do not double-send on job retry)

### 3.4 Deliverability and operations

- [ ] Webhooks for bounces, complaints, deliveries, opens, clicks (verified signatures)
- [ ] Suppression list (hard bounces, complaints) checked before send
- [ ] `tylix doctor` checks SPF, DKIM, DMARC, and reverse DNS for the sending domain
- [ ] Mail log table and admin-panel viewer (status, provider id, error, retry)
- [ ] Sandbox mode (redirect all mail to a safe address outside production)

### 3.5 Testing

- [ ] `Mail.fake()` with assertions (sent, not sent, count, to, subject, queued)
- [ ] Render assertions on HTML and text
- [ ] Conformance module `mail.*` against both backends using a local capture SMTP server

---

## 4. Notifications and messaging

- [ ] One `notify()` API over channels: mail, database (in-app), SMS, push, Slack/Discord/Teams webhooks, broadcast
- [ ] Notification classes with per-channel formatting and per-user channel preferences
- [ ] SMS drivers: pluggable (Africa's Talking, Twilio, custom HTTP), sender-ID support, delivery receipts via webhook
- [ ] Web push (VAPID) and later mobile push
- [ ] In-app notification inbox: read/unread, mark all, pagination, realtime updates
- [ ] Digest and batching (daily summary instead of 20 emails)
- [ ] Queueing, retries, and quiet hours
- [ ] Fakes and assertions for tests

---

## 5. HTTP layer

- [ ] Routing: manifest and file based, groups, prefixes, named routes, route model binding (schema-aware), fallback routes
- [ ] Middleware: global, group, per-route, ordering guarantees, terminable middleware
- [ ] Request: typed accessors, JSON/form/multipart, file uploads, size limits, content negotiation
- [ ] Response helpers: JSON, redirect, download, stream, SSE, no-content, problem-details errors
- [ ] Form requests: authorize + validate + prepare in one class
- [ ] API resources and collections with conditional fields, pagination meta, sparse fieldsets
- [ ] Pagination: offset, cursor, "load more", with stable contract
- [ ] Filtering, sorting, includes from query params (schema allowlists)
- [ ] CORS configuration, trusted proxies and hosts, security headers, CSP builder
- [ ] ETag and conditional requests, compression, HTTP/2 (static files have ETag, 304 and Range; JSON and HTML are compressed; route ETags and HTTP/2 remain)
- [ ] Signed and temporary URLs
- [ ] Idempotency keys for unsafe methods
- [ ] Maintenance mode with secret bypass and `Retry-After`
- [ ] Rate limiting: named limiters, per-user/IP/key, sliding window, shared store (cache/Redis)
- [ ] OpenAPI generation and a built-in API explorer (dev)

## 6. Validation

- [ ] Full rule set: required, string, numeric, integer, boolean, email, url, uuid, ip, date and date comparisons, regex, in/not-in, min/max/between, size, confirmed, same/different, unique/exists (DB-aware), nullable, sometimes
- [ ] Conditional rules (`required_if`, `required_with`, `prohibited_unless`, ...)
- [ ] Nested objects and arrays with wildcard paths
- [ ] File rules: mimetypes (by sniffing), size, image dimensions
- [ ] Custom rules as reusable code, shared between backends via the schema reference
- [ ] Localized messages and attribute names
- [ ] Identical error shape on both backends (conformance module `validation.*`)
- [ ] Client-side validation generated from the same rules for `.tyx` forms

## 7. Data layer extras

- [ ] Transactions with savepoints, deadlock retry
- [ ] Optimistic locking (`version` column) and pessimistic locks
- [ ] Polymorphic relations, many-to-many with pivot attributes, has-many-through
- [ ] Soft deletes with cascading rules declared in schema
- [ ] Attribute casting: dates, JSON, enums, encrypted, money (integer minor units), UUID/ULID
- [ ] Search: DB full-text first (MySQL FULLTEXT, Postgres tsvector, SQLite FTS5), pluggable engines later
- [ ] Import/export: CSV and spreadsheet import with validation reports, streaming export
- [ ] Activity log / model history (who changed what)
- [ ] Multi-tenancy: row-level first, tenant-aware queue/cache/storage, schema-per-tenant later
- [ ] Database tooling: `db:show`, `db:table`, slow-query log, connection health, backup and restore commands
- [ ] Seeding with environment awareness and idempotency

## 8. Infrastructure subsystems

**Queue and jobs**
- [ ] Drivers: database, Redis, memory
- [ ] Retries, backoff, timeouts, delayed, chained, batched, unique, rate-limited jobs
- [ ] Failed-job storage, retry from CLI and UI
- [ ] Worker supervision, graceful shutdown, concurrency settings
- [ ] Jobs dashboard (Horizon equivalent): throughput, waits, failures, live workers

**Scheduler**
- [ ] Cron expressions and fluent API, timezones, overlap prevention, single-server locks, on-failure hooks, run history

**Cache**
- [ ] Drivers: memory, database, file, Redis; tags, remember, atomic locks, increments, stale-while-revalidate

**Sessions**
- [ ] Drivers: cookie, database, Redis; flash data

**Storage**
- [ ] Local and S3-compatible drivers, visibility, signed URLs, streaming, chunked/resumable uploads, image resize/convert pipeline, virus-scan hook, quota per tenant

**Events and broadcasting**
- [ ] Sync and queued listeners, subscribers, model events
- [ ] WebSocket and SSE channels: public, private, presence, client events, auth endpoint, horizontal scaling via Redis pub/sub

**Localization**
- [ ] Translation files, pluralization, interpolation, locale detection, date/number/currency formatting, RTL support in `.tyx`

**Logging and errors**
- [x] Error pages: `app/pages/errors/<status>.tyx`, then `4xx.tyx` / `5xx.tyx`, then the built-in page; props `status, code, title, message, requestId, path`; `tylix make:error-page` (JS, 2.1.2). Rust serves the same files from the page bundle (RFC 0001)
- [x] `abort(status, message?, { headers, expose })` / `HttpError`: JSON for API calls, the error page for browsers (JS, 2.1.2)
- [ ] Structured logs, channels (file, stdout, syslog, remote), rotation, context, request IDs
- [ ] Central exception handler: render, report, ignore lists, dedupe, error-reporting hooks
- [ ] Dev error page with source frames (JS and Rust compile/runtime errors)

**Outgoing HTTP client**
- [ ] Timeouts, retries, backoff, circuit breaker, pooling, request/response logging with redaction, fakes for tests

**Config, env and container**
- [ ] Typed config with environment schema validation at boot (fail fast with clear messages)
- [ ] Config caching for production
- [ ] DI container and service providers (JS); typed state and traits (Rust)
- [ ] Encrypted environment files for team workflows

**Support library (`@tylix/support`)**
- [ ] Collections, string, array, date/time, number, money, UUID/ULID, slug, pluralize, random, pipeline, retry/sleep/tap helpers

**Feature flags and settings**
- [ ] Feature flags with scopes (user, team, percentage), admin UI
- [ ] Runtime key-value app settings (cached, typed, admin-editable)

**Documents**
- [ ] PDF generation (templates in `.tyx`, headers/footers, page numbers, tables, fonts, barcodes/QR) with a conformance-friendly API
- [ ] Spreadsheet export (xlsx), CSV streaming

---

## 9. Developer tooling

- [ ] `tylix` CLI: every command scriptable (`--json`, `--no-interaction`), consistent exit codes
- [ ] `make:*` generators for every artifact (model, migration, feature, controller, request, resource, policy, job, mail, notification, event, listener, command, middleware, rule, test, seeder, factory)
- [ ] Interactive prompts library for CLI and user-defined commands
- [ ] Custom console commands with arguments, options, and tests
- [ ] `tylix format` and `tylix lint` for `.tyx` and `.model`
- [ ] `tylix tinker` REPL with schema-aware autocomplete
- [ ] Dev inspector (Telescope equivalent): requests, queries, jobs, mail, notifications, cache, events, exceptions, logs, with search and replay
- [ ] `tylix test` runner: HTTP tests, DB per test, factories, fakes (mail, queue, storage, events, time, HTTP), parallel runs, coverage
- [ ] Browser testing (Dusk equivalent) for `.tyx` apps
- [ ] LSP server so every editor gets `.tyx` and `.model` support
- [ ] `tylix doctor`, `tylix routes`, `tylix about`, `tylix upgrade` (with codemods)

## 10. Production operations

- [ ] Health endpoints and readiness checks (DB, cache, queue, storage, mail)
- [ ] Metrics endpoint and Pulse-style dashboard: slow requests, slow queries, exceptions, queue health, cache hit rate, active users, server stats
- [ ] OpenTelemetry traces and metrics export
- [ ] Alerting hooks (email, webhook, chat)
- [ ] Backups and restore drills, with verification
- [ ] Graceful shutdown, zero-downtime deploys, connection draining
- [ ] Audit and compliance reports (auth events, data access)
- [ ] Security: dependency audits, SBOM, signed releases, secret scanning, regular fuzzing of parsers

## 11. Admin panel and UI

- [ ] Generated admin from the schema: resources, list/filter/sort/search, create/edit forms, relation pickers, bulk actions, import/export, soft-delete views, per-action permissions
- [ ] Custom pages, widgets, and dashboards
- [ ] Mail log, jobs dashboard, audit log, feature flags, and settings as built-in admin modules
- [ ] UI kit in `.tyx`: forms, tables, modals, toasts, command palette, date pickers, rich-text editor, file uploader
- [ ] Charts package (`@tylix/charts`) and icon set (`tylix-icons`) integrated
- [ ] Theming with design tokens, dark mode, accessibility audit (WCAG 2.2 AA target)

---

## 12. Rust backend scope notes

Design and plan: `rfcs/0001-rust-backend.md` (accepted 2026-12-02).

- Apps choose `backend: 'node' | 'rust'` in `tylix.config`. Pages (`.tyx`, layouts, components, `_not-found`, `errors/`) are compiled by the Node compiler into a page bundle that both servers serve; Rust never reimplements the compiler.
- Auth is shared byte for byte: scrypt hash format, HKDF keyring, HS256 JWTs with typed keys and kids, refresh rotation, cookie names and paths. `contract/auth/vectors.json` is the proof; switching backends never signs anyone out.
- Migrations stay in the Node CLI; both backends use the same tables (`auth_sessions`, `jobs`, `mail_logs`, ...).
- Production Rust apps are one binary with the page bundle and `public/` embedded. The bundle format is `contract/pages/README.md` (written by `tylix build` and already served by `tylix start` since R1).
- Everything marked **Both** must pass its conformance module on both backends before the Rust backend is called complete.
- Crypto uses vetted crates only: argon2, a JWT library, `rand`, `subtle`. Never hand-rolled.
- Rust-first implementation is acceptable for: HTTP, DB, validation, auth middleware, queue workers, scheduler, SSE/WebSocket.
- **JS-only at first (recorded in an RFC):** tinker, CLI tooling, generators, OAuth2/OIDC provider, Dusk-style browser testing, Process runner.
- Anything JS-only still reads the schema, so it works against a Rust app's database.

## 13. Tracking

- Each unchecked item becomes a GitHub issue under the phase milestone from `ROADMAP.md`.
- An item moves to done only when tests, docs, scaffold default, and (if applicable) conformance are merged.
- Review this file at every decision gate (G1-G4) and move items between phases deliberately, with a commit message saying why.
