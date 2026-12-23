# Tylix on every backend: the complete plan

Companion to `docs/ROADMAP.md`, RFC 0001 (Rust), RFC 0002 (Go and Java)
and RFC 0003 (hosted frontends). The RFCs give the design. This file is
the checklist: **every feature of every package, on every backend, with
the step that delivers it.** If something a Node app can do is missing
here, this file is wrong. Fix it before writing code.

Inventory taken from the code on 2026-12-04 (packages at 2.4.3, crates
after R5). Rust column re-checked against the code on 2026-12-08; the
gaps that check found are marked "(found 2026-12-08)".

**Gate G5 decided 2026-12-08: yes.** Go first, Java when Go reaches G3
(RFC 0002 is accepted). B0 and G0 are done (2026-12-08); see §9 for the order.

**Legend**

- ✓ done and covered by a contract module or test
- ✗ missing, followed by the step that closes it
- a step id (`G2`, `J4`, `F3`, ...) means planned there
- n/a means it doesn't apply to that backend, with the reason

**Step ids**

| Id | What | Where |
|---|---|---|
| R6 | Rust in the deployer: done 2026-12-03 (`tylix-rust` site type) | RFC 0001 |
| P7 | Prebuilt signed binaries, crates.io | ROADMAP Phase 7 |
| B0 | Backend-neutral CLI drivers and contract runners; `contract/describe`. Done 2026-12-08 | RFC 0002 |
| B1 | Rust catch-up: everything marked ✗ in the Rust column | RFC 0002, this file |
| BR | Backend branding in scaffolds and the CLI | this file, §1 |
| F0-F6 | Hosted frontends on every backend | RFC 0003 |
| D0-D4 | PDF, Excel and CSV on every backend | this file, §3 |
| G0-G6 | Go | RFC 0002 |
| J0-J7 | Java | RFC 0002 |
| S1-S2 | Models, validators and types generated from `@tylix/schema` for every backend | ROADMAP Phases 1-2, this file §5.4 |
| W1-W3 | Multi-service workspaces (one app, several backends) | this file, §7 |
| REF | The reference application every backend must run | this file, §6 |

---

## 1. Branding: "Tylix Rust", "Tylix Go", "Tylix Java"

Every scaffold shares one backend-neutral `Hero` ("Full-stack
framework", "Full-stack apps, without the virtual DOM"; the JavaScript
wording was dropped 2026-12-10), whatever the backend. Navbar and
footer show only the Tylix mark (`public/logo-mark.svg`). Only the
`tylix dev` banner knows the backend ("Backend: Rust (server/)").

### Names

| `backend` | Product name | Short tag | Headline in the scaffold |
|---|---|---|---|
| `node` | Tylix | Tylix JS (only where several are listed together) | Full-stack apps, without the virtual DOM (unchanged) |
| `rust` | Tylix Rust | Rust | `.tyx` pages, a Rust API, one binary |
| `go` | Tylix Go | Go | `.tyx` pages, a Go API, one binary |
| `java` | Tylix Java | Java | `.tyx` pages, a Java API on the JVM |

### Logos

A **lockup**: the Tylix mark, a thin divider, then the language's own
logo, side by side and never merged into one shape. For a hosted frontend
the frontend's logo comes third, smaller ("Tylix Rust · React").

| Asset | Source | Rule to check before shipping |
|---|---|---|
| Tylix mark | `packages/create-tylix/assets/logo-mark.svg` (ours) | none |
| Rust logo | the Rust project's official artwork | Rust Foundation trademark policy: unmodified, referential use, no implied endorsement |
| Go logo (not the gopher) | go.dev brand page | Go brand guidelines: unmodified, referential use |
| Java | **open question**. Oracle's Java cup logo is a trademark with strict rules | Get explicit permission, or use Duke (Sun open-sourced the Duke artwork under BSD), or a text-only "Java" badge. Text-only is the default until this is settled |
| Node.js logo | nodejs.org | OpenJS Foundation trademark policy |
| React, Vue, Svelte, Angular logos | each project's official assets | each project's trademark policy |

