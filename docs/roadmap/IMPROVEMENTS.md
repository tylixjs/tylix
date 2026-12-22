# Performance, scalability and security improvements

Companion to `docs/ROADMAP.md`, `docs/roadmap/PLATFORM.md` and
`docs/roadmap/TINKER.md`. Written 2026-12-21, after the 12-item speed and
scalability pass (static files, page compression, RETURNING, eager loading,
shared rate limits, cache locks, channel limits, the CI bench gate).

Order of work, as asked:

1. Tylix native (`.tyx` pages) on Node
2. Tylix native on Rust
3. Tylix native on Go
4. Hosted frontends (React, Vue, Svelte, Angular)
5. Tinker (`TINKER.md`; P0 is built)
6. `@tylix/auth`, `@tylix/icons`, `@tylix/excel`, `@tylix/pdf`

Every "Today" line was checked against the code on 2026-12-21, with the
file named. Items marked **verify** need a check before work starts.

## Rules for every item

- **Same on every backend.** A change to the HTTP layer lands on Node,
  Rust and Go together and gets `contract/http` cases, as the static-file
  and compression work did.
- **Measured.** Speed items are measured before and after:
  - `bench/gate.mjs` for Node's request path;
  - `bench/frameworks` for all three servers.

  Only compare numbers from the same run. On 2026-12-21 the machine itself
  ran 70% faster in the afternoon than in the morning.
- **Secure by default, with a way out.** A new protection is on by default.
  If it can break existing apps, it ships in report-only mode or with a
  warning for one release first.

## Fix first: two security bugs and red CI

These are bugs, not improvements. They go ahead of everything else.

**Done.** S1 and S2 committed 2026-12-21 (e02ac2b). S3: `cargo fmt --check`
and `cargo clippy --all-targets -- -D warnings` are clean (checked
2026-12-22). The S2 default changed from the plan.
URLs still load by default, because the README documents image URLs, but
only from public addresses, checked after every redirect, 20 MB and 15 s
at most. `remote: false` and `remote: { hosts }` restrict further. In a
runtime without `node:dns`, only listed `hosts` load. The document worker
that Rust and Go use gets `node:dns` but still no file access.

| # | Problem | Today | Fix |
|---|---|---|---|
| S1 | **Excel zip bomb.** Uploading a small `.xlsx` can use gigabytes of memory | `excel/src/zip.js` inflates every part with no size limit; `readXlsx` reads whatever the file declares | Cap the unzipped total and the size of each part (defaults 100 MB and 50 MB, both options), and cap rows and cells. Fail with a clear error *before* allocating. Test: a 1 MB file that unzips to 2 GB is refused quickly with little memory |
| S2 | **PDF loads any URL or file path.** If user content reaches an image or font source, the server fetches internal URLs (SSRF: cloud metadata at `169.254.169.254`, admin panels) or reads files outside the app | `pdf/src/assets.js` `loadSource` calls `fetch()` on any `http(s)` URL and `path.resolve(basePath, src)` on any path, `../` and absolute paths included. `html()` input can carry `<img src>` | Remote loading becomes opt-in: `remote: false` by default, or `allowedHosts: [...]`. Private, loopback and link-local addresses are refused even when allowed. File paths must stay inside `basePath`. Same rules in the Go and Rust document builders (they call the same renderer). Test: `<img src="http://127.0.0.1/...">` and `../../etc/passwd` are refused |
| S3 | CI is red on code nobody touched | rustfmt 1.11 and clippy 1.100 flag `tylix-http/src/server.rs` (fmt, a collapsible `if` at about line 811), `compress.rs` (fmt), `rules.rs` (`RuleCounts` type complexity), `tylix-macros` and `tylix-pages/src/bundle.rs` | `cargo fmt`, a type alias for `RuleCounts`, collapse the `if`, fix the two lint sites. No behaviour change |

## 1. Native `.tyx` on Node

### Performance

**N1. A server-side page cache** (built on Node first, then Rust and Go)

- **Today:** `router.rules` `cache` only sets `Cache-Control` headers. Every
  server-rendered page is rendered again for every request.
- **Change:** a rule like `cache: { server: '30s', stale: '5m' }` keeps the
  rendered HTML in the app store, so every worker and server shares it.
  - The key is the path, the query and the locale. The Brotli and gzip
    versions are kept with it.
  - Only cacheable answers are stored: GET or HEAD, status 200, no
    `Set-Cookie`, and a request with neither a session cookie nor an
    `Authorization` header.
  - Rendering goes through `cache.remember`, with its lock and `stale`
    option from this round. One process renders an expired page; the
    others keep serving the old one meanwhile.