The deployer already ships 24×24 marks for `rust`, `go`, `java` and
`nodejs` (`deployer/public/logos`, Simple Icons style). Reuse them for the
lockup so the deployer and the scaffolds match, after checking each one
against the policies above (Java first). Use only official SVGs from the projects themselves, never images found
on the web (the polyglot proposal's images are web-search thumbnails).
Store them under `packages/create-tylix/assets/brands/` with a
`LICENSES.md` naming each source and policy, and keep them out of the
Tylix logo files.

### Where the name and logos appear

| Place | Change |
|---|---|
| `create-tylix` prompt | Backend choice shows "Tylix (Node.js)", "Tylix Rust", "Tylix Go", "Tylix Java" |
| `public/` in a new app | `logo-mark.svg` (unchanged) plus `brand-lockup.svg` (Tylix + backend [+ frontend]) and `backend-mark.svg` |
| `SiteNavbar` / `SiteNavbarPublic` | Tylix mark, then the product name ("Tylix Rust") as text |
| `Hero` | Eyebrow "Tylix Rust" with the lockup; headline from the table above; the console card shows `npx create-tylix my-app --backend rust` and `✓ API in Rust (server/)` |
| `FeatureGrid`, `HowItWorks`, `InstallSnippet`, `CTASection` | Copy mentions the backend where it now says JavaScript: "Write handlers in Go", `go build`, `server/` |
| `SiteFooter` | "Built with Tylix Rust" with the lockup |
| React `Layout.jsx`, Vue `App.vue`/`Navbar.vue`, Svelte `Navbar.svelte`, Angular `app.ts`/`navbar.ts` | Same lockup and name as the `.tyx` navbar |
| Generated `README.md` | Title "my-app (Tylix Rust)", commands for that backend |
| `tylix dev` banner, `tylix doctor` header | "Tylix Rust 2.x", with the language toolchain version |
| Error and status pages (`errors/*`, maintenance) | **No change**: end users of the app shouldn't see framework branding |
| PWA manifest, `<title>`, favicon | **No change**: they belong to the app |

`create-tylix` no longer calls Rust and Go a preview (2026-12-22). Java
carries the label until the reference app (§6) passes on it.

Scaffolded pages are the developer's code once written. A later backend
change doesn't rewrite them. `tylix doctor` notes a lockup that doesn't
match `backend`.

Steps: BR for Node and Rust (in B1). Go and Java get theirs in G3/J3
(`create-tylix --backend go|java`). Proof: snapshot tests of every
starter template per backend, and a Playwright screenshot per
frontend × backend in `e2e/frontends.mjs`.

---

## 2. Authentication (`@tylix/auth` and the generated auth)

`@tylix/auth` is two things: a library usable in any JS framework
(Next, Nuxt, SvelteKit, Hono, Express, Fastify, Koa, h3), and Tylix's
built-in auth (`make:auth`, the generated `AuthController`). The other
backends implement the **Tylix auth**: the same tables, cookies, tokens
and responses. The JS framework integrations stay JavaScript.

### 2.1 Primitives (pinned by `contract/auth/vectors.json`)

| Feature | Node | Rust | Go | Java |
|---|---|---|---|---|
| scrypt `scrypt$N$r$p$salt$key`, hex-text salt, NFC with raw fallback | ✓ | ✓ | ✓ G0 | J0 |
| Legacy `salt:key` hashes verify | ✓ | ✓ | ✓ G0 | J0 |
| HKDF keyring from `AUTH_SECRET` (list during rotation), key ids | ✓ | ✓ | ✓ G0 | J0 |
| HS256 JWT, `typ`/`kid`, key per purpose, 5 s leeway, 8 KiB cap | ✓ | ✓ | ✓ G0 | J0 |
| Legacy two-part tokens | ✓ | ✓ | ✓ G0 | J0 |
| Refresh hash (HMAC of the cookie value) | ✓ | ✓ | ✓ G0 | J0 |
| Sealed values (`createSealer`) | ✓ | ✓ | ✓ G0 | J0 |
| `randomToken`, `timingSafeEqual`, `sha256Hex`, base64url | ✓ | ✓ | ✓ G0 | J0 |
| TOTP (`generateTotpSecret`, `generateTotp`, `verifyTotp`, `totpUri`, base32) | ✓ | ✓ B1 | ✓ G0 | J0 |
| Recovery codes (`generateRecoveryCodes`, `verifyRecoveryCode`) | ✓ | ✓ B1 | ✓ G0 | J0 |
| Password strength (`checkPasswordStrength`) | ✓ | ✓ | ✓ G2 (ahead of G4) | J4 |
| Breached-password check (`breachCount`, k-anonymity) | ✓ | ✓ | ✓ G2 (ahead of G4) | J4 |

Since G0 (2026-12-08) `vectors.json` also covers sealed values, legacy
tokens, TOTP (with the RFC 6238 test vectors), base32, `otpauth://` URIs
and recovery codes: 109 cases, one set for all four implementations. Go
passes all of them (`go/auth/contract_test.go`) and the other direction
(`go run ./internal/cmd/auth-vectors | node scripts/auth-vectors.mjs
--verify-go`). Rust passes all of them too (`tylix_auth::mfa` since
2026-12-08), and `emit_vectors` sends its TOTP codes, URIs and recovery
codes back through `--verify-rust`.

The Go package is `go.tylix.dev/auth`, usable on its own
in any Go program (as `@tylix/auth` is in any JS framework). The owner
requires auth, PDF and Excel on Go and Java (2026-12-08); PDF and Excel
are §3.

### 2.2 HTTP flows (pinned by `contract/auth/run.mjs`, plus `auth.mixed` across backends)

| Flow | Node | Rust | Go | Java |
|---|---|---|---|---|
| Register (+ mass-assignment guard) | ✓ | ✓ | ✓ G2 | J2 |
| Verify email, resend verification | ✓ | ✓ | ✓ G2 | J2 |
| Login with the shared throttle keys | ✓ | ✓ | ✓ G2 (the client IP reads as Node's, `::ffff:127.0.0.1` on a dual-stack socket) | J2 |
| Refresh: rotation, 30 s grace, reuse detection revokes | ✓ | ✓ | ✓ G2 | J2 |
| Logout, logout-all | ✓ | ✓ | ✓ G2 | J2 |
| `/api/me` with `access` (roles and permissions) | ✓ | ✓ | ✓ G2 | J2 |
| Sessions: list, revoke one | ✓ | ✓ | ✓ G2 | J2 |
| Change password | ✓ | ✓ | ✓ G2 | J2 |
| Forgot / reset password (+ mail) | ✓ | ✓ | ✓ G2 (ahead of G4) | J4 |
| OAuth Google, GitHub (PKCE, state; a flow started on one backend finishes on another) | ✓ | ✓ | ✓ G2 (ahead of G4) | J4 |
| OAuth Discord, GitLab, Microsoft, custom `oauthProvider` | ✓ (library) | ✗ B1 | ✓ G4 (`App.OAuth(tylix.Discord(), tylix.GitLab(url), tylix.Microsoft(tenant), tylix.OAuthProvider{...})`; Google and GitHub stay the default list) | J4 |
| 2FA endpoints (status, start, confirm, sign in with a code, new recovery codes, disable) | ✓ 2026-12-23 | ✓ 2026-12-23 | ✓ 2026-12-23 | J4 |
| Same-origin write check, `safeRedirectPath` for `?next=` | ✓ | ✓ | ✓ G1 (write check), ✓ G2 (`safeRedirectPath`) | J1 |
| Cookies: names, paths, HttpOnly, SameSite=Lax, Secure in production | ✓ | ✓ | ✓ G2 | J2 |
| Auth mail views (`resources/mail` verify, reset) | ✓ | ✓ | ✓ G2 | J5 |
| Welcome job after register | ✓ | ✓ | ✓ G2 (dispatch), G5 (worker) | J5 |

**2FA** is in `contract/auth` for Node, Rust and Go, sign-ins that start on
one backend and finish on another included. Java follows the same cases
(J4). The deployer still has its own step-up code; it can move to the
framework's.

### 2.3 `make:auth` and the auth pages

| Part | Node | Rust | Go | Java |
|---|---|---|---|---|
| Tables (users, auth sessions, password resets, OAuth accounts) | ✓ migrations | ✓ same migrations (Node runs them) | same | same |
| Mail views | ✓ | ✓ | same | same |
| Controller, validator, models, observer, mailer, welcome job | ✓ generated JS/TS | built into the crate (`App::auth()`) | built into the module (`app.Auth()`) | built in (`Tylix.auth()`) |
| Login, register, forgot, reset pages (`.tyx` and the four hosted frontends) | ✓ | ✓ (pages are backend-neutral) | ✓ | ✓ |
| `OAuthButtons` component | ✓ | ✓ | ✓ | ✓ |
| Customizing auth (extra register fields, hooks) | edit the controller | ✗ B1: `App::auth().on_register(...)`, `.register_fields::<T>()` | ✓ G4: `RegisterFields(schema)`, `OnRegister` (in the sign-up's transaction), `OnLogin`, `MeFields` | J4 |

Built-in auth is the right default for compiled backends: the flows are
security code that must match byte for byte. They need hooks, though,
because Node users customize by editing the generated controller. The
hooks are an API on all three compiled backends: `on_register`,
`on_login`, extra validated register fields, a custom `/api/me` shape
(added fields only).

---

## 3. PDF, Excel and CSV (`@tylix/pdf`, `@tylix/excel`)

What exists: `@tylix/pdf` (~6 000 lines; text, tables across pages,
lists, columns, images, SVG and charts, QR and barcodes, HTML, headers
and footers, page numbers, bookmarks, table of contents, embedded Unicode
fonts) and `@tylix/excel` (~2 000 lines; styled sheets from objects,
reading `.xlsx`, formats, formulas, tables, filters, dropdowns,
conditional formatting, images, print setup, CSV). Neither has
dependencies, and they use only web-standard APIs (`CompressionStream`,
`TextEncoder`, `Intl.NumberFormat`/`DateTimeFormat`), plus `fs` when
fonts or images are loaded by path.

The key fact: **a document is described as plain data.**
`createPdf({ title, content: [{ h1 }, { table: { columns, rows } }] })`
and a workbook's sheets are JSON-shaped. So the *description* can be
written in any language and the *renderer* can stay one implementation.

### Options considered

| Option | Output identical everywhere | Runtime cost | Maintenance | Verdict |
|---|---|---|---|---|
| A. Port both renderers to Rust, Go and Java | no (three layouts, three font subsetters) | none | ~24 000 lines kept in step | rejected |
| B. Each backend builds the description; the Node sidecar renders it (same worker as SSR) | yes | Node on the server when used | none extra | **v1 default** |
| C. Same, rendered in a queued job by a Node worker | yes | Node worker | none extra | **v1, for background documents** |
| D. Same, rendered by an embedded JS engine with host-provided deflate and `Intl` | yes, if vectors pass | none (no Node) | shims per engine | **v2, per backend, only if D0 vectors pass byte for byte** |
| E. A native library per language (printpdf, gofpdf, OpenPDF / Apache POI) | no | none | per-language API differences | rejected as the default; still possible in app code |

### Decision (owner, 2026-12-08)

Builders in each language with Node rendering (B and C) **count as
"support"** for `@tylix/pdf` and `@tylix/excel` on Rust, Go and Java.
CSV is native (D4). D5 stays the way to drop Node per backend.

Agreed 2026-12-09, so documents don't wait for the SSR sidecar (F3, size
L, not started):

1. **D1 over stdio, not a socket.** The backend starts
   `node <renderer>` itself the first time a document is rendered and
   keeps a small pool. Requests and replies are length-prefixed frames on
   stdin/stdout. There is no port, no service to deploy and nothing to
   start when an app never renders. F3 can reuse the same framing when
   it comes.
2. **One renderer file for every path.** `@tylix/pdf` + `@tylix/excel`
   bundled into a single file with no `fs`: fonts and images arrive as
   bytes in the request. The stdio worker, the queued job (D3) and the
   embedded engines (D5) all load that same file, and the D0 vectors
   check it once.
3. **Try D5 on Go early, as a spike next to G5.** `goja` is pure Go, so
   if the D0 vectors pass, a Go app renders documents as one binary with
   no Node at all. If they fail, Go stays on D1 and nothing is lost.

### Steps

| Step | Delivers | Proof |
|---|---|---|
| D0 | `contract/documents/`: JSON Schema for PDF and workbook descriptions (generated from `index.d.ts`), golden vectors (description → SHA-256 of the bytes, with a fixed creation date and document id), CSV vectors. **Vectors done 2026-12-09** (7 PDFs, 3 workbooks, 16 CSV cases; `renderXlsx(description)`, `info.id`, ISO dates and workbook `modified` added so the bytes can be fixed; uncompressed, since every host deflates differently). JSON Schema still to do | `npm run test:contract` on Node |
| D1 | A renderer worker over stdio, not `tylix render:serve`: `packages/cli/renderer/worker.mjs` loads `renderer/documents.js` (the one bundled file, `scripts/bundle-renderer.mjs`) and answers frames `[u32 header length][JSON header][u32 body length][body]`: `{ "render": "pdf" \| "xlsx", "doc": {...} }` → bytes, `{ "read": "xlsx" }` with the bytes → sheets. Fonts and images arrive as data URLs. **Done 2026-12-09 for Go** (package `documents`: pool, restart, cancel; `TYLIX_NODE`/`TYLIX_RENDERER` from the CLI) **and Rust** (`tylix::documents::Renderer`, `crates/tylix/tests/documents.rs`) | D0 vectors through the worker equal Node in-process (`packages/cli/src/documents/worker.test.js`, `go/documents`) |
| D2 | Typed builders per backend producing the description, `download` helper (Node's `res.download` headers: `Content-Type`, `Content-Disposition` with `inline`), mail attachments from a document, `make:pdf` / `make:export` writing builders | D0 vectors from each language's builder; `contract/http` download cases |
| D3 | Background rendering: `dispatch("tylix.document", { doc, store_as })` run by a Node worker, result stored or mailed | `contract/subsystems` case: a Go handler dispatches, Node renders, the file appears |
| D4 | CSV natively in each backend (`parse_csv`, `to_csv`: small, worth porting) | D0 CSV vectors |
| D5 (v2) | Embedded engine per backend: Rust `rquickjs`, Go `goja`, Java GraalJS. Host functions for deflate (`flate2` / `compress/flate` / `java.util.zip`) and a small `Intl` shim for the formats `formatValue` uses | D0 vectors byte for byte; when one fails, that backend stays on D1 |

Per backend:

| | Node | Rust | Go | Java |
|---|---|---|---|---|
| Builders | ✓ objects | ✓ D2 (B1, 2026-12-09: `tylix::documents`, all D0 vectors) | ✓ D2 (G5) | D2 (J5) |
| Render | ✓ in-process | ✓ D1 (2026-12-09: `documents::Renderer`, pool over the stdio worker; `ctx.download`, `ctx.attachment`), D5 later | ✓ D1 (2026-12-09), D5 later | D1, D5 later (GraalJS is the most likely to pass) |
| Read `.xlsx` | ✓ | ✓ D1 (`read_xlsx`) | ✓ D1 | D1 |
| CSV | ✓ | D4 | D4 | D4 |
| `make:pdf`, `make:export` | ✓ | ✗ D2 | D2 | D2 |
| `@tylix/charts` inside a PDF | ✓ | via D1 (the chart is part of the description) | ✓ D1 | D1 |

Builder syntax (one example per language):

```rust
let pdf = Pdf::new().title(format!("Invoice #{}", inv.number)).page_numbers()
    .h1(format!("Invoice #{}", inv.number))
    .table(Table::of(&items).col("Item", "name").col_fmt("Price", "price", Format::Currency).zebra())
    .qr("https://acme.dev/pay/1042", 72);
ctx.download(pdf, "invoice.pdf").await
```

```go
pdf := tylix.Pdf().Title("Invoice #1042").PageNumbers().
    H1("Invoice #1042").
    Table(tylix.Table(items).Col("Item", "name").ColFmt("Price", "price", tylix.Currency).Zebra())
return c.Download(pdf, "invoice.pdf")
```

```java
var pdf = Pdf.create().title("Invoice #1042").pageNumbers()
    .h1("Invoice #1042")
    .table(Table.of(items).col("Item", "name").col("Price", "price", Format.CURRENCY).zebra());
return Download.of(pdf, "invoice.pdf");
```

`tylix doctor` and the deployer read `documents: true` from `TYLIX_DESCRIBE`
to know a Rust, Go or Java app needs Node next to it (until D5 removes
that need for its backend).

---

## 4. CLI commands

The full command table (every command, its kind, and what it does on each
backend) is in RFC 0002, "Commands". In short:

| Kind | Commands | Rust | Go | Java |
|---|---|---|---|---|
| Neutral | `migrate*`, `make:migration`, `make:queue-index`, `make:queue-retries`, `queue:failed/retry/flush/prune`, `off`/`on` (`down`/`up`), role commands, `make:page/component/capability/error-page/icon/pwa`, `export`, `plugins` | ✓ | ✓ once B0 | ✓ once B0 |
| Delegated to the binary | `db:seed`, `queue:work`, `schedule:work`, `channels:work`, `routes:types`, `tinker` | ✓ | `routes:types` ✓ G3; `db:seed`, `queue:work`, `schedule:work`, `channels:work` ✓ G5; `tinker` ✓ G6 | J3-J5 |
| Generators | `make:feature`, `make:api`, `make:service`, `make:job`, `make:mail`, `make:auth`, `make:permissions` | ✓ | ✓ G6 (Go code; compile, vet and gofmt tests in CI) | J6 |
| Generators missing on Rust | `make:channel`, `make:pdf`, `make:export` | ✓ B1 (2026-12-09: `server/src/channels.rs`, `pdfs/`, `exports/`, wired into `main.rs`; every generator's output built with `cargo check --all-targets -D warnings` in `makeRust.test.js`) | ✓ G6 | J6, D2 |
| Lifecycle | `dev`, `build`, `start`, `doctor`, `deploy:init` | ✓ (`deploy:init` ✓ B1, 2026-12-09) | `dev`, `build`, `start` ✓ G3; `doctor`, `deploy:init` ✓ G6 | J3, J6 |
| Neutral but Rust-blind | `log:tail`, `log:clear` (read `storage/logs`) | ✗ B1 | ✗ G1: stdout only, Node's files with B1 | J1 |
| `check` reports backend compile errors | ✓ B1 (2026-12-09: `cargo check --all-targets`, errors with file and line, `--no-backend` skips it) | ✓ G6 (`go vet`, `--no-backend` skips it) | `javac` (J3) |
| `list:features` | ✓ routes from `describe`, grouped by resource (B0, 2026-12-08) | B0 | B0 |
| Refused with a hint | `make:controller/validator/model/observer/trait`, `field:add/remove`, `remove:feature` | ✓ refused | refused | refused |
| New | `tylix test` (§5.10), `tylix api:docs` (§5.3) (✓ 2026-12-23); not `tylix render:serve`: F3's render worker runs over stdio like D1's, started by the binary | | | |

---

## 5. Everything else, package by package

### 5.1 HTTP, routing, middleware (`@tylix/core` http + router)

| Feature | Node | Rust | Go | Java |
|---|---|---|---|---|
| Routes `GET/POST/PUT/PATCH/DELETE`, `:params`; when several match, the first registered wins; HEAD falls back to GET | ✓ | differs: a static segment beats a param (matchit) ✗ B1 (found 2026-12-08) | ✓ G1 | J1 |
| Per-route handler chain, global middleware (`router.use`) | ✓ | ✓ (tower layers) | ✓ G1 (`Router.Use`, `Route.Use`) | J1 |
| Route groups with a prefix and shared middleware | ✗ | ✗ | ✗ | ✗ |
| `.auth()`, `.permission()` | ✓ | ✓ | ✓ G2 (`RequireAuth`, `.Auth()`); ✓ G4 (`.Permission()`) | J2 |
| Body parsing (JSON, form, size limits) | ✓ | ✓ | ✓ G1 | J1 |
| Query parsing (`parseQuery`: `URLSearchParams`, the last of repeated names wins) | ✓ | ✓ | ✓ G1 | J1 |
| Cookies (`parseCookies`; last value of a name wins; a value with a bad `%` escape is kept as sent, case `http.cookies.bad-escape`; Node answered 400 until 2026-12-08) | ✓ | ✓ | ✓ G1 | J1 |
| Response helpers (`res.json`, status, `res.download`) | ✓ | ✓ (`download` with D2) | ✓ G1, `Download` ✓ D2 | J1 |
| `HttpError` / `abort(status, message)` and the error body | ✓ | ✓ | ✓ G1 | J1 |
| Security headers, CSP (report / enforce), HSTS behind a trusted proxy | ✓ | ✓ | ✓ G1 | J1 |
| Trust proxy, client IP | ✓ | ✓ | ✓ G1 | J1 |
| JSON and HTML compression (streamed pages piece by piece, cases `http.compression.page-*`, `ssr.streamed-*`; HTML since 2026-12-21) | ✓ | ✓ | ✓ | J1 |
| Error pages (`errors/<status>`, `4xx`, `5xx`, built-in) | ✓ | ✓ | ✓ G1 | J1 |
| Status page, maintenance mode (file, allow list, bypass, open tabs follow) | ✓ | ✓ | ✓ G1 | J1 |
| `/health`, `/ready` | ✓ | ✓ | ✓ G1 | J1 |
| Graceful shutdown (finish open requests) | ✓ | ✓ | ✓ G1 | J1 |
| `--workers` (cluster) | ✓ | n/a (multi-threaded) | n/a | n/a |
| Keep-alive outlasting the load balancer | ✓ | ✓ | ✓ G1 | J1 |
| Uploads (multipart), storage (local, S3) | ✓ 2026-12-23 | ✓ 2026-12-23 | ✓ 2026-12-23 | J1 |
| Feature discovery (`app/Features`, route files) | ✓ | n/a (routes are code) | n/a | n/a (annotation processor) |

Route groups are missing in Node too. They land Node-first with contract
cases, then on each backend (proposed in ROADMAP Phase 3). Uploads are
specified in `contract/http/uploads.md`.

### 5.2 Validation (`@tylix/shared/validation`)

| Rule | Node | Rust | Go | Java |
|---|---|---|---|---|
| `required`, `nullable` | ✓ | ✓ | ✓ G4 | J4 |
| `isString`, `isBoolean`, `isInteger`, `isNumber`, `isArray` | ✓ | ✓ | ✓ G4 | J4 |
| `isEmail`, `isUrl`, `isDate` | ✓ | ✓ | ✓ G4 | J4 |
| `minLength`, `maxLength`, `min`, `max` | ✓ | ✓ | ✓ G4 | J4 |
| `oneOf`, `matches`, `confirmed` | ✓ | ✓ | ✓ G4 | J4 |
| `unique` (async, queries the database) | ✓ | ✗ B1 | ✓ G4 (`unique=table[.column]`, `ignore=id` from the body or the route) | J4 |
| Custom messages (`withMessage`, last argument) | ✓ | ✓ | ✓ G4 (`message=`, `required_message=`, `Rule.Message`) | J4 |
| Optional fields skip rules on `""` | ✓ | ✓ | ✓ G4 | J4 |
| `422 { errors: { field: [messages] } }` | ✓ | ✓ | ✓ G4 (typed bodies by their `validate` tags, `c.Validate(schema)`) | J4 |
| Same rules in the browser | ✓ | ✓ (rules come from the shared JS) | same | same |

`contract/validation/vectors.json` (B0, done 2026-12-08): 2 998 schemas
and inputs with what `@tylix/shared/validation` answers, written by
`scripts/validation-vectors.mjs`; Rust checks them in
`crates/tylix/tests/validation_vectors.rs`. The first run found `isDate`
differing both ways: Node accepted days that don't exist (`2026-02-30`,
`Date.parse` rolls them into March) and Rust accepted impossible times
(`T25:00`). Both now reject them. Go (`go/validate`) passes all of them
since G4, and `contract/http` has `http.validation.*` cases: one schema
written as Node rules, Rust's `#[derive(Validate)]` and Go's `validate`
tags, answering alike.

### 5.3 API types and docs

| Feature | Node | Rust | Go | Java |
|---|---|---|---|---|
| Typed client `app/types/api.d.ts` (`.tyx`) | ✓ | ✓ (`TYLIX_DESCRIBE`) | ✓ G3 (handler return types, `PostJSON`/`PutJSON`/`PatchJSON` bodies) | J3 |
| Typed client `app/views/api.generated.ts` (hosted frontends) | ✓ | ✓ F2 (2026-12-09: `tylix build` and `routes:types` from `describe`) | ✓ F2 (same) | F1 |
| OpenAPI 3.1 document (`tylix api:docs`) | ✓ 2026-12-23 | ✓ (from `describe`) | ✓ (from `describe`) | from `describe` |

One generator from the `describe` JSON produces OpenAPI for every
backend, so it never needs a per-language implementation.

### 5.4 Database and ORM (`@tylix/orm`)

| Feature | Node | Rust | Go | Java |
|---|---|---|---|---|
| SQLite, MySQL, MariaDB, PostgreSQL | ✓ | ✓ | ✓ G2 (SQLite), ✓ G4 (the others) | J2/J4 |
| CockroachDB | ✓ | ✓ (in CI's contract job since 2026-12-09) | ✓ G4 | J4 |
| MongoDB | ✓ | n/a (ROADMAP out of scope) | n/a | n/a |
| Rows as JSON in column order, ORM value formats (booleans, dates `toISOString`) | ✓ | ✓ | ✓ G2 (SQLite), ✓ G4 (the others) | J2 |
| `where`, `whereIn`, `whereNotIn`, `whereNull`, `whereNotNull`, operators | ✓ | ✓ | ✓ G2 | J2 |
| `orderBy`, `latest`, `oldest`, `limit`, `offset`, `select` | ✓ | ✓ | ✓ G2 (`latest`, `oldest`, `select` with G4) | J2 |
| `get`, `first`, `find`, `findOrFail`, `all`, `count`, `exists`, `pluck` | ✓ | ✓ (`or_abort(404)` for findOrFail) | ✓ G2 (`find`, `findOrFail`, `all` with G4) | J2 |
| `paginate` (meta shape) | ✓ | ✓ | ✓ G4 | J2 |
| `create`, `update`, `delete`, `destroy`, fillable | ✓ | ✓ | ✓ G2 (fillable with G4's models) | J2 |
| `firstOrCreate`, `updateOrCreate`, `updateWhere` | ✓ | ✗ B1 | ✓ G4 | J4 |
| Soft deletes, `withTrashed`, restore, force delete | ✓ | ✓ | ✓ G4 | J4 |
| `belongsTo`, `hasMany` | ✓ | ✓ | ✓ G4 | J4 |
| Transactions, explicit (`transaction(fn)`: commit, rollback on throw) | ✓ | per-request only ✗ B1 | ✓ G4 (`c.Transaction`, `db.Transaction`; a nested call joins the outer one) | J4 |
| Nested transactions (savepoints) | ✗ | ✗ | ✗ | ✗ |
| Observers (`observe`), traits | ✓ | n/a (writes from Rust don't fire Node observers; documented) | n/a | n/a |
| Query instrumentation (slow-query log, query count) | ✓ | ✓ 2026-12-23 | ✓ G4 (`SLOW_QUERY_MS`, `DB.OnQuery`) | J4 |
| `ensureDatabaseExists` | ✓ (CLI) | via CLI | via CLI | via CLI |
| Migrations, schema builder | ✓ (Node runs them for every backend) | same | same | same |
| Models generated from the schema DSL | Phase 2 | S1 | S1 | S1 |
| Validators generated from the schema DSL | Phase 2 | S2 | S2 | S2 |

**S1/S2** connect the backends to ROADMAP Phases 1-2: once `@tylix/schema`
produces its IR (`schema.json`), a generator per language writes the
model structs or records, validation rules and relation helpers into
generated files (`server/src/models/generated/`, never into files the
developer owns). Until then, models are hand-written as RFC 0001/0002
show. That way the Go and Java tracks don't wait for the schema, as Rust
didn't.

### 5.5 Permissions (`@tylix/permissions`)

| Feature | Node | Rust | Go | Java |
|---|---|---|---|---|
| Roles and permissions tables, wildcards, inheritance, denies | ✓ | ✓ | ✓ G2 (read side), ✓ G4 (`auth.permissions`) | J4 |
| Teams, expiring grants | ✓ | ✓ (`Ctx::can_in`; contract case `auth.permissions` since 2026-12-09) | ✓ G4 (`For(user).Team(t)`) | J4 |
| `can`, `canAny`, `canAll`, `hasRole`, `authorize` (403) | ✓ | ✓ | ✓ G4 (`c.Can`, `c.CanAny`, `c.CanAll`, `c.HasRole`, `c.Authorize`) | J4 |
| Resource rules in code | ✓ `app/permissions` | ✓ `Permissions::rule` | ✓ G4 (`App.PermissionRule`) | J4 |
| `access` snapshot on `/api/me` | ✓ | ✓ | ✓ G2 | J2 |
| Role commands in the CLI | ✓ | ✓ (shared tables) | ✓ | ✓ |
| Client helpers (React, Vue, Svelte, Angular, `.tyx`) | ✓ | ✓ (read `access`) | ✓ | ✓ |

### 5.6 Mail (`@tylix/mail`)

| Feature | Node | Rust | Go | Java |
|---|---|---|---|---|
| Transports: log, SMTP, Resend, SendGrid, Postmark, Mailgun, SES, memory | ✓ | ✓ | ✓ G5 | J5 |
| Views in `resources/mail`, same rendering | ✓ | ✓ | ✓ G5 | J5 |
| Attachments (incl. PDF/xlsx from D2) | ✓ | ✓ (documents ✗ D2) | ✓ G5 (`c.Attachment`) | J5 |
| `mail_logs` table | ✓ | ✓ | ✓ G5 | J5 |
| Queued mail | ✓ | ✓ | ✓ G5 (a job that sends) | J5 |
| Test fake | ✓ | ✓ (memory transport) | ✓ G5 | J5 |
| Mailables (`make:mail`) | ✓ | ✓ | ✓ G6 (`server/mails/`) | J6 |

### 5.7 Queue, scheduler, cache, store, rate limits, channels (`@tylix/core`)

| Feature | Node | Rust | Go | Java |
|---|---|---|---|---|
| Store: memory, database, Redis (same keys) | ✓ | ✓ | ✓ G5 | J5 |
| Cache: get/set/forget/clear/remember, TTL | ✓ | ✓ | ✓ G5 | J5 |
| Rate limits on the store | ✓ | ✓ | ✓ G2 | J2 |
| Queue on the `jobs` table: claim, retries, backoff, delay | ✓ | ✓ | ✓ G5 | J5 |
| Mixed workers (each claims only its own job names) | ✓ | ✓ | ✓ G5 | J5 |
| Failed jobs, retry, flush, prune | ✓ (CLI) | ✓ | ✓ | ✓ |
| Queue maintenance (stuck-job recovery) | ✓ | ✓ | ✓ G5 | J5 |
| Scheduler (cron, overlap prevention) | ✓ | ✓ | ✓ G5 (`Every`, `Daily`, as Rust) | J5 |
| Seeders | ✓ | ✓ | ✓ G5 | J5 |
| Channels server (Node's protocol), `broadcast` | ✓ | ✓ | ✓ G5 | J5 |
| Job payload `version`, unique jobs, batches, chains | ✗ ROADMAP Phase 5 | ✗ | ✗ | ✗ |

### 5.8 Observability

| Feature | Node | Rust | Go | Java |
|---|---|---|---|---|
| Request ids | ✓ | ✓ | ✓ G1 | J1 |
| Log channels, levels, `storage/logs` files and line format | ✓ | stdout only ✗ B1 | levels, stdout only ✗ G1 (with B1) | J1 |
| Access log | ✓ | ✓ | ✓ G1 | J1 |
| `/metrics` (Prometheus text, `METRICS=true`) and custom metrics API | ✓ | ✓ 2026-12-23 (`tylix::core::metrics`) | ✓ 2026-12-23 (`go.tylix.dev/metrics`) | J1 |
| Debug page and payload (`APP_DEBUG`) | ✓ | message only ✗ B1 | message only ✗ G1 (with B1) | J1 |
| Compile errors in the dev overlay | n/a | ✓ | ✓ G3 (`go build` output) | J3 (`javac` output) |
| OpenTelemetry tracing | ✓ 2026-12-23 | ✓ 2026-12-23 | ✓ 2026-12-23 | ✗ |

### 5.9 Pages, PWA, frontends

| Feature | Node | Rust | Go | Java |
|---|---|---|---|---|
| Page bundle v1 (`.tylix/pages`, props slot by offset) | ✓ | ✓ | ✓ G1 | J1 |
| Bundle embedded in the binary / jar | n/a | ✓ | ✓ G1 (`go/cmd/tylix-pack`, `//go:embed`), wired into `tylix build` in G3 | J1 |
| `public/` with `?v=` hashes | ✓ | ✓ | ✓ G1 | J1 |
| Static files: content ETag and 304, one-range 206/416, `?v=` immutable, Brotli/gzip compressed once, big files streamed (`http.static.*`) | ✓ | ✓ | ✓ | J1 |
| PWA files (`Service-Worker-Allowed`, no-cache) | ✓ | ✓ | ✓ G1 | J1 |
| Hosted frontends, client-rendered | ✓ | ✓ F2 (2026-12-09: `contract/frontend` 28/28 on React, Vue, Svelte, Angular; `e2e/frontends.mjs --backend rust --no-ssr`) | ✓ F2 (2026-12-09: same proof, `--only node,rust,go`) | F2 (J3) |
| Hosted frontends, SSR | ✓ | ✓ F3 (2026-12-09: render workers over stdio, `contract/frontend/render.md`; SSR cases and the worker-down fallback in `contract/frontend`) | ✓ F3 (same) | F3 (J6) |
| Hosted frontends in `tylix dev` | ✓ | ✓ F4 (2026-12-09: `e2e/frontends.mjs --backend rust`, dev and production, all four frameworks) | ✓ F4 (same, `--backend go`) | F4 |
| `create-tylix` with a hosted frontend | ✓ | ✓ F5 (2026-12-09: `--frontend react\|vue\|svelte\|angular --backend rust`, scaffolded by `e2e/frontends.mjs`) | ✓ F5 (same, `--backend go`) | F5 |
| `tylix export` (static) | ✓ | ✓ | ✓ | ✓ |

### 5.10 Testing

| Feature | Node | Rust | Go | Java |
|---|---|---|---|---|
| In-process test client on the real DB (`@tylix/cli/testing`, `{ status, data }`) | ✓ | ✓ B1 (2026-12-09): `tylix::testing::Client` (`.as_user(id)`, rollback per test with `Db::pin_transaction`, clients one at a time per test binary; starter `src/tests.rs`) | ✓ G6: `tylixtest.Client` | J6: `TylixTest.client()` (JUnit 5) |
| Fakes: mail, queue, time | ✓ (mail) | mail and queue ✓ B1 (`c.mail()`, `c.dispatched`); time ✗ B1 | ✓ G6 (`c.Mail()`, `c.Dispatched`, `FreezeTime` on `go/clock`) | J6 |
| Database per test (transaction rolled back) | ✗ ROADMAP Testing | ✗ | ✓ G6 (`db.Begin`) | J6 |
| `tylix test` runs the language's runner (`node --test`, `cargo test`, `go test`, `gradle test`) | ✓ | ✓ | ✓ G3 | J3 |

`tylix test` (B0, done 2026-12-08) runs the driver's `testCommand` (Rust:
`cargo test` on the crate), then the Node tests in `tests/` when there
are any. Rust and Go starters have `tylix test` as `package.json`'s
`test` script (G3); Node starters still call `node --test` directly.

### 5.11 Dev experience and tooling

| Feature | Node | Rust | Go | Java |
|---|---|---|---|---|
| `tylix dev`: rebuild on save, proxy, reload tabs, typed client refresh | ✓ | ✓ | ✓ G3 | J3 |
| `doctor` checks toolchain | ✓ | ✓ | ✓ G6 | J6 |
| `tinker` against the backend | ✓ | ✓ | ✓ G6 | J6 |
| Editor: `.tyx` LSP | ✓ | ✓ | ✓ | ✓ |
| Editor: backend code | n/a | rust-analyzer | gopls | jdtls / IntelliJ |
| Dockerfile, compose | ✓ (deploy:init) | ✓ B1 (Dockerfile with cargo in the build stage, the release binary only in the image) | ✓ G6 (Dockerfile; no compose for any backend yet) | J6 |
| Devcontainer | ✗ ROADMAP Phase 6 | ✗ | ✗ | ✗ |

### 5.12 Deploy (Tylix Flux, `deploy:init`)

| Feature | Node | Rust | Go | Java |
|---|---|---|---|---|
| Flux site type | ✓ `tylix` | ✓ `tylix-rust` | G6 `tylix-go` (after the F steps) | J6 `tylix-java` |
| Deploy + rollback run on a real server | ✓ | ✗ only run locally (found 2026-12-08) | G6 (after the F steps) | J6 |
| Server import detects the backend | ✓ | ✗ imported as `tylix` (`ServerImport.ts`, found 2026-12-08) | G6 (after the F steps) | J6 |
| Build on server | ✓ | ✓ (cargo cache shared by releases, LTO off by default) | G6 (Go build cache, like `laravel-go`) | J6 (Gradle cache; jar or `jlink` image) |
| Upload a prebuilt artifact | ✗ | ✗ P7 | ✗ | ✗ |
| `tylix migrate --force` in the default deploy script | ✗ (left to the build command) | ✗ | G6 | J6 |
| Zero-downtime swap, rollback | ✓ | ✓ (one binary per release) | G6 | J6 |
| Queue worker | ✓ (`tylix-queue` plugin, worker preset) | ✓ (preset runs the release binary) | G6 | J6 |
| Schedule and channels workers as presets or plugins | ✗ | ✗ | ✗ | ✗ |
| Render sidecar unit (SSR, documents) | n/a | F6 | F6 | F6 |
| Runtime settings | Node version | target triple | GOOS/GOARCH | JDK version, heap (`-Xmx`), GC, `-Duser.timezone=UTC` |
| `deploy:init` templates (docker, fly, render, railway, pm2) | ✓ | ✓ B1 (2026-12-09) | ✓ G6 | J6 |

### 5.13 Releases, supply chain, CI

| Item | Node | Rust | Go | Java |
|---|---|---|---|---|
| Registry | npm | git tag `vX.Y.Z` (3.3); `cargo package --workspace` passes, crates.io itself ✗ P7 | Go modules: `go.tylix.dev`, tags `go/vX.Y.Z` | Maven Central `dev.tylix:*` (needs the `tylix.dev` domain verified with Sonatype) |
| Lockstep version with the CLI | ✓ | ✓ 3.3 (`release.mjs bump` sets both, `tylix doctor` compares) | G6 | J6 |
| Audit in CI | `npm audit` | `cargo audit`, `cargo deny`: not in CI yet ✗ B1 (found 2026-12-08) | `govulncheck` | OWASP dependency-check |
| Lint / format | eslint, prettier | clippy, rustfmt | `go vet`, staticcheck, gofmt | Error Prone, google-java-format |
| SBOM, signed artifacts | ROADMAP Phase 7 | same | same | same |
| CI matrix | ✓ | ✓ | ✓ G0 (vet, staticcheck, govulncheck, gofmt, `test -race`) | J0 |

### 5.14 Docs

| Item | Rust | Go | Java |
|---|---|---|---|
| README in the runtime folder | ✓ `crates/README.md` | ✓ `go/README.md` (G0) | J0 `jvm/README.md` |
| Docs site section "Tylix Rust / Go / Java" (tylix-docs) | ✗ B1 | ✓ G6 (`go.md`) | J6 |
| "Coming from Gin/Echo/Fiber" guide | n/a | ✓ G6 (`coming-from-gin.md`) | n/a |
| "Coming from Spring Boot" guide | n/a | n/a | J6 |
| API reference | rustdoc | pkg.go.dev | javadoc |

---

## 6. The reference application (REF)

Taken from the polyglot proposal: one application every backend must run,
because the contract fixtures each test one area and a real app finds the
gaps between them.

**What:** the existing starter (`create-tylix` with auth, posts,
dashboard, mail, notifications), extended with: teams and roles
(permissions), a background job, a scheduled task, a broadcast, a PDF
invoice and an Excel export, and one hosted-frontend variant (React).

**Rule:** a backend step G6 / J6 is done (and Rust counts as complete) only when the
reference app, scaffolded for that backend, passes `e2e/frontends.mjs`
and the REF acceptance script in dev and production. Polyglot mode runs
Node for auth and Go for posts on one database and session, to check
`auth.mixed`-style sharing at app level.

---

## 7. Multi-service workspaces (W1-W3, after gate G5)

Also from the proposal. One repository, several services on different
backends, one database (or several), one sign-in. The shared tables and
cookies already make this possible on one domain; these steps make it
deliberate:

| Step | Delivers |
|---|---|
| W1 | `tylix.config` `services: { api: { backend: 'go', path: 'services/api', routes: ['/api/posts/**'] }, ... }`; `tylix dev` routes each prefix to its service (the dev proxy already does this for one backend) |
| W2 | Tokens with `iss`/`aud` for services on different domains; still HS256 from the shared keyring by default, with an optional asymmetric (EdDSA) keyring so a service can verify without being able to sign |
| W3 | Flux deploys a workspace as one release with one migration step |

---

## 8. What we took from the "Tylix Polyglot Architecture" proposal

The proposal (pasted 2026-12-04) plans Go + Java + JavaScript from
scratch. It doesn't know that Rust exists and passes the contract, that
the contract suites, page bundle and shared tables exist, or that several
of its choices are already decided differently.

| Proposal | Verdict | Why / where |
|---|---|---|
| Native Java, no Spring dependency | **already decided** | RFC 0002 |
| Go feels like Go, Java feels like Java | **already decided** | RFC 0002 syntax |
| Specification is the authority, runtimes pass conformance tests | **already done** | `contract/` (auth vectors, http, auth, subsystems); B0 opens it to more backends |
| Reference application all runtimes implement | **adopted** | §6 REF |
| Repo: `specifications/`, `runtimes/go`, `runtimes/java` | **adapted** | keep `contract/` (exists); runtimes in `go/` and `jvm/` beside `crates/` |
| Distribution: npm CLI, Go modules, Maven Central | **adopted** | §5.13 |
| Schema-first shared ORM, versioned IR, generators per language | **adopted, as already planned** | ROADMAP Phases 1-2; S1/S2. Not a blocker for Go/Java (as for Rust) |
| New Prisma-style schema syntax (`@primary`, `@@index`) | **rejected** | Phase 1 already has its own `.model` syntax; decide the syntax once at gate G1 |
| Language-neutral `.tyx` migration files, run by any runtime | **rejected** | migrations stay JS/TS and Node-run (RFC 0001 non-goal): one runner, one history. `migrate:diff` comes from Phase 2 `schema.lock` |
| Migration checksums and a migration lock | **adopted** | ROADMAP Phase 2 (add to the list) |
| MongoDB native in Go and Java | **rejected** | ROADMAP "out of scope" |
| `tylix.json` project manifest | **rejected** | `tylix.config` + `.tylix/config.json` already serve every backend; a second manifest would drift |
| Polyglot workspaces | **adopted, later** | §7 W1-W3, after G5 |
| DI container in Go | **rejected** | plain constructors are idiomatic Go |
| DI in Java (constructor injection, providers) | **adapted** | constructor injection wired by the annotation processor at compile time, no runtime scanning (J1) |
| Controllers + services + repositories layering | **adapted** | `make:service` exists; generators stay feature-based; no forced repository layer |
| Route groups and middleware | **adopted** | Node first, then everyone (§5.1) |
| Java `{id}` path syntax, `@Path` class prefix | **rejected** | Tylix routes are `/posts/:id` everywhere |
| Response envelope `ctx.Success("msg", data)` / `{ success, error: { code } }` | **rejected** | breaks every existing client and the `422 { errors }` contract |
| Argon2id passwords | **rejected for now** | scrypt is in the contract; switching breaks "change backend without resetting passwords". Possible later as a versioned hash with rehash-on-login on all backends at once |
| JWT `iss`/`aud`/`jti`; roles in tokens | **adapted / rejected** | `iss`/`aud` with workspaces (W2); roles stay out of tokens (`/api/me` `access`) |
| Optional SSR render service | **already planned** | RFC 0003 F3 |
| OpenAPI + JSON Schema | **adopted** | §5.3, generated from `describe` |
| Queue envelope with `version`, idempotency, dead letters | **adapted** | `jobs` table is the shared protocol; add `version` and unique jobs in Phase 5; failed jobs = dead letters |
| Transactional outbox for events | **later** | after Phase 5 events |
| Generated-code ownership (never overwrite developer files) | **adopted** | S1/S2 write only to `generated/` folders |
| Golden, format, compile and regeneration tests for generators | **adopted** | each `make:*` per backend (G6/J6) |
| Benchmarks per runtime, no blanket claims | **adopted** | ROADMAP Performance track, per backend |
| Flux runtime detection, JVM settings, migrations once per release | **adopted** | §5.12 |
| Netty as an alternative Java transport | **rejected for v1** | one transport (Jetty) until the contract is green |
| Maven as well as Gradle | **later** | Gradle first (J0); a Maven plugin when asked |
| 8-12 month timeline | **not adopted** | effort is tracked on the ROADMAP S/M/L scale; contract results, not dates, decide "done" |
| Go waits for the shared ORM compiler | **rejected** | Rust shipped R0-R5 before the schema DSL; contract-gated, not schema-gated |

---

## 9. Order of work

1. **Deployer follow-ups** (small, any time): `tylix migrate --force` in the Tylix site types' default deploy script, schedule and channels worker presets, the label "Tylix Rust" (now "Tylix (Rust)") to match the scaffold branding, server import that tells a Rust app from a Node one, and one deploy + rollback of a Rust app on a real server (R6's proof was run locally).
2. **B0** (done 2026-12-08): backend drivers, open contract runners, `contract/describe`, `contract/validation/vectors.json`, `tylix test`, `e2e/backend.mjs`.
3. **B1 + BR**: Rust catch-up (every ✗ in the Rust column above) and backend branding for Node and Rust.
4. **Node-first features** found by this inventory: 2FA routes (`auth.mfa`), route groups, then uploads.
5. **F0 → F1 → F2 (Rust) → F3 → F4 → F5**: hosted frontends and the sidecar on Rust; **D2, D3, D4** documents on Rust, and Rust's D1 client (D0 and the D1 worker done 2026-12-09). F0, F1 and F2 done 2026-12-09, F2 on Go as well (`contract/frontend --only node,rust,go --ssr off`: 28/28 per framework on both, matching Node byte for byte): `tylix build` writes `.tylix/frontend/manifest.json` and the shell, the release build packs them with `dist/client`, and the binary serves the document (`tylix-http::frontend`, `go/tylix/frontend.go`) with the session from its own `/api/me` run in-process, the `frontend.protected` redirect and error documents; the typed client goes to `app/views/api.generated.ts` for a hosted frontend. `e2e/frontends.mjs --backend rust|go --no-ssr` runs production parity in a browser (the app is the Node starter with `server/` from create-tylix's own step until F5). Found for F5: `pruneNodeApi` must keep `app/validators` for a hosted frontend (the starters' auth pages import their client-side validation from it). F3 done 2026-12-09 on Rust and Go (`contract/frontend --only node,rust,go`: client-rendered and SSR builds of all four frameworks match Node, plus `frontend.ssr-fallback` with no Node): the binary starts render workers (`@tylix/cli/src/frontend/renderWorker.js`, `tylix-http::render`, `go/tylix/render.go`) over stdio with D1's frames instead of the RFC's Unix socket and `tylix render:serve`; the worker runs the same render step as Node (`serverRender.js`), page loads come back and are answered in-process as the visitor, the manifest's `serverBuild` pins the worker to the build, and any failure sends the client-rendered page. The contract's Rust and Go fixtures are now `frontend_conformance`/`frontend-conformance` (auth plus the starter's own posts routes, so SSR data matches). The rest of F3 done 2026-12-10 on Rust and Go (`cargo test -p tylix-http --test render`, `go test -run 'RenderPool|ReadyDegraded' ./tylix`, `src/commands/doctor.test.js`): pings every 10 s replace a hung worker, recycling after `TYLIX_RENDER_MAX_RENDERS`/`TYLIX_RENDER_MAX_RSS` drains the old worker, `/ready` reports "degraded" (200) with no worker, `/metrics` (new on both, with only the SSR metrics so far) has `tylix_ssr_*`, `tylix doctor` checks Node, the manifest against `dist/server`, the worker and the release binary's `serverBuild` (new optional field in `contract/describe`). `deploy:init` images already ran the binary through `tylix start` on Node; the deployer's side is F6. F4 done 2026-12-09 on Rust and Go (`e2e/frontends.mjs --backend rust|go`, all four frameworks with SSR: dev parity 29/29, hot reload 4/4, error pages 11/11, then production parity 23/23 and error pages 10/10): Vite and the frontend host stay in Node, the session and SSR loads reach the binary through Node's forwarding routes with the browser's cookies, a page request to a backend route outside `/api/` gets the binary's JSON and Node raises it as an `HttpError` (so the app's `pages/errors` document shows, with `Retry-After` and the message), routes added to `server/` are served without a restart, a rebuild reloads hosted tabs through Vite, and a compile error shows in the tab with its file. Found on the way: a failed first backend build emptied the typed client (fixed); `/api/` routes answer browsers themselves (Rust's email verification page), so they are proxied as they are. F5 done 2026-12-09: `create-tylix --frontend react|vue|svelte|angular --backend rust|go` (the installer asks for the backend for every frontend); no hook in `main` was needed, since the pack carries the frontend; `pruneNodeApi` keeps `app/validators/AuthValidator` for hosted frontends; the README and `tylix.config` describe the hosted layout and Node for SSR. `e2e/frontends.mjs --backend rust|go` scaffolds through it (all four frameworks pass dev and production on both). Open: `contract/frontend` in CI (it installs every framework from npm), F6 (deployer).
6. **Gate G5**: decided 2026-12-08, yes (Go first). Go starts after B0;
   B1 runs beside G0 (Go's auth primitives need nothing from B1). On
   2026-12-08 the owner started G1 after Rust's TOTP and recovery codes;
   the rest of B1 runs beside the Go steps. Go copies Node's bytes (the
   contract), so a missing Rust feature doesn't block the Go step that
   adds it.
7. **G0 → G6** (with F2/F3, D2-D4, BR for Go); **REF** on Go. G0 done 2026-12-08: `go/` module, `auth` and `ordered` packages, CI job "Go backend". G1 done 2026-12-08 (contract/http 88/88 from disk and from a pack): `env`, `pages`, `tylix` packages, `cmd/tylix-pack`; open in G1: log files, `/metrics` and the debug payload, which follow Node's format together with Rust's (B1). G2 done 2026-12-09 (contract/auth on SQLite: go matches node on 82/82 steps, auth.mixed 33/33, next to Rust): `db` (SQLite), `store`, `ratelimit`, `mail`, `permissions`, `queue` (dispatch) packages and the auth routes in `tylix` (`App.Auth`, `RequireAuth`); forgot/reset and Google/GitHub sign-in came with it, ahead of G4. Open from G2: the ORM rows of §5.4 beyond what auth uses (`find`, `paginate`, `select`, `latest`), which come with G4's other databases. G3 done 2026-12-09 (`e2e/backend.mjs --backend go`: scaffold, dev, build, start): the Go driver, `create-tylix --backend go` (SQLite only until G4, every SQL database since), the typed client from `describe` (`contract/describe` 3/3 with the new auth golden), and D1 for Go ahead of D2 (`documents` package over the stdio worker). Open from G3: `go vet` in `tylix check`, hosted frontends (F2, done 2026-12-09 with Rust's, see 5), `doctor` and the generators (G6). G4 done 2026-12-09 (`contract/auth --db all`: Node, Rust and Go match on 93/93 steps and auth.mixed 33/33 on SQLite, MySQL, MariaDB, PostgreSQL and CockroachDB, with the new `auth.permissions` steps; `contract/http` 98/98 with nine `http.validation.*` cases): MySQL/MariaDB (`go-sql-driver/mysql`) and PostgreSQL/CockroachDB (`pgx`) read like Node's drivers, models (`db.Model`, soft deletes, relations, firstOrCreate/updateOrCreate/updateWhere, paginate), transactions, the slow-query log, `go/validate` (struct tags, `unique`, all 2 998 vectors), typed bodies answering 422, `.Permission()` and the `Ctx` checks with teams and rules, Discord/GitLab/Microsoft/custom sign-in, the auth hooks, and `create-tylix --backend go` on every SQL database. The Rust auth fixture moved its HTTP fixture to `crates/tylix/examples/http_conformance.rs` (for `Valid<T>`) and gained `Ctx::can_in` for team checks; CockroachDB now runs in both CI database jobs. Found on the way: Node's `Model.findOrFail` answers 500, not 404 (it throws a plain Error with a status, which `isHttpError` doesn't accept); and contract/auth never reset rate limits on MySQL/MariaDB (`key` is a reserved word there), fixed. G5 done 2026-12-09 (`contract/subsystems --db all --store all --only go`: 44/44 on SQLite, MySQL, MariaDB and PostgreSQL with the database and Redis stores, sharing the queue, store and channels with Node): `go/queue` worker (claim, retries, backoff, timeouts, permanent errors, heartbeat, stuck-job recovery, prune), `go/mail` transports (SMTP, Resend, SendGrid, Postmark, Mailgun, SES), attachments and Node's MIME, `go/store` messages and Redis, `go/cache`, `go/channels`, seeders, the scheduler, `queue:work`/`db:seed`/`schedule:work`/`channels:work` delegated to the binary, and D2 for Go (`documents.NewPDF`/`NewWorkbook`, all D0 vectors, `Ctx.Download`, `Ctx.Attachment`). Open from G5: a three-way Node+Rust+Go worker run (the harness pairs Node with one backend), CockroachDB in `contract/subsystems`, and `contract/http` download cases (waiting for Rust's D2). G6 done 2026-12-09, except the deployer (`e2e/backend.mjs --backend go`: 16/16 with `make:feature`/`make:job`/`make:api` built and the generated CRUD answering like Node, and `tylix test` on the starter's `main_test.go`): every `make:*` writes Go (`makeGo.js`; compile, `go vet` and gofmt tests in CI), `go/tylixtest` (in-process client, `As`, rollback per test with `db.Begin`, mail and queue fakes, `FreezeTime` on the new `go/clock`), `go vet` in `tylix check`, `deploy:init` for Go, tinker and doctor checked, docs (`go.md`, `coming-from-gin.md` in tylix-docs). Open from G6, by the owner's decision until the frontends (F steps) are done: the Flux `tylix-go` site type, deploy and rollback on a real server, ServerImport detection, the Go build cache, migrations in the deploy script, the queue worker preset. Also open: a lockstep tagged Go module (`go/vX.Y.Z`).
8. **J0 → J6** starting when Go reaches G3 (with F2/F3, D2-D4, BR for Java); **REF** on Java; **J7** native image.
9. **S1/S2** as soon as ROADMAP Phase 1-2 produce the IR.
10. **D5** embedded document rendering, per backend, if the vectors pass.
11. **W1-W3** workspaces.