- **Test:** contract cases `http.page-cache.*`:
  - a second request doesn't render again;
  - a logged-in request is never cached;
  - a stale page is answered at once.

  Plus a `bench/frameworks` scenario with a server-rendered page.

**N2. ETag and 304 for page HTML**

- **Today:** static files have ETags, but page HTML has none on any backend.
- **Change:** a page sent in one piece gets a weak ETag from a hash of its
  body, and a matching `If-None-Match` answers 304. Streamed pages are
  left as they are.
- **Test:** contract cases. They are cheap to add because the static-file
  ETag helpers already exist on all three backends.

**N3. Prerender pages that need no data**

- **Change:** `tylix build` writes the HTML of pages that have no loads,
  no auth and no permission checks. `describePage` already knows all
  three. The servers then send those pages like static files: ETag, the
  compressed copy kept, no rendering. `prerender: false` on a page turns
  this off.
- **Test:**
  - `tylix build` output;
  - the `http.static.*`-style cases run on a prerendered page.

**N4. Make Node's request path cheaper**

- **Today:** `bench/gate.mjs` puts Tylix at 0.55× plain `node:http` for
  JSON.
- **Candidates, per request:**
  - six to eight `setHeader` calls in `applySecurityHeaders`, the same
    values every time;
  - `AsyncLocalStorage.run`;
  - `randomUUID()`;
  - `enhanceResponse`.
- **Change:** profile with `--cpu-prof` and fix what shows up. One example
  is building the security headers once and setting them together.
- **Target:** 0.65×. After that, raise `bench/baseline.json` with
  `--update` so the gate holds the gain.

**N5. Prefetch links as they scroll into view**

- **Today:** links are prefetched on hover.
- **Change:** browsers that support Speculation Rules also prefetch links
  as they come into view. Others keep the hover prefetch.
- **Test:** add a navigation scenario to `bench/client` and measure.

### Scalability

**N6. Shed load when overloaded**

- **Change:** when event-loop delay stays above `SHED_LOOP_DELAY_MS`,
  answer 503 with `Retry-After` before routing. `/health` and `/ready` are
  never shed. The delay is already measured (`monitorEventLoopDelay` in
  `Server.js`).
- **Rust and Go:** cap in-flight requests instead (`MAX_IN_FLIGHT`).
- **Test:** a contract case with a slow route and a low limit.

**N7. Graceful drain** (verify first)

- **Today:** `tylix start` stops its workers on SIGTERM
  (`start.js:75-81`).
- **Check:** does `/ready` turn 503 as soon as draining starts, so the load
  balancer stops sending traffic? Do requests already in progress finish
  before a deadline?
- **Then:** do the same on Rust and Go, with a contract case.

**N8. Database store: messages without polling**

- **Today:** with the database store (the default), channel broadcasts and
  store messages reach other processes by polling (`pollMs`).
- **Change:** on PostgreSQL, use `LISTEN/NOTIFY` instead: no polling, and
  lower latency. Other databases keep polling.
- **`tylix doctor`:** recommends Redis when an app has channels and more
  than four workers on the polled store.
- **Test:** the subsystems contract on Postgres.

### Security

**N9. A CSP without `'unsafe-inline'` scripts.** This is the largest
security gain available.

**Done 2026-12-21 (committed in 59a76d8), with R5 (CSP part), G5 and F3.** How it
was built, where it differs from the plan below:
- Each page's own code is a script file, `page.<hash>.js`, served like
  the shared files (in the bundle and in dev); the props are
  `<script type="application/json" id="tylix-props">` (`<` written as
  `\u003c`); the channels port is a `<meta>`; the server render's payload
  and streamed `{{#await}}` pieces are JSON blocks the runtime reads.
- The strict policy is the default one without `'unsafe-inline'` in
  `script-src`, plus the hashes of the inline scripts left: the built-in
  status and maintenance pages', the bundle's `csp.scriptHashes`, and a
  hosted frontend's `scriptHashes`. `CSP_STRICT`: `report` (at first the default,
  sent as Content-Security-Policy-Report-Only next to the current policy),
  `enforce` or `off`. Node adds a page's own hashes when it renders it per
  request. Documented in `contract/pages/README.md`, "Content-Security-Policy".
- Hosted frontends keep their `window.__TYLIX_*__` globals: the values are
  one JSON block, and one constant script copies them, so the adapters
  did not change.
- The status page's logo fallback was an `onerror` attribute (blocked
  by a strict policy); it is now a listener in the page's script.
- Checked in Chromium with the strict policy enforced, in production and
  `tylix dev`: no violations, client navigation and streaming work.
- **Done 2026-12-22 (uncommitted): `CSP_STRICT=enforce` is the default**
  on Node, Rust and Go. `CSP_MODE` still decides whether anything is
  blocked, and production's default is still `report-only`, so only apps
  that set `CSP_MODE=enforce` are affected: for them the strict policy is
  enforced from the first release, without the report-only release the
  rules above ask for.
  - Builds by 3.1 or earlier have no hashes: they get `report`, and the
    server logs one warning.
  - An inline `<script>` in a page's template isn't hashed (the page's
    code creates it), so it is blocked; one in `app/head.html` is hashed
    and works. `CSP_STRICT=report` is the way out. Both are in the
    CHANGELOG. Hashing static template scripts at build is possible later.

- **Today:** the default CSP on all three backends allows inline scripts:
  - `Server.js:52`;
  - `crates/tylix-http/src/config.rs:7`;
  - `go/tylix/config.go:12`.

  The reason is that pages inline their scripts, and page props are
  JavaScript inside an inline script (`PROPS_SLOT` in
  `renderPageDocument.js`). The CSP therefore stops almost no XSS.
- **Change:**
  1. Props move to `<script type="application/json">`, which the browser
     doesn't run, so `script-src` doesn't apply to it.
  2. The inline scripts that remain are identical on every request.
     `tylix build` writes their sha256 hashes to the manifest, and every
     server adds them to `script-src`.
  3. Hashes, unlike per-request nonces, still work with the page caches
     (N1 and N3) and Go's page HTML cache.
  4. `style-src 'unsafe-inline'` stays for now.
- **Rollout:** one release in `CSP_MODE=report-only`, then enforce.
- **Test:**
  - `contract/http` checks the header;
  - the frontend e2e run checks that pages still hydrate and navigate.

**N10. Safer `{{@html}}`**

- **Today:** `{{@html expr}}` sets `innerHTML` directly, both from
  `generateTemplate.js` and at runtime.
- **Change:**
  - `sanitizeHtml()` in `@tylix/shared`: an allowlist sanitizer that runs
    on the server (SSR) and in the browser.
  - A compiler warning when the expression isn't wrapped in
    `sanitizeHtml()` or `trusted()`.
  - Opt-in Trusted Types.
- **Test:** compiler diagnostics tests and sanitizer vectors.

**N11. Two more response headers**

- `Cross-Origin-Resource-Policy: same-origin` by default.
- HSTS `includeSubDomains` and `preload` as a setting. HSTS is still sent
  only over HTTPS, as it is now.
- All three backends, with contract cases.

**N12. Supply chain**

- **Today:** packages are published without npm provenance. CI runs
  `govulncheck` for Go but nothing for npm or Cargo.
- **Change:**
  - `npm publish --provenance`;
  - a CI step `npm audit --omit=dev --audit-level=high`;
  - `cargo deny` for advisories and licenses (done with R5).

## 2. Native `.tyx` on Rust

| # | Item | Notes |
|---|---|---|
| R0 | Green CI (S3 above) | Before any feature work |
| R1 | Page cache, page ETags, prerendered pages (N1-N3) in `tylix-http` | Same contract cases as Node. The cache goes through the store, like the rate-limit counter from this round (`App::shared_rule_counter`) |
| R2 | Measure server rendering of `.tyx` pages | `.tyx` pages are rendered by Node render workers (the pool hosted frontends use), so each render is a round trip to another process. Add a server-rendered page scenario to `bench/frameworks` to see the cost. N1 and N3 remove most renders. An embedded JS engine (BACKENDS.md D5) remains the long-term option, not part of this plan |
| R3 | Load shedding (N6) | A cap on requests in flight (tower's concurrency limit plus load shedding), `MAX_IN_FLIGHT` |
| R4 | `LISTEN/NOTIFY` for the Postgres store (N8) | Same keys and channels as Node |
| R5 | `cargo deny` in CI; CSP hashes (N9) in `config.rs` | CSP part done 2026-12-21 (`crates/tylix-http/src/csp.rs`, 59a76d8). `cargo deny` done 2026-12-22, uncommitted (`crates/deny.toml`, a step in the Rust CI job). It found a request body that could stop the server (`serde_json`, RUSTSEC-2026-0650) and five `lettre` advisories, all fixed by upgrades. Three are ignored with reasons in `deny.toml` (`rsa`, bundled SQLite, `chrono`): moving to sqlx 0.9 clears `rsa` and needs Rust 1.94 |

## 3. Native `.tyx` on Go

| # | Item | Notes |
|---|---|---|
| G1 | Page cache, page ETags, prerendered pages (N1-N3) | Go already keeps page HTML in an LRU (`go/pages/bundle.go`, `cacheBytes`); N1 adds rendered pages through the shared store |
| G2 | Header timeout and header size | `ReadHeaderTimeout` is 60 s (`go/tylix/server.go:1317`), which leaves room for slowloris-style connections. Lower it to 10 s; Go starts it after the keep-alive wait, so keep-alive is unaffected (**verify** with a test). Set the same maximum header size on all three backends, with a contract case for the 431 answer |
| G3 | Load shedding (N6) | A semaphore on requests in flight, `MAX_IN_FLIGHT` |
| G4 | `LISTEN/NOTIFY` for the Postgres store (N8) | |
| G5 | CSP hashes (N9) in `config.go` | Done 2026-12-21 (`go/tylix/csp.go`). `govulncheck` is already in CI |

## 4. Hosted frontends (React, Vue, Svelte, Angular)

| # | Item | Notes |
|---|---|---|
| F1 | React: stream instead of rendering many times | `packages/react/src/server.js` uses `renderToString`, and "each pass is a full renderToString" (a page that loads data in a chain renders once per step). Move to `renderToPipeableStream` with Suspense, and send the head first, as `.tyx` streaming does. **Verify** how Vue, Svelte and Angular render, and do the same where it applies |
| F2 | Page cache and ETags (N1, N2) also cover hosted documents | The page cache sits in front of the render pool, so it applies on all three backends |
| F3 | Hydration data as JSON (N9) | Done 2026-12-21: the globals are one JSON block plus one constant script that sets them, so adapters are unchanged and hosted apps get a CSP without inline scripts |
| F4 | Bundle-size budgets | `tylix build` warns when a route's JavaScript is over a budget (setting `build.budgetKb`), and shows the largest modules |
| F5 | Keep the render workers' environment small | **Already right:** workers get only `PATH`, locale variables and `PUBLIC_*` / `VITE_*` (`crates/tylix-http/src/render.rs:118`, `go/tylix/render.go:135`). Add a contract case so it stays that way, i.e. `AUTH_SECRET` and `DATABASE_URL` never reach the frontend's code |

## 5. Tinker: build `TINKER.md`

`TINKER.md` is a complete plan. P0 (T1-T6) is built
(`packages/cli/src/commands/tinker.js` and `packages/cli/src/tinker/`):

| `TINKER.md` item | State on 2026-12-22 |
|---|---|
| T1 environment guard, `--production` | **Done** |
| T2 read-only mode | **Done** on Node, Rust and Go (`TYLIX_DB_READ_ONLY=1`), contract `auth.read-only` |
| T3 confirmation before deletes and bulk updates | **Done** |
| T4 history | **Done** |
| T5 errors | **Done** |
| T6 `transaction()` global | **Done** |
| T7 `reload()` | Partly: `reload()` reads models again, with the files they import; `reload.routes()` rebuilds the API. Left: services, and saying which names were replaced |
| T8-T18 | Not started |

Two notes in `TINKER.md` are out of date:

- **Eager loading exists now** (`with()`, `load()`, `paginate({ with })`,
  added in this round). T12 `relations()` can show and use it, and the
  "`Post.with("user")`: not in the ORM" row should be updated.
- **Export:** T17's `.xlsx` export should use the streaming writer (X1
  below) rather than building in memory.

**Order:** P0 (T1-T6) came first, as `TINKER.md` says. P1 to P3 are step 8.

## 6. Auth, icons, Excel, PDF

### `@tylix/auth`

**Already in place (checked):**

- Passwords:
  - scrypt (N=2^15, r=8, p=3) with `needsRehash()`;
  - a password policy, with an optional Have I Been Pwned check.
- Sessions and tokens:
  - rotating sessions with theft detection;
  - JWTs;
  - a session list with per-session revoke.
- Second factor: TOTP with hashed recovery codes.
- OAuth with PKCE: GitHub, Google, Discord, GitLab, Microsoft.
- Abuse: a login rate limiter with lockout.
- Generator: password reset and email verification.

**Missing:**

- passkeys;
- magic links;
- an audit log;
- generic OIDC and Apple sign-in;
- impersonation.

| # | Item | Notes |
|---|---|---|
| A1 | Passkeys (WebAuthn), as a primary login or a second factor | No dependencies: WebCrypto verifies ES256 and RS256. Ships with the Rust (`tylix-auth`) and Go `auth` versions, tested against the same vectors in `contract/auth` |
| A2 | Auth events and security emails | One `auth_events` record per login (success and failure), 2FA change, password change and session revoke, with IP and user agent. A hook for apps. The generator sends "new sign-in" and "password changed" emails. Groundwork for PLATFORM.md's audit log |
| A3 | Generic OIDC provider, plus Apple | Discovery document, `id_token` checked against the provider's JWKS. Covers Okta, Auth0, Keycloak and Azure AD with no per-provider code |
| A4 | Magic links | Single use, stored hashed, valid 15 minutes, rate limited by the existing limiter |
| A5 | Breach check on by default in generated apps | Generated sign-up and reset forms call the existing check with `breached: true`. A timeout lets the request through if the service is slow |

### `@tylix/icons`

**Today:** 571 outline icons, one style (24×24, `currentColor`), generated
from `src/icons.json` for `.tyx`, React, Vue, Svelte and Angular. Each
framework gets one module with every icon, which bundlers can tree-shake
(`sideEffects: false`).

| # | Item | Notes |
|---|---|---|
| I1 | A solid (filled) set | `variant="solid"` or `IconBellSolid`, from the same generator |
| I2 | SVG sprite for server-rendered pages | `<use href="/_tylix/icons.svg#bell">`: one cached file instead of the same paths repeated inline in every page. Measure the HTML size on an icon-heavy list |
| I3 | One entry point per icon | `@tylix/icons/react/IconBell`, for dev servers that don't tree-shake, so dev starts faster |
| I4 | Reject unsafe markup in the source | `generate.test.mjs` fails on anything but `path`, `circle`, `rect`, `line`, `polyline`, `polygon` and `ellipse` with plain attributes: no `<script>`, `<foreignObject>` or `on*` attributes |
| I5 | Finding icons | `tylix icons <word>` in the CLI, and a searchable page in the docs |

### `@tylix/excel`

**Today:**

- Formulas are not calculated.
- There are no charts, pivot tables, comments or sheet protection.
- Reading drops styles.
- Workbooks are built in memory.
- CSV injection protection is already on (`escapeFormulas`, default true).

| # | Item | Notes |
|---|---|---|
| X0 | Unzip limits (S1) | First |
| X1 | Streaming writer | Rows go to the zip as they arrive, so a million-row export uses constant memory. `make:export`, Tinker's `exportRows` and the Go/Rust builders use it |
| X2 | Streaming reader | A row iterator for large uploads, within X0's limits |
| X3 | Formula injection in `.xlsx` too | Text from users that starts with `=`, `+`, `-` or `@` is written as text, matching CSV |
| X4 | Comments and sheet protection | The two most requested missing features; charts and pivot tables come later |
| X5 | Read cell styles | So a file can be read, changed and written back without losing its formatting |

### `@tylix/pdf`

**Today:**

- No right-to-left or complex-script shaping.
- CFF fonts are embedded whole, not subset.
- Write-only: no reading, merging, forms or encryption.
- Remote and file sources are unrestricted (S2).

| # | Item | Notes |
|---|---|---|
| P0 | Source limits (S2) | First |
| P1 | Image size limits | Refuse images over a pixel count (default 50 megapixels) before decoding, so a crafted PNG can't exhaust memory (`images/PdfImage.js` computes `width * height` but doesn't limit it) |
| P2 | Encryption and permissions | AES-256 (PDF 2.0): a password to open, and no-print / no-copy permissions. Needed for invoices and statements sent by email |
| P3 | Memory on long documents (**verify**) | Measure a 1,000-page report. If memory grows with the page count, write finished pages out as the document goes |
| P4 | Right-to-left text and Arabic/Indic shaping | Already listed under Limits in the README; needed for those markets |
| P5 | Merge and append existing PDFs | Attach terms and conditions or a scanned page to a generated invoice |

## Order of work

| Step | Items | Why this order |
|---|---|---|
| 1 | S1, S2, S3 | Security bugs and a red CI. **Done** |
| 2 | N9 + R5 + G5 + F3 (CSP) | Largest security gain, on all backends together. Ships report-only first. **Done** |
| 3 | N1-N3, R1, G1, F2 (page cache, ETags, prerender) | Largest speed gain for pages, on all backends together. **Done** (`bench/pages.mjs`: a kept page is answered 50 to 100 times as fast as a rendered one) |
| 4 | Tinker P0 (T1-T6) | Production safety. **Done** |
| 5 | N4-N8, R2-R4, G2-G4, F1, F4 | Remaining speed and scale work. **Done** (notes below) |
| 6 | A1-A5 | Auth. **Done** (notes below) |
| 7 | X1-X5, P1-P5, I1-I5 | Documents and icons. **Done** (notes below) |
| 8 | Tinker P1-P3, N10-N12 | Developer experience and hardening. **Done** (notes below) |

### Step 5, done 2026-12-22 (uncommitted): where it differs from the plan

- **N4:** 0.589 → 0.646, 0.532 → 0.619 and 0.549 → 0.642 of plain
  `node:http` (the committed version and this one, side by side).
- **N5:** no Speculation Rules: they prefetch documents, and client
  navigation fetches the page's code instead. Links in view for 200 ms are
  prefetched, two at a time, ten per page. At 60 ms latency a click takes
  about 21 ms, against 88 with hover and 125 for a document
  (`bench/router/navigation.mjs --latency 60`).
- **N6, R3, G3:** `MAX_IN_FLIGHT` is off by default on all three (the right
  number depends on the app); Node's event-loop limit is on in production.
- **R2:** `bench/pages.mjs` (step 3) measures server-rendered `.tyx` pages on
  all three servers, so `bench/frameworks` didn't get another scenario.
- **F1:** streaming with Suspense was built, measured slower than passes and
  taken out. Pages render up to 10 passes instead of 4.

### Step 6, done 2026-12-22 (uncommitted): where it differs from the plan

- **A1:** passkeys are a login of their own (user verification is required,
  so they are two factors already), not a second step after a password. No
  buttons in the starter pages yet; `createAuthClient()` has the calls.
- **A2:** 2FA changes aren't events, because the generated controller has no
  2FA routes. Impersonation stays with step 8 (Tinker).
- **A3:** checked against a provider in the contract
  (`contract/auth/provider.mjs`). Apple's token exchange is checked by parts,
  not against Apple.
- `contract/auth` has `auth.signin` and more of `auth.mixed`, run on SQLite,
  PostgreSQL and MySQL.

### Step 7, done 2026-12-22 (uncommitted): where it differs from the plan

- **X1:** Go and Rust still build workbooks in memory: they are written by a
  Node process that takes one description. Streaming is for Node.
- **P3:** pages aren't written out as the document goes, because a header can
  say "page 3 of 40". Finished pages are compressed and packed instead:
  about 0.2 MB per page of a long table.
- **P4:** compared with HarfBuzz on 13 fonts. Sinhala, Khmer, Myanmar and
  Tibetan aren't shaped.
- **I1:** the filled forms are computed from the outlines
  (`scripts/solid.mjs`, with Skia's path operations, a development tool only)
  and checked by eye.
- **I2:** measured, and not served by the framework. On a table with 500
  icons a sprite makes the HTML 17% smaller, but the same size compressed
  (2.7 KB), and costs one more request (22 KB for the outline set).
  `tylix icons --sprite` writes one with the icons you name.

### Step 8, done 2026-12-22 (uncommitted): where it differs from the plan

- **Tinker P1-P3:** in `TINKER.md`. T15 waits for an event system.
- **N10:** the warning is a list of its own (`warnings`) next to
  `diagnostics`, so tools that count diagnostics as errors don't fail on it.
  Trusted Types are for native pages; hosted frontends' own policies are
  listed, but only native pages are tested (`e2e/trusted-types.mjs`, in
  Chromium).
- **N11:** `Cross-Origin-Resource-Policy` has no report-only form, so it got
  a setting (`CROSS_ORIGIN_RESOURCE_POLICY`) and a line in the changelog for
  apps whose images other sites show.
- **N12:** npm makes provenance statements only in CI, so publishing with
  them needs the new workflow (`release.yml`, started by hand) and an
  `NPM_TOKEN` secret or trusted publishing. `scripts/release.mjs` from a
  laptop works as before, without them. The audit found `parse5` (through
  jsdom), fixed in the lockfile.

Each step ends the way this round's items did:

- the tests and contract cases;
- `bench/gate.mjs` passes;
- a CHANGELOG entry under "Unreleased";
- the user commits.
