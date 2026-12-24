# Changelog

All Tylix packages share one version number and are released together.

## 3.3.2

Bug fixes, and one security fix in the starters. Upgrade all packages, crates
and modules together.

### Upgrading
- **On a server that isn't in UTC, times from MySQL, MariaDB, PostgreSQL and
  CockroachDB now come out right, and other values may look different.** Tylix
  always wrote times in UTC, but read them back in the server's time zone.
  Models, sessions, tokens and `NOW()` need nothing. Two cases to check:
  - Rows your app wrote with a `Date` as the parameter of its own SQL were
    saved in local time. They will read shifted by the server's offset.
  - A `DATE` column is midnight UTC, no longer midnight local time. Format it
    with `timeZone: 'UTC'`.
- **`useApi` in `.tyx` pages answers a 401 by renewing the session and sending
  the request again**, as `@tylix/client` does. For a request whose 401 means
  something else, pass `refresh: false`.
- **An existing app keeps its own login page and router**, so fix `?next=`
  there by hand (see Security).

### Security
- **The starters' login page could send someone to another site after they
  logged in.** `?next=` was checked, but a path with a tab in it
  (`/login?next=/%09/example.com`) got past, because browsers leave tabs out of
  a URL. `nextPath()` in `@tylix/angular` is fixed by the upgrade. In a React,
  Vue or Svelte app, change `nextPath()` in `router.js` or `router.ts`, and in
  a `.tyx` app the check in the login page: remove tabs and line ends first, with
  `next.replace(/[\t\r\n]/g, '')`.

### Fixed
- **`.tyx` components: `sanitizeHtml()` and `trusted()` were missing.** The
  place stayed empty, with an error in the console. They worked in pages and
  layouts.
- **`.tyx` pages: people were signed out after 15 minutes**, when the access
  token ran out, although the session lasts 30 days. `useApi` now renews it.
  The starter's login page also goes on to the page that was asked for; it
  always went to the dashboard.
- **`{{#if user}}{{ user.name }}{{/if}}` logged an error when `user` became
  `null`.** What is inside a block ran once more before the block removed it.
  In development that opened the error overlay.
- **An action given to a component by name lost its page**, unless the prop's
  name started with `on`: with `<Editor save="{{ save }}" />`, `this` in `save`
  was the editor. The same went for a choice between actions, such as
  `onSave="{{ editing ? update : create }}"`.
- **A prop such as `onSave` or `onSale` that was `null` or a boolean stopped
  the whole page.** It can hold any value now, and follows it when it changes.
- **MySQL, MariaDB, PostgreSQL and CockroachDB: times were hours off on a
  server that isn't in UTC.** East of UTC a password reset link had expired
  as soon as it was sent; west of it the link worked hours too long. Sessions and
  permissions with an end date were affected too. On Go, `CURRENT_TIMESTAMP`
  is now in UTC as well. Rust was right already.
- **SQLite: a boolean or a `Date` as a value was refused**, so
  `Post.create({ published: true })` failed in a new app.
- **`Model.search()` read every matching row** before it applied its limit.
- **`tylix make:auth` in a TypeScript app wrote a controller that didn't pass
  the type check.**
- **`tylix routes:types` never ended**, so `routes:types --check` held up a CI
  job until its time limit.
- **Links in account emails had no address** when `APP_URL` was there but empty.
- **A server render that took too long was logged with the wrong time**, such as
  "timed out after 1ms". It names the limit now.
- **The `.tyx` starter's login page said "Invalid email or password" to someone
  who still had to verify their email address.**

## 3.3.1

Security fixes. Upgrade all packages, crates and modules together.

### Upgrading
- **Behind several proxies of your own, `@tylix/auth` needs their number.**
  With `trustProxy: true` it now takes the client's IP from the last address in
  `X-Forwarded-For`, as Tylix's own server does. It no longer reads
  `CF-Connecting-IP`, and `X-Real-IP` only without `X-Forwarded-For`, since a
  client can send both. For Cloudflare in front of nginx, set `trustProxy: 2`.
- **A permission requirement that asks for nothing is an error.**
  `permissions.middleware({ roles: 'admin' })` (the key is `role`),
  `{ permission: undefined }` and `{}` let every signed-in user in. They now
  throw a `TypeError` when the route is defined, so an app with such a route
  doesn't start until it is corrected.
- **`@tylix/excel` refuses rows that are far wider than what they hold**, such
  as thousands of short rows and one cell in the last column. Pass `maxCells`
  to read such a file. `maxCells` now counts the cells of `.csv` files too.
- **On MongoDB, `find()`, `update()`, `delete()` and `updateWhere()` compare
  with the value you pass, and nothing else**, as `where()` always did. An
  object such as `{ $gt: 18 }` was read as a query operator; write
  `where('age', '>', 18)`. A value of `undefined` is refused, as on SQLite and
  MySQL.
- **`@tylix/pdf` refuses SVGs and PDFs that would take far more work
  than their size explains**, and ignores colours in HTML that aren't colours.
- **On the server, a `.tyx` page throws for an attribute or element name that
  a browser refuses**, such as `el.setAttribute('a b', …)`, and `style:` leaves
  out a value that isn't one value. Both were written into the HTML.

### Security
- **Server-rendered `.tyx` pages (`ssr: true`): text inside `<script>`,
  `<style>`, `<noscript>`, `<iframe>` or `<xmp>` could end the element.** A name
  such as `</script><img onerror=…>` in JSON-LD, or in a `<noscript>`, ran as
  script. A `style:color="{{ … }}"` could also add other CSS properties.
  Everywhere else, and in the browser, text was escaped already.
- **`@tylix/core`: one bad connection could stop the channel server**, and so
  could a handler that failed. It needed no sign-in. Such a client now loses its
  own connection. On Rust and Go the server went on, but a client whose handler
  failed stayed on the channel's list for good.
- **`@tylix/shared`: the check of an email address could take seconds or
  minutes** for a long made-up address, on sign-up too (45 seconds for 80 KB).
  It accepts the same addresses as before.
- **`@tylix/orm`, SQLite: an object as the first value of a statement was taken
  for its named parameters**, which moved the other values one place. A body
  field that is an object, where the app expects text, could put another field's
  text in a column such as `role`.
- **`@tylix/orm`, MongoDB: an object from a JSON body worked as a query
  operator in `find()`, `update()`, `delete()`, `updateWhere()` and
  `hasMany()`**, so `User.find(req.body.id)` with `{ "$gt": 0 }` gave the first
  user. `where()` wasn't affected.
- **`@tylix/pdf`: a few bytes of SVG (`M0 0z1`), a `colspan` in HTML or a
  crafted PDF could keep the process busy forever or use up its memory.**
- **`@tylix/router`: a path of many slashes could keep the process busy** in an
  app with route rules.
- **`@tylix/charts`: a chart of very large numbers that are close together
  (1e16 and 1e16 + 2) never ended** and used up the memory.
- **The page cache on Node, Rust and Go: made-up query strings could fill it
  without end.** Each process now puts at most 256 MB of pages in it.
- **Logs: a line break in what a visitor sent could look like a log entry of
  its own**, and control codes reached the terminal of whoever reads the log.
- **`@tylix/client` and `.tyx` forms: `..` as a route parameter called another
  route.** It is refused now.
- **`@tylix/mail`: a long run of spaces in an address or in HTML could keep the
  process busy for seconds** (since 1.3.0).
- **`@tylix/auth`: `safeRedirectPath()` could return an address on another
  site** for a path such as `/..//example.com` (since 1.5.0). It affects apps
  that call it themselves and redirect to the result. Sign-in with a provider
  and sign-in links check the address a second time, which caught it, on Node,
  Rust and Go.
- **`@tylix/auth`, Rust and Go: guesses sent at the same moment got past the
  login limit**, because failures were counted only afterwards. An attempt now
  takes up a place while its password is checked.
- **`@tylix/auth`: sign-ins at the same moment could be left out of the user's
  list of sessions** with a key-value store, so "sign out everywhere" missed
  them. A refresh could also bring back a session that was just signed out.
- **`@tylix/auth`: a very long password made of symbols could keep the process
  busy.** One that is over the maximum length is refused before anything else.
- **`@tylix/permissions`: a permission that was just revoked could stay in the
  cache, or come back** when two changes were made at the same moment. Changes
  to one user or role are applied one after the other, and the ORM store writes
  each one in a transaction.
- **`@tylix/permissions`: made-up team names could fill the memory.** The cache
  keeps 10,000 entries.
- **`@tylix/excel`: a file of a few hundred bytes could keep the process busy
  for seconds or longer, and one of a few kilobytes could use up its memory.**
- `@tylix/auth`, `@tylix/core`, `@tylix/excel`, `@tylix/mail`, `@tylix/orm`,
  `@tylix/pdf` and `@tylix/permissions` have a `SECURITY.md`: how to report a
  problem, and what is left to your app.

### Fixed
- **`permissions.middleware()` answers 500 when `user()` fails.** The request
  was left without an answer in Express 4.
- **Compressed answers keep the `Vary` header your route set**, on Node, Rust
  and Go. It was overwritten with `Accept-Encoding`, so a shared cache could
  give one visitor's language to another.
- **`tylix off` holds for every request at once.** Requests that arrived while
  the first one was checking got through.
- **A `url(data:…;base64,…)` in an inline style survives server rendering** when
  a `style:` value is set on the same element.
- **A title with `$&` or `$'` in it is written as it is** by the server.
- **Log entries with a `BigInt`, or an object that contains itself, are
  written** instead of being dropped.
- **Charts of more than about 100,000 points** no longer fail with "Maximum
  call stack size exceeded". A calendar heatmap covers at most 100 years.
- **The Svelte router matches an address with a broken `%` in it** instead of
  failing.
- **`pluralize('constructor')`** is `constructors`.

## 3.3.0

### Upgrading
- **A block that is never closed is now an error.** The compiler let the
  closing tag of an element also end an `{{#if}}`, `{{#each}}` or `{{#key}}`
  still open inside it, so `<div>{{#if a}}…</div>` built without its
  `{{/if}}`. `{{#try}}`, `{{#snippet}}` and `{{#await}}` were already
  checked. The build, `tylix check` and the editor now all point at the block
  that was opened. A page that built this way needs the missing tag; right
  before the element's closing tag, it renders as it did.

- **Misspelt fields of props are now reported.** With `post: { title: string }`
  in `props`, `this.post.titel` and `{{ post.titel }}` are type errors, in
  `tylix check`, `tylix dev` and the editor; props counted as untyped before.
  So are items of an `{{#each}}` over a list with a written type, and a prop
  that may be `null` or missing outside the `{{#if}}` that checks it. Types
  written as `Object`, `String`, `Number` or `Boolean` work as before: `Object`
  is anything. `props.post` is reported too: it breaks at run time, the prop is
  `post`. A page that has such a mistake shows it after the upgrade.

- **On Rust and Go, server-rendered page code runs in a sandbox** (see
  Security). A page that reads files of the app while it renders, such as
  `content/`, needs them in `TYLIX_RENDER_ALLOW_READ=content`; one that needs a
  native addon needs `TYLIX_RENDER_PERMISSIONS=off`. Until then it is rendered
  in the browser, and the log names the setting.

- **Rust apps now depend on a release, not on the repository's `main`.** New
  ones get `tag = "vX.Y.Z"`, the version of the npm packages, which the crates
  now share. In an app you already have, write that tag in place of
  `branch = "main"` in `server/Cargo.toml`; `tylix doctor` says which.

### Two-factor sign-in
- **Codes from an authenticator app, with recovery codes**, on Node, Rust and
  Go, in every starter: a visitor turns it on from the dashboard with a QR code,
  and from then on a password, a sign-in link or a Google/GitHub/Apple sign-in
  asks for a code as well. A passkey doesn't: it is two factors already. Each
  code works once, five wrong ones in 15 minutes lock the step, and every change
  is mailed and in the activity log. A sign-in begun on one backend can be
  finished on another.
- An app you already have needs the table: run `tylix make:auth`, then
  `tylix migrate`. On Node `make:auth` writes the auth controller and models
  again, so commit first and put your own changes to them back. Without the
  table the feature is off.
- In the browser: `twoFactor()`, `startTwoFactor()`, `confirmTwoFactor()`,
  `newRecoveryCodes()` and `disableTwoFactor()` in `@tylix/auth/client`, and
  `loginWithCode()` next to `login()` in React, Vue, Svelte and Angular.
  `login()` answers `{ twoFactor: true }` when a code is needed.

### File uploads
- **Routes can take files** (`multipart/form-data`) on Node, Rust and Go. Say
  what a route accepts with `upload({ maxBytes: '2mb', types: ['image/*'] })`
  on Node, `.upload(UploadRules::new()...)` on Rust or `.Upload(...)` on Go,
  and store what arrives with `file.store('images')`.
- Files go to disk as they arrive, never into memory, and only after the
  route's sign-in and permission checks passed. A file's type comes from its
  bytes, so a web page renamed to `cover.png` is refused.
- **Storage:** `public/uploads`, or an S3 bucket (R2, MinIO and Spaces too)
  with `STORAGE_DRIVER=s3`. The same settings work on every backend.
- **The starters send images as files**, not as base64 text in JSON. New apps
  therefore have `MAX_BODY_BYTES` at 1 MB. An app you already have keeps
  working as it is.
- On Node, `upload()` placed before a sign-in or permission check stops the
  app at startup with a message, since it would read files from anyone.

### API documents
- **`tylix api:docs` writes `openapi.json`**, an OpenAPI 3.1 document of the
  app's API, from the same routes and types as the typed client, on Node, Rust
  and Go. `--check` fails CI when the file is out of date.
- The typed client knows upload routes: their body is `FormData`.

### Performance
- **React, Vue, Svelte and Angular: a page's own scripts and styles start
  loading with the document**, instead of after the app's first script has run,
  and a server-rendered page is never shown without its styles. For apps with
  Tylix's router, on every backend.
- **React, Vue, Svelte and Angular: loads that wait for each other start
  together on the server.** The server remembers which API URLs a page asked
  for last time (never the answers) and asks for them at once the next time.
  A React page no longer renders again for every round of loads it already
  has.
- **Server-rendered `.tyx` pages take about half the time.** A page was
  rendered twice for every visitor: once to find what it loads, once for its
  HTML. When the first turns out to be enough it is now the only one, and the
  HTML is made without tracking what each expression reads. A list of 100
  rows went from 20 to 10 ms, 1,000 rows from 181 to 88 ms. A page whose
  components load data of their own, or that uses a capability, is still
  rendered twice. The HTML is the same, byte for byte.
- **Go: prepared statements.** A query seen twice on a connection is prepared
  on PostgreSQL, CockroachDB, MySQL and MariaDB: a join went from 1.2 to
  0.26 ms. `DATABASE_PREPARE=false` turns it off, and it turns itself off
  with a warning behind a pooler that can't keep them, such as PgBouncer
  before 1.21.
- **Rust: password hashing leaves room for other requests.** Only as many
  hashes run at once as there are CPUs; the rest wait their turn.
- **Queue workers run several jobs at once** with
  `tylix queue:work --concurrency 10` or `QUEUE_CONCURRENCY` (default 1), on
  Node, Rust and Go. They go on without a pause while jobs remain, and on
  PostgreSQL a new job starts at once instead of at the next poll.
- **Rust: `DATABASE_POOL_MAX` works for SQLite too.** It was always 8.
- **Read replicas.** List them in `DATABASE_REPLICA_HOSTS=db2,db3:5433` and
  wrap the reads that may be a moment behind: `replica(() => Post.all())` on
  Node, `db.replica()` on Rust, `db.Replica()` on Go. One that can't be
  reached rests for 10 seconds, and with none left the database itself
  answers. PostgreSQL, CockroachDB, MySQL and MariaDB.

### Monitoring
- **`/metrics` on Rust and Go has what Node's has** (`METRICS=true`): requests
  and their time by route, statements and their time, memory, uptime and
  waiting jobs, under the same names. New on all three:
  `http_requests_in_flight`, `db_pool_connections` and `db_pool_max`. Add your
  own with `go.tylix.dev/metrics` or `tylix::core::metrics`.
- **Tracing with OpenTelemetry on Node, Rust and Go.** Set
  `OTEL_EXPORTER_OTLP_ENDPOINT` and each request, server render, database
  statement and job is sent to your collector (Jaeger, Tempo, Honeycomb,
  Datadog, ...) as one trace, whichever backends it crosses. A caller's
  `traceparent` is continued. `OTEL_SERVICE_NAME`, `OTEL_EXPORTER_OTLP_HEADERS`
  and `OTEL_TRACES_SAMPLER_ARG` work as usual. Statements are sent without
  their values. Time work of your own with `trace()` (Node), `trace::span`
  (Rust) or `trace.Start` (Go). To tie a job to the request that queued it in
  an app you already have, run `tylix make:queue-tracing && tylix migrate`.
- **Rust logs slow queries**, as Node and Go do (`SLOW_QUERY_MS`, default 200).

### Security
- **Rust and Go: page code can't touch the server.** The Node workers that
  render pages can't write files, start processes or load native addons, and
  can read only the page code and its packages: not `.env`, not `storage/`, not
  the database file. Needs Node 22.13 or newer.
- **Slow clients can't hold a connection.** A request body must arrive within
  `BODY_TIMEOUT_MS` (`server.bodyTimeoutMs`, default 60000) on every backend,
  or the answer is 408. The Rust server also gives the headers 10 seconds.
- **Fixed: `server.keepAliveTimeoutMs`, `maxHeaderBytes` and `maxInFlight` in
  `tylix.config.js` did nothing on Rust and Go.** Only their environment
  variables did.
- **`DATABASE_QUERY_TIMEOUT_MS`** makes the database stop a statement that
  runs longer, on Node, Rust and Go. MySQL applies it to `SELECT` only;
  migrations and SQLite are left alone.
- **Fixed: a PostgreSQL connection that broke while idle stopped the Node
  process**, as when the database restarts. It is replaced now.
- **`METRICS_TOKEN` is compared in constant time.**
- **Fixed: a timer that failed during a server render could stop the Node
  process.** A virtual list next to an `{{#await}}` block was enough. The error
  is logged now, and the virtual list no longer measures itself on the server.

### Fixed
- **Text typed before a server-rendered page was ready is kept.** On a slow
  connection, what a visitor typed or ticked before the page's scripts had run
  was emptied in React, Vue and `.tyx` pages, and the form then sent nothing.
  It now stays, with the caret where it was. This works for every form in an
  app with Tylix's router, without changes to your pages. Angular's starter
  kept its fields read-only until then; new apps no longer do. In an app you
  already have, remove `[readonly]="!hydrated()"` from the fields.
- **"Remember me" on the `.tyx` login page works.** The page never sent it, so
  everyone stayed signed in for 30 days. Unticked, as it starts, the sign-in
  now ends when the browser is closed; the passkey button follows it too. In an
  app you already have, let `login` in `app/capabilities/Auth.tyx` take a third
  value, `remember`, and send it to `/api/login`, then pass `this.remember` in
  `app/pages/Login.tyx`. For passkeys, give `PasskeyButton.tyx` a `remember`
  prop and call `signInWithPasskey({ remember: this.remember })`.
- **The React, Vue, Svelte and Angular starters have "Remember me" too**, for
  passwords and passkeys. It works as on the `.tyx` page: in a new app, a
  visitor who leaves it unticked is signed out when the browser is closed. An
  app you already have keeps remembering everyone until you add the checkbox
  and pass it on: `login(email, password, { remember })`.
- **`array` is a type in `.tyx` files**: `items: array` is `any[]`, and
  `items: array<{ title: string }>` a typed list. It was reported as an unknown
  name. A form field with that type starts as an empty list.
- **`tylix dev` on Rust and Go no longer watches the build output.** Cargo's
  `target` has thousands of folders, enough to reach the system's limit on
  watched files, which then stopped the dev server.

### Editors
- **`@tylix/language-server` knows types and the whole app.** Members of any
  expression complete with their types, loop variables included. There is
  signature help, find references and rename across files, and quick fixes.
- **API calls lead to the route that answers them**, in Node, Rust and Go
  code, and API routes complete in `useApi("…")` and `load`.
- **New warnings in the editor:** a template name nothing declares, and a
  component tag no component has. Both compile and show nothing at run time.
- **`tylix check` gives the same two warnings**, in all three formats. They
  don't fail it, and a file with a syntax error only has that error.
- **Fixed: `tylix check` read route IDs in text as links.** A sample such as
  `"href('posts.$id')"` in a string, a comment or a page's text failed the
  check. Only code that runs is looked at now, in `.tyx`, JavaScript, JSX,
  Vue and Svelte files.
- **Components in `app/pages/components` are found without an import**, as
  the app finds them: go to definition and completion only knew imported ones.
- **`.tyx` files can be formatted** (VS Code extension 2.8.0, and any editor
  that uses the language server). It sets indentation and blank lines, and
  never joins or splits a line. `{{#if}}` and `{{#each}}` tags stay at the
  left margin or nested, whichever the file already does;
  `tylix.format.markup` picks one for every file. The result is parsed and
  compared with the original first, and a file that would change meaning is
  left alone.
- **VS Code extension 2.9.0:** misspelt fields of props, and the `array` type
  (see Upgrading and Fixed).
- **VS Code extension 2.7.0:** types, references, warnings and API routes,
  HTML and CSS completion in `template` and `style`, a Tylix view, and
  commands for the CLI. Themes and highlighting are unchanged.
- **Errors of a Rust or Go backend in VS Code**, when one of its files is
  opened or saved, from `cargo check` or `go vet`. They stay off where
  rust-analyzer or the Go extension is installed; `tylix.diagnostics.backend`
  changes that. `tylix check --backend` is the same check in a terminal.
- **Folder and file icons for other languages** in the Tylix Icons theme: 26 languages
  and frameworks have a folder of their own (Go, Rust, Python, Java, Kotlin,
  PHP, Ruby, C#, Swift, Dart, C, C++ and more), and the folders their tools
  make, such as `__pycache__`, `obj`, `_build` and `META-INF`, have an icon.
  Their files do too: `.py`, `.java`, `.php`, `.rb`, `.cs`, `pom.xml` and more.
- **Fixed in the VS Code extension:** TypeScript was missing from the package,
  so a TypeScript app without its own `@tylix/compiler`, or in an untrusted
  folder, showed "Cannot find module 'typescript'" on every valid page.

## 3.2.0

### Performance
- **Server-rendered pages can be kept on the server.** A route rule
  `cache: { server: '30s', stale: '5m' }` renders a page once and answers
  it from the app's store for 30 seconds, then for up to 5 minutes more
  while the next one is rendered in the background. It works for `.tyx`
  pages with `ssr: true` and for hosted frontends with SSR, on Node, Rust
  and Go, in production.
  - Kept pages are rendered as nobody (no cookies, no login), one per
    locale. Requests with a login are always rendered for their visitor.
    If your pages differ by a cookie of your own, don't put a rule on them.
  - A new build never answers an old page. After a change in your data,
    `cache.clear('page:/posts')` drops the pages below `/posts`.
  - `Cache-Status` in the answer says `hit` or `fwd=miss`.
- **Pages that are the same for everybody are prerendered.** With
  `ssr: true`, `tylix build` renders pages that load nothing and read
  neither the clock, random numbers nor the visitor, and servers send them
  without rendering. It is automatic; `meta prerender false` in a page
  turns it off. Not with `i18n.prefix`.
- **Pages have ETags.** A page sent in one piece answers `304` to a browser
  that has it already. The brotli and gzip copies of pages that don't
  change are kept in memory, so each is compressed once.
- `bench/pages.mjs` measures the three. On a 2-core laptop, a page with 100
  rows: Node 56 req/s rendered, 3,684 kept, 6,687 prerendered; Rust 101,
  10,152 and 12,348; Go 83, 4,138 and 10,798.
- **Links are fetched before they are clicked.** In a page with client
  navigation, links that stay in view for 200 ms are prefetched, two at a
  time and ten per page at most, so the click opens without waiting for
  the network. It is off for visitors with Save-Data or a 2G connection.
  `navigation.prefetch: 'hover'` goes back to prefetching on hover only.
- **Tylix's Node server does less work per request:** 10 to 17% more
  requests per second than before on a JSON route.
- **Channel broadcasts between processes no longer wait for a poll on
  PostgreSQL.** With the database store, processes hear of new messages
  through `LISTEN/NOTIFY`, on Node, Rust and Go, and one slow poll (5 s)
  catches what a lost connection missed. Behind PgBouncer in transaction
  mode, where `LISTEN` doesn't work, they notice and poll as before. Other
  databases poll as before; `tylix doctor` suggests Redis when an app with
  channels runs more than four workers on a polled store.
- **React and Svelte: pages that load data in a longer chain finish on the
  server.** A page whose requests each wait for the one before is now
  rendered up to 10 times (it was 4) before the rest is left to the
  browser.
- **`tylix build` says how much JavaScript a page loads** in a hosted
  frontend, and warns above `build.budgetKb` (200 KB compressed; 0 turns
  it off), with the largest modules.
- `bench/frameworks` compares Tylix on Node, Rust and Go with Laravel on PHP,
  Go and Rust, and AdonisJS. The results, the ones Tylix loses included, are
  in its README.

### Scalability
- **An overloaded server says so instead of getting slower for everybody.**
  Requests over the limit get `503` with `Retry-After: 2`, before routing;
  `/health`, `/ready` and `/metrics` are always answered. The number is in
  `/metrics` as `http_requests_shed`.
  - `MAX_IN_FLIGHT` limits the requests answered at once, per process, on
    Node, Rust and Go. No limit by default.
  - On Node in production, requests are also refused while the event loop
    is more than 1 second behind (`SHED_LOOP_DELAY_MS`; 0 turns it off).
- **Restarts without failed requests.** On SIGTERM, `/ready` answers `503`
  with `"status": "draining"`, open requests finish, and connections are
  closed. `SHUTDOWN_DELAY_MS` keeps accepting requests for a moment, for
  load balancers that need time to notice. `SHUTDOWN_TIMEOUT_MS` is the
  most the server waits for open requests.

### Signing in
All of this works the same on Node, Rust and Go, and across them: a link
or a passkey challenge from one server is accepted by another. It needs two
new tables. **In an app that has authentication, run `tylix make:auth` and
`tylix migrate`** (`make:auth` writes the controller again: keep your own
changes to it in version control). Apps that don't are unaffected on Node;
on Rust and Go signing in works as before and one warning is logged until
the tables exist.

- **Passkeys.** People sign in with a fingerprint, face or device PIN.
  `createAuthClient()` has `signInWithPasskey()`, `addPasskey(name)`,
  `passkeys()` and `removePasskey(id)`. New apps have "Sign in with a
  passkey" on the login page and a list on the dashboard to add and remove
  them, in every frontend; an existing app's pages stay as they are. In
  `.tyx` pages the client comes from `import("/_tylix/auth/client.js")`,
  on Node, Rust and Go. A passkey belongs to the host name in `APP_URL`;
  `PASSKEY_RP_ID` shares it between subdomains. Outside Tylix apps:
  `createPasskeys()` in `@tylix/auth`, without dependencies.
- **Sign-in links by email.** `sendSignInLink(email, { returnTo })` mails a
  link that works once, for 15 minutes. Opening it shows a button, because
  mail programs open links to check them. The first use also verifies the
  address.
- **`auth.reload()` tells other tabs about a new session**, as `login()`
  does, so they sign in too after a passkey.
- **Any OpenID Connect provider** (Okta, Auth0, Keycloak, Entra ID, ...):
  set `OIDC_ISSUER`, `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`, and
  `OIDC_NAME` for the button. `OIDC_TRUST_EMAIL=true` is for a provider that
  doesn't say whether an address is verified and where people can't choose
  their own.
- **Sign in with Apple:** `APPLE_CLIENT_ID` (the Services ID),
  `APPLE_TEAM_ID`, `APPLE_KEY_ID` and `APPLE_PRIVATE_KEY` (the `.p8` file's
  text). Apple's answer hasn't been tried against Apple's own servers yet,
  only its parts.
- **Recent activity.** Sign-ins (failed ones too), password changes, passkeys
  and ended sessions are kept for 180 days in `auth_events`, with the IP
  address and browser. `GET /api/auth/activity` lists the user's own. For
  your own alerts: `onEvent` in `createActivity()` on Node,
  `App.OnAuthEvent` on Go, `App::on_auth_event` on Rust.
- **Mails about the account:** a sign-in from a browser the account hasn't
  seen, a changed password, a new passkey. The text is in
  `resources/mail/security-notice.html`.
- **A password reset now removes the account's passkeys**, as it already
  ended its sessions: someone who got in may have added one.
- **New apps refuse passwords from known data breaches**
  (`auth.checkBreachedPasswords` in `tylix.config`). If the service can't be
  reached, the password is accepted. Existing apps keep their setting.
- **Go: `OnLogin` hooks also run for passkeys, sign-in links and
  providers**, so a rule such as "suspended accounts can't sign in" holds
  for all of them. An error from one during a provider's sign-in goes back
  to `/login?error=signin_refused`. Before, `OnLogin` ran for passwords only.
- Signing in sets one more cookie, `auth.device`: a random value that tells
  the account's browsers apart.

### Documents and icons

**`@tylix/excel`**
- **Exports of any size.** `xlsxStream()` writes rows to the file as they
  come, so memory stays flat. `xlsxResponse()` answers a route with it, and
  `saveXlsx()` writes a file. Rows can be an array or anything you can loop
  over, such as `Order.query().each()`. `tylix make:export` generates an
  export that works this way.
- **`readRows(file)`** goes through an uploaded workbook row by row.
- **Text that looks like a formula stays text.** A name such as
  `=HYPERLINK(...)` typed by a user was already defused in CSV; in `.xlsx`
  such text is now written so that Excel asks nothing and runs nothing.
  Formulas you write with `{ formula }` work as before.
- **Comments and protection:** `comments: { B2: 'Checked' }` and
  `protect: { password, allow: ['sort'] }`, with `locked: false` on the
  columns people may edit. Go: `.Comment()`, `.Protect()`; Rust:
  `.comment()`, `.protect()`. Protection prevents mistakes, it doesn't
  encrypt.
- `readWorkbook(file)` reads the formatting, links and comments too, so a
  workbook can be changed and written back without losing them.

**`@tylix/pdf`**
- **Right-to-left text and complex scripts.** Arabic and Hebrew run from
  right to left, mixed with other text as in a browser, and Arabic, Thai,
  Lao and nine Indian scripts are shaped with the font's own rules. Tables,
  lists and columns are mirrored with `direction: 'rtl'`; the default,
  `'auto'`, looks at the text. You need a font that has the script. Sinhala,
  Khmer, Myanmar and Tibetan aren't shaped yet.
- **Passwords and permissions:** `encrypt: { password, ownerPassword,
  allow: ['print'] }`, with AES-256.
- **Other PDFs in yours:** `append: [terms, { pdf, pages: '1-3' }]`,
  `prepend`, and `mergePdfs([a, b])`. Scripts and form actions in them are
  left out; encrypted files are refused.
- **Long tables take less than half the memory:** 1,200 pages went from
  703 to 277 MB, and from 4.8 to 3.2 seconds.
- Images over 50 million pixels are refused before they are unpacked
  (`maxImagePixels`), so a small crafted file can't exhaust memory.
- **Text is aligned to the `start` of its direction by default**, which is
  the left for everything that isn't right-to-left.

**`tylix-icons`**
- **A filled form of all 571 icons:** `IconBellSolid`, in `.tyx`, React,
  Vue, Svelte and Angular.
- **`tylix icons delete`** finds icons by name or meaning and prints the
  import. In code: `searchIcons()` from `tylix-icons/data/search`.
- Each icon has its own entry point (`tylix-icons/react/IconBell`), for
  tools that load a whole module to use one icon.
- `tylix icons --sprite Bell,Trash` writes an SVG sprite with those icons to
  `public/icons.svg`.

**Elsewhere**
- `Model.query().each(size)` goes through a table row by row, reading a page
  at a time (`@tylix/orm`).
- `res.download()` accepts a stream or an async iterable (`@tylix/core`).

### Tinker
- **Rows as tables:** `show(Post)`, or a query, a row, a page or
  `db.all(...)`. More rows than fit are shown a screen at a time.
- **`--file scripts/fix-orders.js`** runs a script with everything Tinker
  knows: models, services, helpers, `await`, and the safety flags.
- **`exportRows(query, 'paid.csv')`** writes `.csv`, `.json` or `.xlsx`, a
  page at a time, so a table of any size works. It doesn't overwrite a file
  unless you pass `{ overwrite: true }`.
- **Rust and Go apps get models too.** They are made from the database's
  tables, so `User.where(...)`, soft deletes and `relations(Post)` work with
  no model files. `--build` builds the backend when Tinker opens, not at the
  first `request()`.
- **See what the app is doing:** `jobs()`, `failedJobs()`, `retryJob(id)`,
  `forgetJob(id)`, `schedule()`, `app()`, `diagnostics()`, `relations(Post)`,
  `observers(Post)`, and `describe`, `indexes` and `foreignKeys` for a table.
- **`reload()` also reads services and routes again.** Services in
  `app/services` are loaded by name, like models.
- `help('request')` explains one helper, `help(Post)` one model.
- In production, `request(..., { as: user })` is written to the app's log
  with who ran it.
- `@tylix/orm` exports what these use: `tableColumns`, `tableIndexes` and
  `tableForeignKeys`, on every SQL database.

### Security
- **`sanitizeHtml()` for HTML somebody else wrote**, in every `.tyx`
  template and in `@tylix/shared/html`: `{{@html sanitizeHtml(post.body)}}`.
  It keeps text markup (headings, lists, links, images, tables, code) and
  drops scripts, event attributes, styles, embeds and links such as
  `javascript:`. It gives the same result on the server and in the browser.
  `{ tags, attributes }` allows more.
- **`tylix check`, `tylix dev` and the editor warn about `{{@html value}}`**
  when the value is neither in `sanitizeHtml()` nor in `trusted()`, which
  says the markup is your own. It is a warning: nothing fails.
- **Trusted Types, off by default:** with `CSP_TRUSTED_TYPES=true` (or
  `server.csp.trustedTypes`) the browser refuses plain strings as markup and
  script URLs, `{{@html}}` without a wrapper included. Code of your own that
  sets `innerHTML` stops working, so try it with `CSP_STRICT=report` first.
- **Other sites can't embed your files by default:** responses carry
  `Cross-Origin-Resource-Policy: same-origin`. **If other sites or your
  subdomains show images or load scripts from your app, set
  `CROSS_ORIGIN_RESOURCE_POLICY`** to `cross-origin` or `same-site`, or set
  the header in that route. Requests allowed by CORS aren't affected.
- `HSTS_INCLUDE_SUBDOMAINS=true` and `HSTS_PRELOAD=true` extend the HTTPS-only
  header to your subdomains and to browsers' built-in list.
- **`tylix tinker` is safe to open on production.** Until now it gave full
  write access to whatever database `.env` names, without a word.
  - **With `APP_ENV=production` (or `NODE_ENV=production`) it now needs
    `--production`, and is read-only unless you add `--write`.** An
    interactive session asks you to type the app's name. Scripts that run
    `tylix tinker --eval` on a production server need the flags too.
  - **`--read-only`** works anywhere, and the database enforces it: SQLite
    opens the file read-only, PostgreSQL, CockroachDB, MySQL and MariaDB
    get a read-only session on every connection. (MongoDB has no such
    session: Tinker refuses the writes itself.) `request()` with POST,
    PUT, PATCH or DELETE, `dispatch()`, `migrate()`, `seed()` and cache
    writes are refused with a message.
  - **`--connection <url>`** or `TINKER_DATABASE_URL` opens another
    database, or the same one as a user with fewer rights.
  - **`--safe`**, always on with `--production --write`, counts the rows
    and asks before a delete, a bulk update, or `DROP`, `TRUNCATE` and
    `ALTER`. With `--eval`, `--yes` answers for you.
  - **History:** lines that hold a password, token or key are no longer
    saved. `history.clear()` empties it, `--no-history` or
    `TINKER_HISTORY=0` turns it off, and production sessions don't save it
    without `--history`. New apps ignore `.tylix_tinker_history` in git;
    `tylix doctor` tells you when an existing app doesn't.
- **`TYLIX_DB_READ_ONLY=1`** starts any Tylix server (Node, Rust or Go)
  with a database connection that refuses writes. The cache and rate
  limits then stay in the process's memory. In Rust, `DatabaseSettings`
  has a new public field, `read_only`; code that builds one by hand must
  set it.
- **Pages work with a Content-Security-Policy that blocks inline
  scripts.** Until now the default policy had to allow `'unsafe-inline'`
  scripts, because every page carried its code and props inline, so it
  stopped almost no XSS. Now, on Node, Rust and Go:
  - each page's own code is a script file (`/_tylix/assets/page.<hash>.js`),
    like the runtime and app files;
  - props, the server render's payload and streamed `{{#await}}` data are
    JSON blocks (`<script type="application/json">`), which browsers
    don't run;
  - hosted frontends (React, Vue, Svelte, Angular) get their
    `window.__TYLIX_*__` globals from one JSON block and one fixed script,
    so their code doesn't change;
  - the inline scripts left (the theme script, `app/head.html`, the
    loading screen) are listed by hash in the build
    (`manifest.csp.scriptHashes`).

  The default policy is now a **stricter one**: the same without
  `'unsafe-inline'` scripts, with those hashes.
  - With `CSP_MODE=report-only` (the production default) it is reported:
    violations show in the browser console and nothing is blocked.
  - **With `CSP_MODE=enforce` it is enforced.** An inline `<script>`
    written in a page's or component's template is then blocked: move it
    to `app/head.html`, whose scripts are allowed by hash, or to a file.
    Inline event attributes in `app/head.html` (`onload="..."`) are
    blocked too.
  - `CSP_STRICT=report` keeps the old policy enforced and only reports the
    stricter one, to try it first; `CSP_STRICT=off` sends only the old
    policy. A custom `CSP_POLICY` is sent as it is.

  Pages must be rebuilt (`tylix build`). Bundles built by 3.1 or earlier
  keep working: the old policy stays enforced for them, the stricter one is
  reported, and the server logs a warning. In a `.tyx` app, code of your own that reads
  `window.__TYLIX_CHANNELS_PORT__` should read
  `<meta name="tylix-channels-port">` instead (`channel()` and
  `useChannel` already do).
- **Slow and silent connections are closed on Rust and Go**, as on Node: a
  client gets 10 seconds to send its headers, and an idle connection is
  closed after `KEEP_ALIVE_TIMEOUT_MS` (65 seconds), which Rust and Go now
  read too.
- **Request headers over 16 KB are answered `431`** on all three.
  `MAX_HEADER_BYTES` changes the limit.
- **Rust: a small request body could stop the server.** About 40 KB of
  specially nested JSON overflowed the stack in `serde_json`, which ends
  the process (RUSTSEC-2026-0650). Tylix now needs `serde_json` 1.0.157,
  which refuses it. Existing Rust apps should run `cargo update` and
  deploy again; Node and Go are not affected.
- **Rust: `lettre` 0.11.26** for mail, which fixes header and SMTP command
  injection (RUSTSEC-2026-0665 to 0669).
- CI checks the Rust dependencies with `cargo deny`: known
  vulnerabilities, yanked versions, licenses and sources.
- The built-in error page's logo fallback no longer uses an inline
  `onerror` handler, which a strict policy blocks.
- **`@tylix/excel`: reading an uploaded workbook can no longer exhaust
  memory.** A small `.xlsx` could unzip to gigabytes (a zip bomb). Reading
  now stops at 100 MB per part, 200 MB in all and 5,000,000 cells, with a
  message naming the limit; `maxPartBytes`, `maxBytes` and `maxCells`
  raise them. Rows and columns outside Excel's range are refused.
- **`@tylix/pdf` and `@tylix/excel` no longer load URLs on private
  addresses.** An image or font URL, which can come from user content (an
  `<img>` in `html`), was fetched wherever it pointed: cloud metadata at
  `169.254.169.254`, `localhost`, the internal network. Now:
  - only public addresses load, checked again after every redirect;
  - each download is at most 20 MB and takes at most 15 s;
  - `remote: { hosts: [...] }` limits loading to the listed hosts,
    `remote: false` turns URLs off, and `remote: { allowPrivate: true }`
    allows an internal network you trust;
  - in a runtime that can't look up names (no `node:dns`), only hosts
    listed in `hosts` load.

  Rust and Go apps get the same rules (their documents render through
  the same code).
- **`@tylix/pdf`: `<img>` in `html` no longer reads files on the server**
  (`../../etc/...` included). It shows the alt text instead;
  `htmlFiles: true` allows files.

### Fixed
- **Rust: new apps compile again.** Since 2026-12-21, `tylix-macros` on
  `main` only built when another dependency turned on a feature of `syn`,
  so a new app's first build (or one after `cargo update`) failed with
  `cannot move out of u.union_token`. CI now checks each crate on its own.
- **Hosted frontends: `router.redirects` answers have
  `Cache-Control: no-store`**, as the contract says, on Node, Rust and Go,
  so a browser doesn't keep a redirect you later change.
- **CockroachDB: `DATABASE_POOL_MAX` had no effect** on the Node server.
- **`tylix dev` no longer leaves a server running after it stops:** the Rust
  or Go backend when it got `SIGTERM` with `TYLIX_DEV_RESTART=false`, or was
  stopped while a saved file was still being rebuilt.
- **`tylix check` accepts imports from `/_tylix/...`** in `.tyx` pages, such
  as the auth client at `/_tylix/auth/client.js`. It reported them as
  missing modules.
- **Tinker:** `migrate()` no longer leaves the session without a database
  connection, and `reload()` also reads again what a model imports.
- **Client navigation with `ssr`: a link you hovered first opened slower
  than one you didn't.** A hover prefetches the page but not its data, and
  the click then used the prefetched page without asking `/_tylix/nav` for
  the data, so the page fetched its loads from the browser after it
  mounted. The click now asks for the data, and the page itself is still
  fetched once. `@tylix/router/native` hosts get an optional
  `reuse(prefetched, href, { signal })` for this.
- **Security advisories:** `@tylix/orm` now depends on mongodb 7.10 (from
  6.x; critical advisories) and `@tylix/core` on ws 8.23.4 (high). CI now
  runs `npm audit` for what the packages install.
- **Releases can be published from GitHub Actions with npm provenance**
  (`.github/workflows/release.yml`), which shows on npm which commit a
  package was built from.

### Added
- **Tinker:** `transaction(async () => { ... })`; `reload.routes()`, which
  builds the API again after you fix or edit it. A model or service that
  can't be imported is reported with its file and line. Errors in `--eval`
  print the message only (`--verbose` adds the stack), and an option Tinker
  doesn't know is an error.
- **Pages are compressed**, on Node, Rust and Go: an HTML response of
  1 KB or more (pages, not-found, error and maintenance pages) is sent
  with Brotli, else gzip, when the browser accepts it, as JSON already
  was. A server-rendered page that streams is compressed piece by piece,
  each piece flushed, so the head still reaches the browser first.
  `compression: false` turns it off. `res.html(text)` sends an HTML
  document in Node routes.
- **Static files are cached and revalidated**, on Node, Rust and Go, the
  same way on each (`contract/http`, the `http.static.*` cases), for
  `public/`, the `/_tylix/` package files and a hosted frontend's build:
  - an `ETag` from the file's contents, and `If-None-Match` answers
    `304 Not Modified`;
  - `Range` requests (one range) answer `206`, with `If-Range`, so video
    and audio seek and downloads resume;
  - a stylesheet linked with its `?v=` version is cached for a year
    (`immutable`);
  - text files (CSS, JS, JSON, SVG, ...) are compressed with Brotli or
    gzip once per version and the copy kept;
  - files up to 1 MB are kept in memory; bigger ones stream from disk.
- `bench/frameworks`: Tylix (Node, Rust, Go) against Laravel and AdonisJS
  on static files and a JSON route, one CPU core each. Results in
  `bench/frameworks/README.md`.
- The starter home page shows a large Tylix 3 badge.

- **Eager loading**, so a list and its relations take one query per
  relation instead of one per row:
  - Node: declare relations on the model and ask for them with `with()`,
    nested with dots; `Model.load(rows, ...)` for rows you already have;
    `paginate({ with: [...] })`.
    ```js
    import { Model, belongsTo, hasMany } from '@tylix/orm'
    class Post extends Model {
      static relations = {
        author: belongsTo(() => User, 'user_id'),
        comments: hasMany(() => Comment, 'post_id'),
      }
    }
    const posts = await Post.query().with('author', 'comments.author').get()
    ```
  - Go: `db.HasManyIn[C](ctx, d, "post_id", ids)` and
    `db.BelongsToIn[P](ctx, d, ids)`, keyed by `db.KeyOf(id)`.
  - Rust: `tylix::db::eager::{has_many_in, belongs_to_in, key_of}`.
- **WebSocket channels are hardened**, the same on Node, Rust and Go:
  - a message over 64 KB closes the connection with 1009
    (`CHANNELS_MAX_PAYLOAD` changes the limit);
  - every connection is pinged every 30 s, and one that doesn't answer is
    dropped;
  - a client that can't keep up loses messages instead of growing the
    server's memory (Node: over 1 MB waiting; Rust and Go: 256 messages);
  - `channel.authorize(req => ...)` refuses a connection (closed with 1008
    "Not allowed") before it can subscribe; Node and Rust hand
    `onConnect` the upgrade request.
- **`cache.remember` computes a missing value once across workers and
  servers**, on Node, Rust and Go: with a shared store, the process that
  takes the lock (`cache-lock:<name>`, 10 s) computes and the others wait
  for its value, instead of every worker running the same slow query when
  a popular entry expires.
- **Stale-while-revalidate for the cache:** `cache.remember(name, 60,
  compute, { stale: 300 })` keeps answering the old value for up to 300 s
  after it expires while one process computes the next in the background,
  so no request waits for it. Go: `cache.RememberStale(ctx, c, name, ttl,
  stale, compute)`; Rust: `cache.remember_stale(name, ttl, stale,
  compute)`.
- **`DATABASE_POOL_MAX` works on Node** (MySQL, MariaDB, PostgreSQL,
  CockroachDB, MongoDB), as it already did on Rust and Go. MySQL's pool
  was fixed at 10.

### Changed
- **The Rust and Go backends are no longer labelled a preview** in
  `create-tylix`.
- New apps ignore `public/tailwind.css` in git: `tylix dev` and `tylix
  build` generate it. In an existing app, add it to `.gitignore` and run
  `git rm --cached public/tailwind.css`.
- **Go waits 10 seconds for open requests when it stops, not 30, and Rust
  now has the same limit instead of waiting forever.** Set
  `SHUTDOWN_TIMEOUT_MS` if you have requests that take longer. A second
  Ctrl+C stops the Rust server at once.
- **Route rules' rate limits count across workers and servers** when the
  store is shared (`STORE_DRIVER` database, the default, or redis), on
  Node, Rust and Go: fixed windows under the same store keys, so
  `WORKERS=4` no longer allows four times `max`. `Retry-After` is the
  time left in the window. With `STORE_DRIVER=memory` they count in each
  process as before (a sliding window). A store that can't be reached
  lets the request through, with a warning.

### Performance
- **`Model.create()` and `Model.update()` take one query instead of two**
  on SQLite, PostgreSQL and CockroachDB (Node, Rust and Go): the row
  comes back from the write itself (`RETURNING *`). MySQL and MariaDB
  still read it back.
- **A big JSON or HTML response no longer holds up other requests while
  it is compressed.** From 64 KB, Node compresses it on libuv's thread
  pool and Rust on its blocking pool. Go already did this in parallel.
- **`tylix start` answers about 50% more requests a second, and 80% more
  for static files** (Node, one core: a JSON route 4,500 → 6,600, a CSS
  file 3,050 → 5,550). Translations from `app/lang` were listed and
  checked on every request, static files included; production now reads
  them once. A static file's `stat` is kept for a second in production,
  so a replaced file is picked up within a second.
- Smaller per-request work on Node: a request's `query` and `cookies` are
  parsed when a handler first reads them, a metric's labels are keyed
  without `JSON.stringify`, the in-process rate limiter no longer copies a
  client's hits on every request, and the access log's fields are built
  only when it logs.
- `bench/gate.mjs` fails CI when Tylix's server gets more than 20% slower
  against plain `node:http` (ratios in `bench/baseline.json`, measured in
  the same run).
- **Big files are sent faster.** Rust sends a file kept in memory without
  copying it and reads a streamed one 256 KB at a time on the blocking
  pool (1 MB ranges: 70% more per second); Go hands a streamed file to
  the kernel (`sendfile`); Node reads 256 KB at a time (from 64 KB).

## 3.1.0

### Fixed
- **MySQL 8 and 9 on this machine: apps failed to start** with "Server
  requested authentication using caching_sha2_password" since mysql2
  3.26. Tylix now allows the server's public key to be fetched on loopback
  hosts, where nobody can replace it. On other hosts the error says which
  setting to use. `@tylix/orm` needs mysql2 3.27 or newer.

### Added
- **TLS for MySQL and MariaDB**, on Node, Rust and Go: `DATABASE_SSL=true`
  checks the certificate and the host name, and `DATABASE_SSL_CA` names a
  provider's CA certificate file. `DATABASE_SSL` was ignored for these
  databases before: an app that sets it now connects with TLS, or fails if
  the server's certificate isn't trusted.
- `DATABASE_ALLOW_PUBLIC_KEY_RETRIEVAL=true` (Node) logs in to MySQL without
  TLS on a private network you trust.

## 3.0.1

### Fixed
- **Client navigation: a page with several root nodes disappeared** when
  the next page shares every layout with the current one. A template that
  starts with `{{#if}}`, or has two top-level elements, renders as a
  fragment; the page was put into the layout's slot twice, and the second
  time it was already empty, so the slot was cleared. Both engines
  (router and classic). Found moving Tylix Flux to client navigation.

## 3.0.0

### Upgrading from 2.x
3.0 makes the Tylix router the default for client navigation. Most apps
upgrade without a change; these are the ones that need a look.

1. Upgrade every `@tylix/*` package to `^3` together
   (`npm install @tylix/cli@^3 @tylix/core@^3 …`).
2. Run `npx tylix router:compat` first. It lists each page that behaves
   differently on the router engine and each URL that changes with route
   groups. To ship the upgrade before checking those pages, set
   `navigation: { mode: 'client', engine: 'classic' }` and remove it
   later.
3. Run `npx tylix routes:check --compare` (it must report no difference)
   and `npx tylix build`: page bundles from 2.x are rebuilt.

What changes:
- **Client navigation uses the router engine** (`navigation: 'client'`
  apps only; with `"document"`, the default, every link still loads the
  page). See "the router's navigation engine" below: `navigateTo()`
  resolves to `{ status }`, a newer navigation supersedes one in flight,
  focus moves to the new page, pages with `permissions` navigate in place
  after the server checks the visitor, and with `ssr: true` a page's data
  comes from `/_tylix/nav`. The runtime file is 5 KB larger gzipped
  (63.9 KB against 58.7 KB). To go back, one line:
  `navigation: { mode: 'client', engine: 'classic' }`. Classic is kept
  through 3.x and removed no earlier than 4.0.
- **Route groups**: a page folder named `_name` no longer appears in
  URLs (`_marketing/Pricing.tyx` is `/pricing`, not `/_marketing/pricing`).
  Rename the folder, or send the old URLs on with `router.redirects`.
- **Plugin routes** that could answer for a guarded app route or page, or
  for Tylix's own paths, are skipped with a warning.
- Nothing changes for React, Vue, Svelte and Angular apps until they opt
  into the Tylix router (`frontend.router: 'tylix'`, `tylix upgrade`), or
  for Rust and Go servers, which read 2.x and 3.0 bundles alike.

### New package: `@tylix/router`
- The Tylix router (docs/roadmap/ROUTER.md, RFC 0004): one routing model
  for native `.tyx` pages, React, Vue, Svelte and Angular, on every
  backend, with no third-party dependencies. The sections below cover
  each part. The matcher: `import { createMatcher } from
  "@tylix/router/match"`, with route IDs, `href()`, `parseLocation()`,
  `rankPages()` and `validateRoutes()`.
- The matching rules are a contract (`contract/router`). They
  pin what Node, Rust and Go already did, so no app changes behavior:
  - the earliest route that fits wins;
  - `:param` takes any non-empty segment;
  - segments are compared raw and case-sensitively, and trailing slashes
    count;
  - a bad `%` escape in a param is a 400.
- `@tylix/core`'s server router now matches through it, at the same speed.

### New: `tylix routes` and friends
- `tylix routes` lists every route of the app in the order it is matched:
  the API routes, then redirects, then the pages, with their method, path, route ID, auth
  and source file. It works with the Node, Rust and Go backends (a Rust or
  Go backend's routes come from its own build). `--pages`, `--api` and
  `--json` narrow it down.
- `tylix routes:check` finds route problems, with file, line and column:
  - two pages with the same route ID;
  - a page that can never be shown, because an earlier page or a `GET` API
    route takes all its URLs (`/a/:id` before `/a/:slug`);
  - an API route that an earlier one hides.
  `--format=github` prints annotations for CI. `--compare` checks that the
  new router matches sampled URLs exactly as pages are served today.
- `tylix routes:explain /posts/7` says which route answers a URL, its
  params, layout and guards, which later routes it beats, and, when nothing
  matches, which not-found page is shown.
- `tylix routes:graph` draws the pages by layout (`--format=mermaid` or
  `dot` too). `tylix routes:export` writes the route manifest as JSON
  (`contract/router/manifest.md`).
- A page can name its route: `meta` / `id "posts.show"`. Otherwise the ID
  comes from the file (`posts/[id].tyx` is `posts.$id`).
- `tylix check` now reports duplicate and malformed route IDs in the page,
  and pages that can never be shown as warnings. `tylix doctor` has a
  "page routes" line.
- The page bundle's `pages` entries now also carry each route's ID, source,
  layout, title, meta, permissions, needs and prefetch, and the manifest a
  `buildId`. Servers that don't read them are unaffected (still format 2).

### New: redirects, on every backend
- `router.redirects` in tylix.config sends old URLs on before any page
  renders, on Node, Rust and Go alike:
  ```js
  router: {
    redirects: [
      { from: '/old-posts/:id', to: 'posts.$id', status: 301 },
      { from: '/legacy', to: '/about' },
    ],
  }
  ```
  `to` is a path on the same site or a page route ID. Params are carried
  over by name and the query string is kept. The status is 302 unless you
  give 301, 303, 307 or 308. Redirects answer `GET` and `HEAD` after the
  API routes and before the pages.
- `tylix make:redirect /old /new [--status=301]` adds one to tylix.config,
  after checking it.
- `tylix routes`, `routes:check` and `routes:explain` show redirects. Errors
  include a `to` with a param that `from` doesn't have, an unknown route ID
  and a loop. Chains and redirects that an API route or an earlier redirect
  hides are warnings. A redirect with an error stops `tylix build`.
- A `to` can never send a visitor to another site: characters such as `\`
  are percent-encoded in the `Location` header.
- Hosted frontends (React, Vue, Svelte, Angular) don't get redirects yet.
  They come with their router adapters.

### New: Rust and Go routers
- The Rust crate `tylix-router` and the Go package `go.tylix.dev/router` match
  routes exactly as `@tylix/router` does, with only the standard library.
  All three pass the same 136 contract vectors (`node contract/router/run.mjs`).
- Rust and Go page matching now goes through them: a route tree, instead
  of a scan of every page in order. Nothing changes for apps: the HTTP
  contract passes unchanged on all five targets.

### New: the router's navigation engine for `.tyx` pages (the default)
- `navigation: { mode: 'client', engine: 'router' }` moves client
  navigation to `@tylix/router/native`, the engine every Tylix frontend
  will share. Links, back and forward, prefetch, View Transitions,
  `tylix:beforenavigate` and `tylix:navigate` work as before. It adds:
  - `navigateTo()` and `router.navigate()` resolve to `{ status }`: one of
    `completed`, `redirected`, `cancelled`, `blocked`, `superseded`,
    `failed` or `reloaded`;
  - a newer navigation supersedes one in flight and aborts its request;
  - leave guards: `onMount { return router.block(() => this.dirty) }`
    blocks links and `navigateTo`, moves back and forward back, and asks
    before the tab closes;
  - focus moves to the new page (its `[autofocus]` element or first
    heading), and the title is still announced;
  - `tylix:navigateerror` with `{ url, from, trigger, error }` when a
    request or a page fails;
  - `router.state` (`idle` or `loading`, `to`, `from`) for templates, and
    `router.navigate({ to, transition: false })` to skip a View Transition.
- When things go wrong (router engine):
  - after a deploy, `tylix:updateavailable` fires before the page loads in
    full from the new build;
  - when the server answers 503 (maintenance) or the browser is offline,
    `tylix:navigateerror` carries `status`, `retryAfter` and `offline`.
    Cancel it to keep the visitor on the page and show your own notice.
    Otherwise the URL loads normally;
  - hovering links no longer prefetches with Save-Data on or on a 2G
    connection, and at most 20 prefetched pages are kept.
- Pages with a `permissions` block now navigate without a reload: the
  server checks the visitor first, on Node, Rust and Go. A visitor who
  isn't signed in goes to `/login?next=…`, after one try to refresh the
  session. A visitor without the permission sees the forbidden screen at
  the page's address. A normal page load is unchanged.
- With `ssr: true`, a navigation also asks `GET /_tylix/nav?url=…` for the
  next page's data. The server renders the page for the visitor and sends
  back what it loaded, while the page itself downloads, so the browser
  doesn't make those calls again. Served by Node, Rust and Go.
- It is the default since 3.0 (`"classic"` was the 2.x default and stays
  available through 3.x). The runtime file carries one engine or the
  other: with the router engine it is 63.9 KB gzipped, 5.2 KB more than
  classic. It navigates within about 2 ms of classic (27.4 ms against
  25.4 ms median in `bench/router/navigation.mjs`).

### New: the Tylix router for React, Vue, Svelte and Angular apps
- Hosted frontends can route with `@tylix/router`, by the same folder
  rules as `.tyx` pages: every file in `app/views/pages` is a page and its
  path is its URL (`pages/posts/[id].jsx` is `/posts/:id`). `_layout`
  files wrap pages, `_not-found` shows for a URL no page has, and
  `components/` folders hold no pages. Turn it on with
  `frontend: { router: "tylix" }`. New apps from `create-tylix` use it
  for every framework.
- One core (`@tylix/router/client`), with each framework's own names on
  top:
  - `@tylix/router/react`: `RouterProvider`, `Outlet`, `Link`, `NavLink`,
    `Navigate`, `useParams`, `useSearch`, `useNavigate` and more.
  - `@tylix/router/vue`: `app.use(router)`, `RouterView`, `RouterLink`,
    and a `useRoute()` vue-router users know.
  - `@tylix/router/svelte`: `setRouter()` and stores (`useView`,
    `useParams`, ...).
  - `@tylix/router/angular`: `provideTylixRouter()`, signals
    (`injectPage`, `injectParams`, ...), pages through `NgComponentOutlet`.
    It replaces `@angular/router` rather than wrapping it.

  All four have link prefetch, `useBlocker` / `injectBlocker`, route data
  from a page's `needs`, View Transitions (opt-in) and focus on the new
  page. A page that fails to load after a deploy reloads the app.
- A page exports its `meta` as plain data:
  ```js
  export const meta = { auth: true }
  ```
  - `auth: true` pages are protected by the server too: guests are
    redirected to `/login?next=` before any HTML is sent, on Node, Rust and
    Go.
  - `guest: true` pages (login, register) send signed-in visitors on.
- `router.strictNotFound: true` makes a URL no page has answer with status
  404, with or without SSR, on every backend. New apps have it on.
- `router.redirects` now apply to hosted frontends too, on every backend.
- `frontend.protected` patterns accept `:name` segments (`/posts/:id`).
- `tylix make:page Settings --auth` writes `pages/settings.jsx` (or
  `.vue`, `.svelte`, `.ts`) with its meta, and nothing else.
  `tylix make:channel` writes its demo page the same way. `tylix routes`
  lists the hosted pages.
- The frontend manifest gains `pages`, `strictNotFound` and `redirects`
  (still format version 1, `contract/frontend`). A backend that predates
  them serves the app as before.
- `@tylix/angular/core`: everything in `@tylix/angular` that doesn't need
  `@angular/router`, for apps on the Tylix router. `@tylix/angular` is
  unchanged for apps on `@angular/router`, which is now an optional peer
  dependency.
- `@tylix/svelte`'s `useHttpError(location)` follows the location store
  you give it.
- Existing apps are untouched: without `frontend.router: "tylix"` nothing
  changes.

### New: typed routes and search params for hosted frontends
- A page can declare what its query string holds, as plain data next to
  its component:
  ```js
  export const search = {
    page: { type: 'integer', default: 1, min: 1 },
    status: ['active', 'draft'],
    tags: 'string[]',
  }
  ```
  The router hands the page typed values (`?page=2` is the number `2`)
  with defaults filled in. A value that breaks its rule falls back to the
  default, and the message is in `state.searchErrors`. The messages are
  `@tylix/shared/validation`'s. `setSearch()` leaves defaults out of the
  URL. Keys without a rule stay strings.
- `app/views/router.generated.ts` (`.d.ts` in a JavaScript app) lists the
  app's pages as types, so a TypeScript editor and `tsc` check route IDs,
  params and search wherever the app links: `router.href('posts.$id')`
  without `{ id }` is an error, as is `<Link to="post.index">` or a search
  value the rules don't allow. Strings only known at run time (a `next`
  from the query) are accepted. `useParams<'posts.$id'>()` and
  `useSearch<'posts.index'>()` give exact types. `tylix dev` writes the
  file on start and when a page changes, `tylix build` and `tylix
  routes:types` do too, and `tylix routes:types --check` fails when it
  is out of date.
- `tylix check` reports route IDs no page has, a page's params left out
  and search values its rules don't allow, in JavaScript, TypeScript,
  `.vue` and `.svelte` files.
- Mistakes in a page's `search` rules are reported with the page's name,
  in dev and by `tylix build`.

### New: search params and route IDs in `.tyx` pages
- A page's `search` section says what its query string holds, with the
  same rules as hosted pages:
  ```tyx
  search
    page: { type: 'integer', default: 1, min: 1 }
    status: ['active', 'draft']
  ```
  The page gets typed values in `search` (also on the server render),
  what broke a rule in `searchErrors`, and `setSearch({ page: 2 })` to go
  to the new URL, leaving defaults out. Rules are checked when the page
  compiles, with the file's line. Components have no `search` section.
- `href('posts.$id', { id: 7 })` builds a page's URL from its route ID,
  in templates and code. `navigateTo()` and `router.navigate()` take a
  route ID or `{ to, params, search, hash }` too. Paths work as before.
- `app/types/router.d.ts` lists the pages as types, so the type check
  (and the editor) catches a wrong route ID, missing params or a search
  value of the wrong type. `tylix dev`, `tylix build` and `tylix
  routes:types` write it. `tylix check` reports the same in every `.tyx`
  file without a type check.
- `render()` in `@tylix/cli/testing` knows the app's pages, so `href()`
  works in component tests, and `url: '/posts?page=2'` sets the search
  values.
- The runtime grows by about 1.1 KB gzipped. The search rules themselves
  only ship in the pages that have a `search` section.

### New: nested layouts, route groups and a route table
- A `_layout.tyx` with `nested true` in its `meta` section renders inside
  the layout above it instead of replacing it. With client navigation,
  layouts both pages share stay mounted and keep their state; only the
  ones that differ are swapped. Layouts without `nested` work as before.
- Route groups: a folder named `_name` adds nothing to its pages' URLs or
  route IDs, so `_marketing/Pricing.tyx` is `/pricing`. Use one to give
  some pages a layout. **This changes URLs** for apps that had `_name`
  folders, which used to be served at `/_name/...`.
- `router.routes` in `tylix.config` lists the pages instead of letting
  folders name them: each route's path, ID, layouts and permissions, with
  `group` and `children` for shared layouts and permissions, and relative
  child paths. The table's order is the match order, and pages it doesn't
  list are not routes. `tylix routes:check`, `tylix check` and
  `tylix build` report its mistakes. `tylix routes:export --table` prints
  the table a folder app's routes would need.
- A `_loading.tyx` in a page folder replaces `app/loading.tyx` for the
  pages below it, the nearest one winning. Client navigation keeps it
  mounted between pages that share it.
- The page bundle carries the result, so Rust and Go serve table routes,
  nested layouts and folder loading pages unchanged. The Rust and Go
  routers follow the group rule too (contract vectors, 142 cases each).
- React, Vue, Svelte and Angular apps on the Tylix router get nested
  layouts (`export const meta = { nested: true }` in a `_layout`) and
  groups. The router state has `layouts`, outermost first, and a match
  for each. React's `<Outlet />` and Vue's `<RouterView />` render the
  chain as they are; Svelte's `useView()` has `layouts`, and Angular gets
  `injectOutlet()`. A `_not-found` inside a group stands for the folder
  above it. Apps without nested layouts render as before.

### New: router tooling, `tylix upgrade` and DevTools routes
- `tylix upgrade` moves a React, Vue, Svelte or Angular app's route list
  (React Router, vue-router, `@angular/router`, or the old Svelte
  starter's) to folder pages for the Tylix router. Without `--write` it
  only prints the plan. With `--write` it moves each routed component to
  its page file, updates every import so the app still runs on its old
  router, and turns auth wrappers and guards into each page's `meta`.
  It then lists the rest: providers around one route, dev-only routes,
  the entry-file switch, and each framework router import with what it
  becomes.
- `tylix router:compat` lists what changes, page by page:
  - for `.tyx` pages, what the router engine does differently, and pages
    whose URL changed with route groups;
  - for hosted apps, where `tylix upgrade` would move each page.
  `--json` prints it as JSON.
- The language server completes route IDs (or paths, after a `/`) in
  `href()`, `navigateTo()`, `router.navigate()` and `{ to: … }`. Hover
  shows the route's path and file, and go to definition opens the page.
- Tylix DevTools has a Routes section:
  - the route table, the page on screen with its layout chain, and the
    prefetch hit rate;
  - with the router engine and on hosted apps, each navigation shows its
    route ID, the guard's answer and its fetch, prepare and show timings.
  Hosted frontends in `tylix dev` now load the DevTools hook too.
- `/_tylix/nav` answers carry `Server-Timing: page;dur=…, render;dur=…`
  on Node, Rust and Go (checked by the HTTP contract).
- `app/types/router.d.ts` gains a comment with each page's file, which
  the language server reads. `tylix routes:types --check` reports
  existing files as stale once: run `tylix routes:types` and commit.
- Docs: "Coming from React Router", "Coming from Next.js" (a `_folder`
  is a route group in Tylix, not a private folder) and "Coming from
  Laravel".

### New: route rules, sitemaps, locale prefixes and offline pages
- `router.rules` in `tylix.config` sets a `Cache-Control`, a rate limit
  or a body limit per route, and Node, Rust and Go all apply it:
  ```js
  router: {
    rules: [
      { path: '/api/uploads', methods: ['POST'], bodyLimit: '20mb', rateLimit: '10/m' },
      { path: '/docs/**', cache: 'public, max-age=300' },
    ],
  }
  ```
  Over the limit, the answer is `429` with `Retry-After`. A body that's
  too big gets the usual `413`. `tylix routes:check` and `tylix build`
  report mistakes, including a public cache on a guarded page.
  `routes:explain` lists the rules that apply to a URL.
- `sitemap: true` (or `{ baseUrl, exclude, robots }`) makes `sitemap.xml`
  and `robots.txt` from the public pages. A page with params is listed
  once for each entry of its `export.paths`, which now also accepts an
  object keyed by route ID: `{ 'posts.$id': async () => [...] }`.
  `tylix build` writes the files to `.tylix/public`, and every backend
  serves that folder after `public/`. `tylix export` exports the same
  paths.
- `i18n: { prefix: true }` puts the locale in page URLs: `/fr/about`.
  The default locale has no prefix, unless you set `prefix: 'all'`. All
  three backends serve them and redirect `/en/about` to `/about`. In the
  page, the URL decides the locale. `href()` stays in the current locale,
  `setLocale()` goes to the same page in the new one, and the sitemap
  lists each page once per locale. Native `.tyx` pages only for now.
- `meta offline true` on a public page keeps a copy of it in the service
  worker, so it opens offline. The copy is fetched without cookies, so it
  never holds a signed-in visitor's data. Needs `pwa` in `tylix.config`.
- A plugin's `routes()` can no longer register a route that could answer
  for a guarded app route or page, or for Tylix's own paths (`/_tylix`,
  `/health`, `/api/auth/...`, ...). Such a route is skipped with a warning
  and reported by `tylix routes:check`.
- Tylix DevTools: Snapshot copies the URL, the route and the page's state
  as JSON. Restore goes back to it, including after a reload or from a
  snapshot someone else sent you. Replay navigations runs the recorded
  client navigations again and times each one.
- Rust and Go: an app served from another folder (`.app_dir(dir)` in
  Rust, `app.AppDir(dir)` in Go) now reads that folder's `.tylix/config.json`.

### Editor: folder icons for 82 kinds of folder
- The **Tylix Icons** theme in the VS Code extension gives folders a
  colour and a glyph per kind: pages, components, layouts, routes, API,
  controllers, models, database, migrations, seeders, validators,
  permissions, auth, jobs, mail, channels, tests, docs, i18n, styles,
  hooks, types, build output, CI, Docker, infra and more. That is 82
  kinds over about 2,800 folder names, counting the `.name` and
  `__name__` forms. `_name` folders, which are route groups, keep the
  plain folder. The kinds live in `editors/vscode/scripts/folders.mjs`.

### Fix: logging out in one tab while another tab is still loading
- A tab that was still loading when another tab logged out could come up
  signed in, from the session in its own HTML. It now notices the logout
  and shows the visitor signed out, also when the logout lands just as
  the tab starts (the browser shares storage between tabs a moment
  later).

### Fix: Angular starter forms no longer drop text typed before hydration
- Text typed into a server-rendered Angular form before the app had
  started was cleared when it did. The starter's fields are now read-only
  until then, like its buttons were already.

### Fix: new Rust apps compile again
- A Rust app created now failed to build: `tylix-macros` used a `syn`
  feature that only other crates happened to turn on, and current
  `serde_derive` no longer does. It now builds on its own.

### Fix: server-rendered pages carry the visitor's `<html lang>`
- With translations and `ssr: true`, the HTML now arrives with
  `<html lang="fr">` for a French visitor, on Node, Rust and Go. It used
  to arrive without `lang`, which the browser set only once the scripts
  ran, so crawlers and screen readers saw no language.
- The locale is picked from the `tylix_locale` cookie, then
  `Accept-Language`, before the top of the page streams out. The render
  uses the same locale, so the `lang` and the text always match.
- Documents of apps with translations have the default locale as their
  `lang` (unless `app/index.html` sets one) and list the locales:
  `<html lang="en" data-tylix-locales="en fr">`.
- Fixed: without `Accept-Language`, a server render picked English when
  the app had it, even when another locale was the default.

## 2.6.0

### Native `.tyx` pages: keyed lists, batched updates, cached computed values
- `{{#each}}` keeps the row of every item still in the list: adding,
  removing or reordering items builds, removes or moves only those rows,
  and kept rows keep their DOM, focus, typed text and components (before,
  any change rebuilt the whole list). Rows are matched by item; for lists
  that are fetched again as new objects, `{{#each post in posts key
  post.id}}` matches them by key and updates them in place.
- `{{#if}}` rebuilds its content only when a different branch is chosen,
  not whenever something its condition reads changes.
- An event handler is one update: what it changes reaches the page once,
  when it returns. Array methods (`push`, `splice`, `sort`, ...) are one
  update too, which fixes lists briefly rendering half-shifted (rows read
  as `undefined`, logged as template errors) during a `splice`. Code in a
  handler that needs the updated DOM awaits the new `nextTick()`.
  Outside a handler, a write still updates the page before the next line.
- `computed` values are cached until state they read changes (before, every
  read ran the function again). One that reads no reactive state is still
  computed on every read.
- `onDestroy`, and a function returned from `onMount`, run when the
  `{{#if}}` or `{{#each}}` that rendered a component removes it, so timers,
  listeners and subscriptions can be stopped. A component removed before
  its `onMount` ran no longer runs it.
- In the new browser benchmark (`bench/client/run.mjs`), removing one row
  from 1,000 went from about 14 s to 8 ms, swapping two rows from 84 ms to
  6 ms and appending 1,000 rows from 120 ms to 77 ms; see
  `docs/roadmap/TYX.md` for the rest and what comes next.

### Native `.tyx` pages: server rendering (`ssr: true`)
- `ssr: true` in `tylix.config` renders each page's HTML on the server.
  The page shows before its scripts run and without waiting for its API
  calls, and search engines and link previews see the content. The browser
  then takes over the HTML it got (same elements, so focus, scroll and
  typed text survive) instead of building the page again, and doesn't
  repeat the API calls the server already made.
- What the server renders is the page's first paint: data from `needs`,
  `prefetch` and capability `init`. `onMount` runs only in the browser, so
  data loaded there shows after the scripts run, as before.
- `{{#await}}` blocks don't hold the page up: it goes out with their
  loading branch, and each block's content follows on the same response
  as soon as its promise settles (until shortly before
  `TYLIX_RENDER_TIMEOUT_MS`; a block still waiting then finishes in the
  browser). The browser keeps what the block shows and doesn't repeat its
  API calls. Errors from a block's promise now reach the browser too.
- Each render runs in its own isolated context, so one visitor's data
  can't reach another's page. Its `fetch` reaches only the app's own
  `GET /api/...` routes, answered in-process as the visitor. A render that
  fails or takes longer than `TYLIX_RENDER_TIMEOUT_MS` (default 2000) sends
  the plain page.
- Client navigation (`navigation: "client"`) is unchanged: page changes
  get the plain page and render in the browser.
- If the browser renders a page differently from the server (it read the
  clock or `Math.random()`), it replaces the server's HTML; outside
  production the console says why. Tylix DevTools shows, for each page,
  whether the server's HTML was kept.
- The Rust and Go backends render through a Node page render worker
  (`contract/pages/render.md`), with the same pool settings as hosted
  frontends, and send the same documents as Node, byte for byte
  (`contract/http`). The worker must run the compiler the bundle was built
  with.
- The top of a server-rendered page (stylesheets, `app/head.html`, and a
  hint to fetch the page's scripts) goes out before the render starts, so
  the browser downloads them while the server waits for the page's API
  calls; the page follows when its data is in, then each `{{#await}}`
  block. A render that fails or times out after that continues with the
  plain page. Sent with `X-Accel-Buffering: no`, so nginx passes it on.
  On Rust and Go, such a page is logged when it has been sent in full, as
  on Node.
- tylix-docs pages render on the server in 35 to 70 ms.

### Native `.tyx` pages: translations
- Messages per language in `app/lang/<locale>.json`, used with
  `{{ t("cart.title") }}` in pages, layouts, components and actions.
  Nested objects give dotted keys.
- Plural messages: `{ "=0": "Empty", "one": "{count} item", "other":
  "{count} items" }`, picked with the locale's plural rules. `{name}` is
  replaced by a value; numbers and dates are formatted for the locale.
- The locale is the visitor's choice (`setLocale("fr")`, kept in the
  `tylix_locale` cookie), else their browser's languages (`fr-CA` finds
  `fr`), else the default. `<html lang>` follows it. `setLocale()`
  switches every `t()` without a reload; `getLocale()` reads the locale.
- A missing message falls back to the default locale, then to the key.
  `tylix dev` warns about each one once in the console.
- `i18n: { default, locales }` in `tylix.config` sets the default locale,
  and limits and orders the locales.
- Server rendering uses the cookie, else `Accept-Language` by its
  q-values, on Node, Rust and Go. The browser takes over the page in the
  same locale. The render worker's message gains `locale`, and `language`
  is now the whole header (`navigator.languages` sees every language).
- `tylix check` reports `t("...")` keys missing from the default locale,
  and message files that don't load. It warns about messages a locale
  lacks.
- `tylix dev` no longer restarts the server when a message file or
  `app/types/api.rules.json` changes. The page reloads with the change.

### Component and page tests: `render()`
- `import { render, respond } from "@tylix/cli/testing"` compiles a .tyx
  component or page as `tylix dev` does and runs it in jsdom. It uses the
  app's components, capabilities, `useApi` helpers and compiler options.
- `props`, `slot`, `setProps()`, and `view.instance` for the component's
  state and actions. `click`, `type`, `select`, `check`, `blur`, `submit`
  and `fire` each wait until the page settles. `get`, `find`, `getAll`,
  `getByText`, `text` and `html` read the DOM.
- The test answers the API: `api: { "GET /api/posts/:id": (req) => ...,
  "POST /api/posts": respond(422, {...}) }`. Unanswered requests get a
  404 and are listed in `view.unanswered`. `view.requests` records every
  request with its body.
- `navigateTo()` and links are recorded in `view.navigations` instead of
  leaving the page. `storage` seeds `localStorage`. `locale` picks a
  translation. An error the page logs fails the test unless
  `allowErrors` is set.
- New Node-backend apps with native pages get `tests/components.test`.
- jsdom is now a dependency of `@tylix/cli`.

### Native `.tyx` pages: virtual lists with rows of different heights
- `{{#each m in messages key m.id virtual}}`, without a number, measures
  each row once it is on the page (and again when it resizes), for
  messages, comments and cards that wrap to different heights. Rows not
  measured yet count as the average of those that are. Measurements are
  kept by key, so a row keeps its height when the list is reordered or
  rows arrive at the top.
- When rows above the view turn out taller or shorter than guessed, the
  scroll position moves with them, so what the visitor is reading stays
  put.
- The first build guesses 40 px a row on the server and in the browser,
  so server-rendered lists are taken over unchanged. A list under
  `display: none` keeps its first rows until it is shown.
- `virtual 32` (every row that tall) works as before.

### Rust and Go backends
- No longer marked as previews in the README.

### Native `.tyx` pages: forms from the route
- `form signup from POST /api/signup` takes the form's fields, rules and
  messages from the route's validation, so they are written once, in the
  API: a Node route with the new `validated(schema)` middleware from
  `@tylix/core`, a Rust handler taking `Valid<T>`, or a Go `PostJSON`,
  `PutJSON` or `PatchJSON` route. Lines under the header add fields or
  rules; `confirmed` brings its `_confirmation` field; field types come
  from the rules. `signup.submit()` sends to the route with its method,
  and `submit({ params: { id } })` fills a `:id`.
- Rules the browser can't run (`unique`, your own functions, nested
  fields, a pattern JavaScript can't read) stay on the server, and their
  422 shows on the field as before.
- The rules travel through the new `app/types/api.rules.json`, written by
  `tylix dev` (at start and whenever the API changes, also with
  `typedRoutes: false`), `tylix routes:types`, and `tylix build` before it
  compiles pages. `tylix check`, the typechecker and the editor read it.
  A route that isn't there is a compile error naming it.
- `validated(schema)` checks the body before the handler, answers 422
  `{ errors }`, and gives the handler only the declared fields.
- The description every compiled backend prints (`contract/describe`)
  gives a validated route's `validation`. Rust turns a pattern's leading
  `(?i)` into a JavaScript flag, and Go does the same. Node, Rust and Go
  describe the same rules identically (golden test).
- `@tylix/shared/validation`: `describeRules(schema)`, and the rule
  functions record their value and message.

### Native `.tyx` pages: custom transitions, `load ... stream` and `every`
- `transition:pop`, `in:pop`, `out:pop` with a name that isn't built in
  call your own function (a helper, an action or a capability's member)
  with the element and the options. It returns keyframes from hidden to
  shown, played backwards on the way out, or `{ keyframes, duration,
  delay, easing }`, or nothing to skip. `tylix check` checks the options
  against an action's parameters.
- `const [send, receive] = crossfade({ duration })`, with
  `out:send="{{ { key: t.id } }}"` and `in:receive="{{ { key: t.id } }}"`:
  an item leaving one list and arriving in another in the same update
  moves between the two places instead of fading out and in. Items
  without a partner fade (or play `fallback`).
- `related: GET "/api/related" stream`: nothing waits for the load; the
  page renders it loading and fills it in. With server rendering the page
  goes out without it, the server sends its answer later in the same
  response (like an `{{#await}}` block's), and the browser uses that
  answer instead of calling the API. Rust and Go stream it the same way.
- `orders: GET "/api/orders" every 30s` loads again on a schedule while
  the page is up and the tab is visible, and at once when the visitor
  comes back to the tab after that long. At least `1s`.
- Load options go in any order after the URL; `required` and `stream`
  can't be combined.

### Native `.tyx` pages: persisted state and portals
- `draft: "" persist` keeps a state field in localStorage across reloads,
  `persist session` in sessionStorage. It is saved as JSON under
  `tylix:Name.field` whenever it changes, inside arrays and objects too,
  and read back when the page or component is made. With server
  rendering, the server renders the initial value, and the browser reads
  the saved one back after it took the page over, so the two never
  differ; loads whose URL reads the field load again. Storage that is
  blocked or full, or a saved value that isn't JSON, leaves the initial
  value. Only a page's or component's own `state` can persist.
- `<Portal to="body">…</Portal>` puts its content at the end of another
  element (a selector, or an element such as a `bind:this` ref), for
  modals, menus and toasts that must escape `overflow: hidden` or a
  stacking context. The content still belongs to the block around the
  tag: it reads its state, `inject`s its context, keeps its scoped styles,
  and goes when the block removes it, after its leave transition. A new
  `to` builds it again there. The server renders only an empty marker;
  the browser builds the content after it took the page over. `Portal` is
  now a reserved component name.

### Native `.tyx` pages: `load ... required`
- `post: GET \`/api/posts/${this.id}\` required` makes a failed load the
  page's answer. With server rendering, a 4xx or 5xx gives that status and
  the app's error page, as `abort(status, message)` in a route would (a 4xx
  shows the API's `error` message). In the browser, a 404 or 410 shows the
  not-found page; during client navigation any other error reloads the
  address, so the server answers it.
- Such a page sends nothing until its data is in, not even the top of the
  document. Other pages still stream their top at once.
- Only a page's own loads can be `required`: in a component it is a
  compile error.
- Rust and Go answer the same way: the render worker's `failed` now
  carries `status` and `message` (contract/pages/render.md), and
  contract/http has a case for it.

### Native `.tyx` pages: dynamic title and `head` tags
- `title "{{ post.data.title }} · Blog"`: a title with `{{ }}` parts follows
  the page, like its template.
- A `head` section adds `<meta>` and `<link>` tags to the document head,
  with `{{ }}`, `{{#if}}` and `{{#each}}`, kept up to date. They're
  replaced on client navigation, so a page leaves no tags behind.
- With `ssr: true` the server puts the title and the tags in the HTML (link
  previews, search engines). The top of such a page still goes out before
  its data, up to `<title>`, with hints to fetch its stylesheets and
  scripts.
- Without server rendering the document has the title's own text and the
  tags without `{{ }}` until the page renders.
- Checked by the type checker, `tylix check` and the editor (completion,
  hover, highlighting). The starter's post page uses them instead of
  setting `document.title` in `onMount`.

### Native `.tyx` pages: a `load` section
- `load` names the data a page or component shows: `posts: GET
  "/api/posts"`, `post(Post): GET \`/api/posts/${this.id}\``. Each gives
  `data`, `ok`, `status`, `error`, `loading` and `refresh()`, in
  `useApi`'s shape.
- A page waits for its loads (after `needs`, in parallel) before it
  renders. With `ssr: true` they run on the server, the data is in the
  HTML, and the browser starts from the server's answers without fetching
  them again. A component renders at once and fills in (also in the HTML
  with `ssr: true`).
- When what the URL reads changes, the data is loaded again; an answer to
  an older URL is dropped. A URL of `null` loads nothing.
- Typed for the checker (`TylixLoad<T>`), with completion and hover in the
  editor. The native starter's post page and latest posts use it instead
  of `onMount` + `useApi`.

### Native `.tyx` pages: element refs, actions and `{{#key}}`
- `bind:this="{{ search }}"` puts the element in a state field as it is
  built, and `null` back once it goes away. On a component it gives the
  component's instance. With a typed field, the checker knows the element
  (`<input>` → `HTMLInputElement`).
- `use:tooltip="{{ text }}"` calls an action `tooltip(element, text)` once
  the element is on the page (never on the server). It may return a
  cleanup, or `{ update, destroy }`. A new value runs the cleanup and the
  action again. A throw goes to the `{{#try}}` around the element. The
  checker reads it as a call, so the element type and the value are checked.
- `{{#key expr}}…{{/key}}` builds its content again whenever `expr`
  becomes a different value: fresh component state, actions and `in:`
  transitions run again.

### Dev error pages: the exact error and where it is, frontend and backend
- A new error overlay under `tylix dev`, in the debug page's design (light
  and dark). It shows the message, then **Where it happened**: the file and
  line with the code around it and an **Open in editor** link, then the
  stack with your own code first. Several errors are kept (‹ ›), a repeat
  counts up, **–** shrinks it to a pill and **Copy** gives the details as
  Markdown.
- Errors in `.tyx` pages are placed in the `.tyx` file: the template
  expression, event handler, action or script line of the page, layout or
  component that threw, not the compiled JavaScript. Errors the runtime
  catches and logs (templates, actions, `onMount`, `watch`) open it too;
  one caught by `{{#try}}` doesn't. React, Vue, Svelte and Angular apps
  are placed through Vite's source maps.
- A 500 from an API call made with `useApi` or the typed client shows the
  server's error in the same overlay: the request, the message, the line in
  your route or handler with its code, and the server stack.
- Rust and Go servers say where a 500 came from when `APP_DEBUG=true`: Rust
  the line of the `?` or `Error::internal` that returned the error, or the
  line that panicked; Go the line that panicked, or the handler that
  returned the error (the line that created it, for errors with a
  `StackTrace()`). `tylix dev` adds the code around it and shows a crashed
  page request as the full debug page, as on Node. Without `APP_DEBUG`
  nothing changes: the response is the same bytes as before.
- The compile error page has the debug page's design: code highlighting,
  the failing line marked in the code around it, a light/dark toggle (`t`),
  **Copy details** and **Open in editor**.
- Nothing here reaches production: the overlay, the source locations and
  the `/__tylix/locate` endpoint are only there under `tylix dev`.

### Native `.tyx` pages: typed forms (`form` section)
- A `form` section declares fields and their rules, one per line:
  `email: required, isEmail`, `age(number) = 18: min(13)`,
  `name: required("Tell us your name.")`. The rules are
  `@tylix/shared/validation`'s, with the same messages, now part of the
  runtime file (2.7 KB gzipped).
- `bind:value="{{ signup.email }}"` binds a field. `signup.errors.email`
  shows once the visitor has left the field or tried to submit, then
  follows what they type; `signup.valid` says whether every field passes
  now. `signup.submit(url, options)` sends nothing while a field fails,
  otherwise posts the values with `useApi`: a 422's `errors` go on the
  fields (until they change), any other failure in `signup.error`. Also
  `values`, `dirty`, `touched`, `submitting`, `reset()`, `validate()`,
  `setErrors()`.
- A misspelled rule, a rule missing its value, `unique` (it needs the
  database, so it stays on the server) or a `confirmed` without its
  second field are compile errors. Fields are typed for the typechecker;
  the language server completes them and the form's members after
  `signup.`.
- The rules are written in the form. Reading them from the API route
  instead is a possible later step (each backend would export its
  schemas at build time).

### Native `.tyx` pages: virtual lists (`virtual 32`)
- `{{#each row in rows key row.id virtual 32}}` builds only the rows in
  view, plus a few, inside the nearest scrolling ancestor (or the page),
  with spacers (`<tr>`, `<li>` or `<div>`, as the parent needs) for the
  rest. Rows must be exactly that tall. The index is the row's place in
  the whole list.
- In the browser benchmark, building 10,000 rows takes 18 ms instead of
  760 ms. With server rendering the server sends the first screenful and
  the browser takes it over.

### Native `.tyx` pages: transitions
- `transition:fade` (or `fly`, `scale`, `slide`), `in:` and `out:` on an
  element animate it when its `{{#if}}` branch or `{{#each}}` row appears
  or goes away; the leaving element stays until its animation ends.
  Options in `{{ }}`: `duration`, `delay`, `easing`, and `x`/`y` for
  `fly`, `start` for `scale`. `animate:flip` moves reordered rows to
  their new place, and takes a leaving row out of the flow so the rest
  slide up.
- Web Animations only (no CSS to ship). Transitions are local to their
  block, and nothing plays on the first render, while the browser takes
  over server HTML, for rows scrolling into a virtual list, or with
  `prefers-reduced-motion`.
- An unknown transition name, a transition on a component tag, or
  `animate:flip` outside an `{{#each}}` row are compile errors. The VS
  Code grammar highlights the directives, `key`, `virtual` and `form`.

### Native `.tyx` pages: error boundaries (`{{#try}}`)
- `{{#try}}…{{#catch error, retry}}…{{/try}}`: when the content fails
  while it is built, later in an effect, or in a component's `needs` or
  `onMount`, it is removed and the catch content shows; `retry()` builds
  it again. The nearest block catches; an error in catch content goes to
  the block around it. Event handler errors and `{{ }}` errors are not
  caught (the latter are already caught per expression).
- With server rendering, a block that failed on the server is sent with
  its catch content (the payload carries its error's name and message)
  and the browser takes it over without running the content again.
- Caught errors are logged and listed in Tylix DevTools. The typechecker,
  language server (completion, hover) and VS Code grammar know the block.

### Native `.tyx` pages: `provide` and `inject`
- A component can `provide` values (`tabs: this`) to the components it
  renders, including the content it renders in its slots, and those
  `inject` them (`tabs`, or `size: "m"` with a default). The nearest
  provider wins. Provided values stay reactive. Components added later by
  an `{{#if}}`, an `{{#each}}` or a lazy component find their provider
  too, in the browser and on the server.
- Injecting a name nothing provides gives `undefined` and one console
  warning (none with a default). Pages and layouts are where the chain
  starts: a page doesn't see what its layout provides.
- The typechecker knows `inject` types and checks provided values; the
  language server completes injected names, lists both in the outline and
  explains them on hover.

### Native `.tyx` pages: template snippets
- `{{#snippet row(user)}}…{{/snippet}}` declares a piece of template with
  parameters; `{{@render row(u)}}` renders it. A snippet can be rendered
  anywhere in the block it's written in (also above it, and from inside
  itself) and sees that block's `{{#each}}` variables. One written in a
  component's content can be rendered in any of its slots.
- When an argument changes, the snippet updates in place instead of being
  built again. Server rendering and the browser taking the page over
  work as for the rest of the template.
- Rendering an unknown snippet, or declaring one twice in a block, is a
  compile error. The typechecker checks snippet bodies and arguments; the
  language server completes and explains both tags, and the VS Code
  grammar highlights them.

### Native `.tyx` pages: `watch` section
- `watch` runs code when a value changes: a state field, prop, computed
  value or capability, or a path into one (`filters.status`,
  `Auth.user`). The handler gets the new and the old value. It doesn't
  run for the starting value, runs once per update after the page has
  been updated, runs in the browser only (not on the server or while the
  browser takes over a server-rendered page), and stops when the
  component is removed.
- Watching a name the file doesn't have, or an action, is a compile
  error. The typechecker checks the handlers and the path. The language
  server completes `watch`, explains it on hover and lists the entries in
  the outline; the VS Code grammar highlights it.

### Native `.tyx` pages: scoped styles (`style scoped`)
- `style scoped` applies a component's (or page's, or layout's) CSS only to
  the elements its own template creates. Each of them gets a
  `data-t-<hash>` attribute and each selector is rewritten to match it
  (`.card h2` becomes `.card h2[data-t-…]`), also inside `@media`,
  `@supports`, `@container` and `@layer`. `:global(...)` leaves part of a
  selector unscoped. Slot content keeps the scope of the file that wrote
  it. Server rendering and the browser taking over the page work as
  before.
- `style` alone is still global, and `style global` means the same. In
  3.0, `style` in a component will be scoped; until then nothing changes
  for existing apps.
- A word after `style` other than `scoped` or `global` is now an error
  instead of becoming part of the CSS.
- The VS Code grammar highlights `style scoped` and `style global`.

### Fix: slot content in a component without props
- A component that declared no `props` dropped the content passed to its
  `<slot />`. It now renders it.

### Native `.tyx` pages: smaller compiled templates, built by cloning
- An element and what's below it are built by cloning their static
  markup, parsed once, instead of creating and filling one node at a time.
  Building 1,000 table rows takes 10-15% less script time. Compiled pages
  are smaller: on tylix-docs the app file goes from 258 KB to 219 KB
  (gzip 30.3 KB to 27.0 KB) and the pages from 781 KB to 637 KB. Server
  rendering works as before; the browser takes over cloned nodes too.
- Markup the HTML parser would rearrange (a `<div>` inside a `<p>`, a
  `<tr>` straight in a `<table>`, ...) is still built node by node, so a
  page looks exactly as before.
- A run of text and `{{ }}` (`Hi {{ name }}, {{ n }} left`) is now one
  text node instead of one per part, so code that walks an element's
  `childNodes` may see fewer of them.
- An expression made only of literals (`{{ 48 }}`, `disabled="{{ false }}"`)
  is set once instead of being watched for changes, and a constant prop
  is passed to a component as a plain value. The message for a template
  error is unchanged.

### Native `.tyx` pages: lazy components
- `<Comments lazy />` builds a component only when it comes within 200
  pixels of the screen; its `onMount` (and what that loads) waits until
  then, and one that's never seen is never built. An empty
  `<span data-tylix-lazy="Comments">` holds its place.
- With `ssr: true` the server still renders it, so it's in the HTML for
  visitors and search engines, but the browser leaves it as plain HTML
  until it's seen and then takes it over. Pages with a heavy component
  far down become interactive sooner. Its `{{#await}}` blocks stream in
  as usual.
- A lazy component inside another is built with it. `lazy` takes no
  value. The component's code is still in the app's script file.

### Native `.tyx` pages: shared script files and client navigation
- Pages load the runtime and the app's components from two shared files,
  `/_tylix/assets/runtime.<hash>.js` and `app.<hash>.js`, instead of
  repeating them inline in every page. Their names change only with their
  contents, so browsers cache them for good. Every page of tylix-docs
  dropped 336 KB.
- `navigation: "client"` in `tylix.config` makes links between pages swap
  the page without a reload. The current page stays up until the next
  one's data is ready; a layout both pages use stays mounted with its
  state, and so do capabilities. Back, forward, scroll position, the title
  and hover prefetch work as expected. `navigateTo(href)` does the same
  from code. Anything that can't be swapped (another deploy, an error, a
  page with a `permissions` block, a file) loads normally.
- `navigation: { mode: "client", viewTransitions: true }` animates page
  changes with the View Transitions API (not for visitors who prefer
  reduced motion).
- `tylix:beforenavigate` (cancel it to keep the page, e.g. with unsaved
  changes) and `tylix:navigate` (for analytics) fire on `window`.
- Tylix DevTools lists client navigations: how long each page change
  took, what was prefetched, and why a link loaded the whole document.
  Components and pages that are gone leave the component tree.
- `tylix build` compresses the shared files with brotli and gzip; every
  backend sends the copy the browser accepts (the app file of a 46-page app
  goes from 697 KB to 80 KB with gzip).
- The page bundle (`.tylix/pages`) is now format 2: the manifest lists the
  shared files under `assets`. `tylix start`, the Rust and the Go backends
  serve them; Rust and Go still read format 1 bundles. Run `tylix build`
  again after upgrading.

## 2.5.0

### Fix: `isDate` accepted days that don't exist
- `isDate` (`@tylix/shared/validation`) passed `2026-02-30` and
  `2026-02-29`, because `Date.parse` rolls a day past the month's end into
  the next month. It now checks the day against the calendar, so those get
  "This field must be a valid date (YYYY-MM-DD)." The Rust backend already
  rejected them, but accepted impossible times (`T25:00`, `T09:60`); it
  now rejects those as Node does. Both are checked against the new
  `contract/validation/vectors.json` (2 998 cases).

### Fix: one badly encoded cookie made every route answer 400
- `parseCookies` (`@tylix/core`) threw on a cookie value that isn't valid
  percent-encoding (`bad=%E0%A4%A`), so every matched route answered
  `400 Bad Request` while that cookie was set. Pages still loaded, which
  hid it. Any site on a sibling subdomain can plant such a cookie. The
  value is now kept as sent, as `@tylix/auth`'s cookie reader and the Rust
  backend already did. Checked by the new `http.cookies.bad-escape` case.

### PDF and Excel: the same document every time, and workbooks from data
- `@tylix/pdf`: `info.id` fixes the document id and `info.creationDate`
  takes an ISO 8601 string as well as a `Date`, so the same description
  gives the same bytes.
- `@tylix/excel`: `renderXlsx(description)` renders a workbook described
  as plain data (`{ sheets: [{ name, columns, rows }], names }`), the twin
  of `renderPdf`. In a date, datetime or time column an ISO 8601 string
  is written as a date. New `modified` option (also dates the files inside
  the .xlsx); `created` and `modified` take ISO strings.
- `contract/documents/vectors.json`: PDFs, workbooks and CSV with the
  bytes they must render to, the reference for Go, Rust and Java document
  builders and renderers (BACKENDS.md §3, step D0). Checked by
  `npm run test:contract`.

### More backends: shared groundwork (RFC 0002, step B0)
- `tylix test` runs the app's tests with its backend's runner (Rust:
  `cargo test` on `server/`), then the Node tests in `tests/` if any.
- `tylix list:features` on a Rust app lists the binary's routes, grouped
  by resource, instead of an empty `app/Features`.
- Internals: the CLI reaches the Rust backend through a driver
  (`packages/cli/src/server/backends/`), so Go and Java plug in the same
  way; contract runners take `--only node,rust,...`; `contract/describe`
  pins what `TYLIX_DESCRIBE=1` prints and the binary's command line.

### Go backend: step G0 (RFC 0002)
- `go/`, the Go module `go.tylix.dev`. Its `auth` package
  is Tylix auth for any Go program: scrypt password hashes, the
  `AUTH_SECRET` keyring, typed HS256 tokens, refresh hashes, sealed
  values, legacy tokens, TOTP and recovery codes, all byte-compatible with
  `@tylix/auth` and the Rust crate. `ordered` reads and writes JSON the way
  JavaScript does (key order, `JSON.stringify` bytes). `backend: 'go'`
  itself comes in later steps.
- `contract/auth/vectors.json` grew from 19 to 109 cases: sealed values,
  legacy tokens, TOTP (with the RFC 6238 test vectors), base32,
  `otpauth://` URIs and recovery codes. Go and Rust pass all of them.
- CI job "Go backend": gofmt, `go vet`, staticcheck, govulncheck,
  `go test -race`, and `--verify-go` (what Go makes, the JS code accepts).

### Rust backend: TOTP and recovery codes (RFC 0002, step B1)
- `tylix_auth::mfa`: `generate_totp_secret`, `generate_totp`,
  `verify_totp` (with the last-used-step replay check), `totp_uri`,
  base32, `generate_recovery_codes` and `verify_recovery_code`, the same
  codes, URIs and hashes as `@tylix/auth`. Checked both ways against
  `contract/auth/vectors.json`.

### React, Vue, Svelte and Angular served by the Rust and Go backends (RFC 0003, steps F0-F5)
- An app with a hosted frontend and `backend: "rust"` or `backend: "go"`
  now builds and runs: `tylix build` bundles the frontend, then the
  release binary, which carries `dist/client` and the page shell inside
  it. `tylix start` runs the binary alone, with no Node process.
- The binary serves the frontend as `tylix start` does on Node, byte for
  byte: the built files (`/assets/*` cached for good, the rest for an
  hour), `index.html` for browser navigations with the channels port and
  `window.__TYLIX_SESSION__` (from the app's own `GET /api/me`, run
  in-process), the `frontend.protected` redirect to the login page, and
  error statuses shown by the app's `pages/errors` components.
- Server rendering (`frontend.ssr: true`) works there too. The binary
  starts a few Node render workers (`TYLIX_RENDER_WORKERS`, default half
  the CPUs) that load `dist/server/entry-server.js` and nothing else: no
  database, no secrets. A page's `load()` calls come back to the binary
  and run through its own routes as the visitor, so auth and permissions
  apply as for a browser call. The page arrives with its markup and data,
  as on Node. If Node is missing, a worker crashes, a render takes longer
  than `TYLIX_RENDER_TIMEOUT_MS` (2 s) or the worker loaded another build,
  the page is sent client-rendered and the reason is logged. Node and
  `dist/server` must be on the server next to the binary; `tylix start`
  tells the binary where Node and the worker are.
- `tylix build` writes `.tylix/frontend/manifest.json` next to a copy of
  `index.html`: what every backend serves the page from, with a digest of
  `dist/server` for SSR. Node's `tylix start` reads it too, in place of
  `tylix.config`.
- The typed client for a hosted frontend on Rust or Go goes to
  `app/views/api.generated.ts` (it went to `app/types/api.d.ts`).
- `tylix dev` works with a hosted frontend and a Rust or Go backend. Vite
  and the frontend host stay in Node; the session, SSR `load()` calls and
  the API go to the binary with the browser's cookies. Saving a file in
  `server/` rebuilds the binary and reloads the open tabs; a compile error
  shows in the tab, with its file and line, until it is fixed. An error
  status from a backend route outside `/api/` (`abort(403, ...)`,
  `Retry-After` on a 503) shows the app's `pages/errors` component, as
  with a Node API, and a route added to `server/` is served without
  restarting `tylix dev`.
- Fixed in `tylix dev` with any compiled backend: a backend that fails its
  first build no longer empties the typed API client.
- `create-tylix` offers every frontend with every backend:
  `npx create-tylix my-app --frontend react --backend go` (or Vue, Svelte,
  Angular; Rust or Go). The installer asks for the backend whatever the
  frontend. The frontend's files are the same as on Node; the API is
  `server/`, and `app/validators/AuthValidator` stays because the auth
  pages check their forms with it. The README and `tylix.config` say that
  server rendering needs Node next to the binary.
- Checked by `contract/frontend` (Node, Rust and Go on all four
  frameworks, client-rendered and server-rendered, and with no Node for
  the workers) and `node e2e/frontends.mjs --backend rust|go`.

### Server rendering on Rust and Go, ready for production (RFC 0003, the rest of F3)
- The binary pings its render workers every 10 s. A worker that stops
  answering (a page stuck in a loop blocks its event loop) is killed and
  replaced, and its open renders go out client-rendered. Before, a hung
  worker was only noticed through the 2 s render timeout and never
  restarted. A worker that exits after it was serving is replaced at
  once; one that can't start (no Node, a broken build) is retried every
  5 s.
- Workers are recycled after `TYLIX_RENDER_MAX_RENDERS` renders (default
  10 000) or above `TYLIX_RENDER_MAX_RSS` (such as `512M`; off by
  default). A new worker takes over at once, and the old one finishes its
  open renders first. This contains memory leaks in page code.
- `/ready` has an `ssr` check. While no worker is up it answers 200 with
  `"status": "degraded"`, because pages still work client-rendered, so a
  load balancer keeps the app in rotation.
- `/metrics` on Rust and Go (`METRICS=true`; loopback, or
  `METRICS_TOKEN` as a bearer token, as on Node) has
  `tylix_ssr_renders_total{result="ok|fallback|redirect"}`,
  `tylix_ssr_render_duration_seconds`, `tylix_ssr_workers_ready` and
  `tylix_ssr_workers_replaced_total{reason=...}`. A fallback no longer
  shows up only in the logs.
- `tylix doctor` checks SSR on a Rust or Go app: Node 22 or newer
  (`TYLIX_NODE` or `node`), the manifest matching `dist/server`, a render
  worker that starts and loads it, and a release binary pinned to the same
  build. The binary's `TYLIX_DESCRIBE=1` output has `serverBuild` for
  this (optional in `contract/describe`).
- `deploy:init` images already run the binary through `tylix start` on
  Node, so the render workers have Node there. The Dockerfile now says so
  when SSR is on.
- The render worker answers `{ ping }` with `{ pong, rss }` and says
  `ping: true` in its hello (`contract/frontend/render.md`). A binary
  doesn't ping an older worker.

### The starter's home page shows what the app is built with
- A "Built with" row under the hero: the Tylix logo, the frontend's
  (React, Vue, Svelte, Angular) and the backend's (Rust, Go). A Tylix app
  on Rust shows Tylix and Rust; React on Rust shows Tylix, React and Rust.
  The logos go to `public/logos/`. Black marks are inverted on the dark
  theme.
- Fix: the React, Vue, Svelte and Angular starters on Rust and Go said
  their API was in `app/controllers` and called it "Tylix API", and the
  footer said "Built with Tylix and React". They now point at `server/`,
  name the backend ("Go API", "Rust API") and list it in the footer
  ("Built with Tylix, Vue and Go").
- Tests: two timing-sensitive Rust tests (a render worker that stops
  answering, the database store's sweep) no longer fail on a busy
  machine.

### Rust backend catches up with Go: documents, tests, generators, deploy (RFC 0002, step B1)
- PDFs and workbooks from Rust: `tylix::documents` has builders that
  write the same descriptions as Node and Go (`Pdf::new().title(...)
  .h1(...).table(table(&rows).col(...))`, `Workbook::new().sheet(sheet(...)
  .rows(&rows))`, `items![...]` for mixed content) and a `Renderer` that
  sends them to `@tylix/cli`'s renderer worker over stdio (a small pool,
  started on first use, restarted when a worker dies). The D0 vectors
  render to the same bytes. `ctx.download(&pdf, "invoice.pdf")` answers
  with `res.download()`'s headers; `ctx.attachment(...)` makes a mail
  attachment; `ctx.documents().read_xlsx(...)` reads a workbook;
  `tylix::download(bytes, name, options)` sends any file.
- `tylix::testing::Client`: requests go to the app in-process, as a guest
  or `.as_user(id)`, on the app's real database inside a transaction that
  is rolled back when the test ends, with mail faked
  (`c.mail()`, `c.mail_to(...)`) and queued jobs readable
  (`c.dispatched("Name")`). The app is built from its folder in `test`
  mode (`.env.test`) with the `memory` store. New `Db::pin_transaction()`
  underneath (every query of a `Db` and its clones on one connection, in
  one transaction).
- The Rust starter builds its app in `fn app()`, which `main` runs and
  the new `src/tests.rs` tests: `tylix test` runs them.
- `tylix make:channel`, `make:pdf` and `make:export` write Rust in a Rust
  app (`server/src/channels.rs`, `server/src/pdfs/`,
  `server/src/exports/`) and wire them into `main.rs`. Every generator's
  output is built with `cargo check --all-targets -D warnings` in the
  tests.
- `tylix check` runs `cargo check` on `server/` in a Rust app and reports
  its errors with the `.tyx` ones (`--no-backend` skips it).
- `tylix deploy:init` (docker, fly, render, railway, pm2) knows a Rust
  backend: the build stage gets cargo and a C compiler, and only the
  release binary goes into the image.

### Go backend: step G1, the HTTP server and pages (RFC 0002)
- Package `tylix`: `tylix.New().Routes(...).Run()`, handlers as
  `func(c *tylix.Ctx) (T, error)` (`tylix.Get`, `Post`, `Put`, `Patch`,
  `Delete`), `tylix.Abort(403, "...")`, middleware (`Router.Use`,
  `Route.Use`), params, query and cookies as Node reads them, body limits,
  security headers and CSP, the same-site write check, JSON compression,
  error pages, `/health`, `/ready`, maintenance mode (`tylix off`) and
  graceful shutdown.
- Package `pages`: the page bundle, `public/`, the PWA files, and packs to
  embed in the binary (`go run go.tylix.dev/cmd/tylix-pack`).
  Go and Rust read each other's packs.
- Package `env`: `.env` files and `.tylix/config.json`, read as Node reads
  them.
- `contract/http` passes on Go from disk and from a pack: 88 of 88 cases,
  byte for byte the same as Node. CI runs it in the "Go backend" job.
- Internals: contract backends list the modules they have fixtures for, so
  `node contract/auth/run.mjs` without `--only` skips Go until G2.

### Go backend: step G2, sign-up and sessions (RFC 0002)
- `tylix.New().Auth()` serves the routes of the `AuthController` that
  `tylix make:auth` generates for Node, on the same tables, cookies and
  tokens: register, email verification, login with the shared throttle,
  refresh (rotation, the grace for parallel tabs, reuse detection),
  logout, logout-all, `/api/me` with roles and permissions, the device
  list, change password, forgot / reset password and Google / GitHub
  sign-in. `tylix.RequireAuth` guards routes of your own; `Ctx.User` is
  the signed-in user.
- Packages `db` (SQLite), `store` and `ratelimit` (Node's keys, so limits
  count across Node and Go), and the parts of `mail`, `permissions` and
  `queue` that auth needs.
- The client IP of an IPv4 visitor on a dual-stack socket reads
  `::ffff:127.0.0.1`, as in Node and Rust, so login throttles and the
  device list agree across servers.
- `contract/auth` passes on Go: 82 of 82 steps the same as Node, and
  `auth.mixed` (sign up on one server, refresh on the other, one throttle,
  a reset link mailed by Node used on Go) 33 of 33. The runner now resets
  the per-IP route limits before each backend, since every server shares
  them.

### PDF and Excel from Go (and soon Rust and Java): the renderer worker (step D1)
- `@tylix/cli` ships `renderer/documents.js`, `@tylix/pdf`, `@tylix/excel`
  and `@tylix/charts` bundled into one file with no file system access,
  and `renderer/worker.mjs`, which a backend starts with `node` and talks
  to over stdin/stdout (length-prefixed JSON frames: render a PDF or a
  workbook, read an .xlsx). No port and nothing to deploy: the worker
  starts on the first document. `scripts/bundle-renderer.mjs --check`
  keeps the bundle in step with the packages, and the D0 vectors render
  through the worker to the same bytes as Node in-process.
- Go: package `documents` (`c.Documents().PDF(ctx, doc)`, `.XLSX`,
  `.ReadXLSX`) keeps a small pool of workers, restarts one that died, and
  stops it when the request is cancelled. `tylix dev` and `tylix start`
  tell the binary where Node and the worker are (`TYLIX_NODE`,
  `TYLIX_RENDERER`).
- Fix: a damaged PNG or a damaged .xlsx made `@tylix/pdf` and
  `@tylix/excel` crash the process (an unhandled rejection inside the
  decompressor) instead of throwing. They now throw "The compressed data
  is damaged (incorrect data check)".

### Go backend: step G3, `tylix dev` and `create-tylix --backend go` (RFC 0002)
- `backend: "go"` in tylix.config. `tylix dev` builds `server/` with
  `go build`, runs it behind the dev server, rebuilds when a `.go` file is
  saved and shows compile errors on the dev error page. `tylix build`
  packs the pages into the binary (`//go:embed tylix.pack`, built with
  `CGO_ENABLED=0`), `tylix start` runs it, `tylix test` runs `go test ./...`.
- `npm create tylix -- --backend go`: the starter app with its API in Go
  (`server/main.go`, `server/routes/`: hello, posts and uploads, the
  same routes and messages as the Node starter). .tyx pages and SQLite
  for now; the other databases come with G4. Generators that would write
  Node code (`make:feature`, `make:api`, `make:job`, ...) stop with a
  hint until G6; `make:auth`, `make:mail` and `make:migration` work.
- Typed client: `tylix.PostJSON`, `PutJSON` and `PatchJSON` decode the
  body into a struct (type errors answer 422 with Node's messages), and
  `tylix routes:types` writes `app/types/api.d.ts` from each handler's
  return type and body type (`TYLIX_DESCRIBE`). `contract/describe` passes
  on Go, with a new golden file for the auth routes (Rust passes it too).
- Also new: `tylix.Invalid(field, msg)` for 422 answers, `Route.Auth()`,
  `db.Decode[T]` and `db.DecodeAll[T]` for rows, `c.Mail()`.
- Starter apps on Rust and Go get `tylix test` as their `npm test` script.

### Go backend: step G4, databases, models, validation, permissions (RFC 0002)
- MySQL, MariaDB, PostgreSQL and CockroachDB, next to SQLite (pure Go
  drivers; binaries stay `CGO_ENABLED=0`). Values read the way Node's
  drivers give them: dates as ISO text, `DECIMAL`/`BIGINT` on Postgres as
  text, JSON parsed. `create-tylix --backend go` asks for any SQL database.
- Models: embed `tylix.Model` in a struct (`table`, `fillable`,
  `softDeletes` tags) and use `tylix.Query[T](c)`, `Find`, `FindOrFail`,
  `Create`, `Update`, `Destroy`, `db.FirstOrCreate`, `UpdateOrCreate`,
  `UpdateWhere`, `BelongsTo`, `HasMany`, `Paginate`, `Latest`, `Select`,
  soft deletes with `WithTrashed`, `Restore` and `ForceDelete`.
- Transactions: `c.Transaction(func(c *tylix.Ctx) error { ... })` commits,
  or rolls back on an error or a panic; a nested call joins the outer one.
  Queries slower than `SLOW_QUERY_MS` (200 ms) are logged; `DB.OnQuery`
  sees every query.
- Validation: `go/validate` has every rule of `@tylix/shared/validation`
  and passes all 2 998 shared vectors. Typed bodies (`PostJSON`, ...)
  are checked by their struct tags before the handler runs
  (`validate:"max_length=255"`, `email`, `one_of=draft|published`,
  `confirmed`, `unique=users`, `message='...'`; a field that isn't a
  pointer is required) and answer 422 `{ errors }`. Only declared fields
  reach the handler. `c.Validate(schema)` checks any body.
- Permissions: `.Permission("posts.create")` on a route (401, then 403
  `{ error, required }`), `c.Can`, `c.CanAny`, `c.CanAll`, `c.HasRole`,
  `c.Authorize`, team checks with `c.Permissions().For(user).Team(t)`,
  and resource rules with `app.PermissionRule`.
- Sign-in with Discord, GitLab, Microsoft or a provider of your own:
  `app.OAuth(tylix.Discord(), tylix.OAuthProvider{...})`.
- Auth hooks: `RegisterFields` (more sign-up fields, stored in `users`),
  `OnRegister` (in the sign-up's transaction; an error refuses it),
  `OnLogin` and `MeFields`.
- Rust: `Ctx::can_in` and `Ctx::authorize_in` check a permission in a
  team. CockroachDB runs in CI for Rust and Go, and `contract/auth` has
  `auth.permissions` steps (default and team roles, expired grants,
  denies) that Node, Rust and Go pass on every database.

### Go backend: step G6, generators, tests, `tylix check`, deploy (RFC 0002)
- `tylix make:feature`, `make:api`, `make:service`, `make:job`,
  `make:channel`, `make:mail`, `make:pdf`, `make:export` and
  `make:permissions` write Go in a Go app, and register what they write
  (`routes.All`, `jobs.All`, `main.go`). A feature answers like the Node
  feature controller (`{ data, meta }`, `{ data }`, 422, 404), with a
  model and a validated input. What they write compiles, passes `go vet`
  and is gofmt'd. `make:controller`, `make:model`, `make:validator` and the
  other Node-only commands stop with what to do in Go.
- `go/tylixtest`: API tests in-process (`c.Get`, `c.Post`, ...,
  `tylixtest.As(userID)`), on the app's database in a transaction rolled
  back after each test, with mail faked (`c.Mail()`), queued jobs readable
  (`c.Dispatched(name)`) and a clock tests can stop
  (`tylixtest.FreezeTime`). New Go starters build the app in `newApp()`
  and have a `main_test.go`; `tylix test` runs it.
- `go/clock`: the time used for timestamps, token and session expiry,
  store TTLs, rate limits, due jobs and expiring permissions.
  `db.Begin` starts a transaction outside a callback. `App.DB`,
  `App.Mailer`, `App.Store` and `App.AccessToken` give the app's services
  outside a request. `db.Bool` reads 0/1 and true/false booleans alike
  (and is `boolean` in the typed client).
- `tylix check` runs `go vet` on `server/` in a Go app (pretty, JSON and
  GitHub annotations; `--no-backend` skips it).
- `tylix deploy:init docker`, `fly`, `render`, `railway` and `pm2` know a
  Go app: the Dockerfile adds Go to the build stage, and Render and
  Railway build from it.
- Docs: "Go backend" and "Coming from Gin, Echo or Fiber" pages.
- The typed client writes a Go pointer to `any` (or `json.RawMessage`) as
  `unknown | null`, as Rust writes `Option<Value>`. A body type that
  decodes itself (`*ordered.Object`, any `json.Unmarshaler` struct) now
  reaches the handler whole instead of with no fields.
- Fix: `tylix tinker` in a Rust or Go app started the backend twice, and
  failed, when two calls came in together (pasted or piped lines).

### Go backend: step G5, jobs, mail, cache, channels, seeders, scheduler (RFC 0002)
- Jobs: `app.Jobs(func(q *tylix.Jobs) { q.Job("SendInvoice", fn) })` and
  `c.Dispatch(name, payload, delay)`. `tylix queue:work` runs the binary's
  worker on Node's `jobs` table, next to Node and Rust workers (each
  claims only jobs it has a handler for): retries with `Tries` and
  backoff (`queue.Fixed`, `List`, `Exponential`), `Timeout`, `Failed`,
  `queue.Permanent` errors, a heartbeat, stuck jobs taken back after five
  minutes, done jobs pruned after `QUEUE_KEEP_DONE_DAYS`.
- Mail: SMTP (STARTTLS or TLS, `AUTH PLAIN`/`LOGIN`), Resend, SendGrid,
  Postmark, Mailgun and SES, with `@tylix/mail`'s settings; attachments
  and inline images, extra headers, provider tags; messages built with
  the same headers and parts as Node's; a text part from the HTML when
  there is no `.txt` view; `mailer.Fake()` for tests. `Mailer.Send` now
  returns the `*mail.Sent` result as well as the error.
- The store: Redis next to memory and database, and messages between
  processes (`Publish`/`Subscribe` on `tylix_events` or Redis pub/sub),
  with Node's keys and prefix. `go/cache` (`c.Cache()`,
  `cache.Remember`) on `cache:` keys.
- Channels: `app.Channels(...)` with `OnConnect`, `OnMessage`,
  `OnDisconnect` and `Relay`; `tylix channels:work` runs the binary's
  channel server; `c.Broadcast` reaches clients whichever backend runs it.
- Seeders (`app.Seeders`, `tylix db:seed [--class Name]`) and the
  scheduler (`app.Schedule` with `Every("5m", ...)` and
  `Daily("03:00", ...)`, `tylix schedule:work`).
- PDF and Excel builders (step D2): `documents.NewPDF()`,
  `documents.NewWorkbook()`, `Table`, `Columns`, `QR`, `Chart`, ... make
  the descriptions Node writes, key for key (every vector of
  `contract/documents` matches). `c.Download(doc, name)` answers like
  Node's `res.download`; `c.Attachment(doc, name)` attaches one to mail.
- `contract/subsystems` has a Go fixture and passes on SQLite, MySQL,
  MariaDB and PostgreSQL, with the database and Redis stores, sharing the
  queue and channels with Node. CI runs it.
- `create-tylix --backend go` starters get `jobs/`, `seeders/` and
  `schedule/`, and a welcome job like the Rust starter's.
- Fix: the Go starter's posts form showed "This field is required."
  instead of its own messages since G4; its fields now carry
  `required_message`.

## 2.4.3

### Fix: pages served through the service worker got JSON
- With `@tylix/pwa`, page loads go through the service worker, and Chrome
  sends them on with `Sec-Fetch-Dest: empty`. The server took that for an
  API call: the maintenance page (and the error pages) came back as 503
  JSON text. `Sec-Fetch-Mode: navigate` now counts as a page load too, in
  the Node server, the Rust server (contract/http case
  `http.maintenance.page-via-service-worker`), the dev status page and the
  Rust backend proxy.

## 2.4.2

### Maintenance mode follows open tabs
- A tab that is already open when you run `tylix off` now switches to the
  maintenance page: when `useApi` (`.tyx` pages) or `@tylix/client`'s `api`
  (React, Vue, Svelte, Angular) gets a 503 with `"maintenance": true`
  from its own origin, it reloads the tab (at most once every 15 seconds).
  Before, the app just showed the 503 JSON as a failed request.
- The maintenance page goes back by itself: every 5 seconds it sends a
  `HEAD` request for the page the visitor asked for, and opens it as soon
  as the answer isn't a 503, so `tylix on` brings open tabs back without
  a refresh. A line on the page says so (shown only when the script runs).
  The Rust server sends the same bytes (contract/http).

## 2.4.1

### Maintenance mode: `tylix off` and `tylix on`
- `npx tylix off` takes the site offline without a restart, and
  `npx tylix on` brings it back (aliases `down` / `up`). Pages answer
  503 with a self-contained "Down for maintenance" page; API calls answer
  503 `{"error": message, "maintenance": true}`, both `no-store`.
  `/health`, `/ready` and `/metrics` keep answering.
- Options: `--message`, `--retry <seconds>` (`Retry-After`),
  `--password` (asked for, hidden, or `--password=<pw>`) and repeatable
  `--allow <ip>`. With a password the page shows a field; the right one
  sets an `HttpOnly` cookie for 12 hours (form or JSON post to
  `/_maintenance`, 10 attempts per address every 5 minutes). A new
  `tylix off` signs everyone out.
- The state is `storage/framework/maintenance.json` (written atomically,
  password as a scrypt hash), read by each server at most once a second.
  An unreadable file keeps the site offline. Node (`tylix start`,
  `tylix dev`) and Rust (`tylix_http::App::app_dir`, `tylix::App`) answer
  byte for byte the same: new `http.maintenance.*` cases in
  contract/http. Workers (`queue:work`, `schedule:work`,
  `channels:work`) are not paused.
- `@tylix/core` exports `goOffline`, `goOnline`, `readMaintenance` and
  `createMaintenanceGate`; `new Server(router, { maintenance: baseDir })`
  turns the check on.

### Fixes
- `tylix schedule:work` (Node) now opens the app's store (`STORE_DRIVER`)
  and its plugins and observability settings, like the other workers.
  Before, `broadcast()` and the cache inside scheduled tasks used a store
  private to the scheduler, so broadcasts reached no browser and cache
  writes were invisible to the web server.

## 2.4.0

### A Rust app is Rust, apart from its migrations
`create-tylix --backend rust` wrote the API in Rust but its models,
seeders, schedule, jobs, mail classes and observers in TypeScript. Now:

- The `tylix` crate has seeders and scheduled tasks:
  `App::seeders(|s| s.seeder("DatabaseSeeder", f))` and
  `App::schedule(|s| s.every("5m", "name", f).daily("03:00", "name", f))`
  (server local time, checked every 30 s as in Node; a bad interval
  panics at startup, a failing task is logged). The binary runs them as
  `db:seed [--class Name]` and `schedule:work`, and `TYLIX_DESCRIBE=1`
  lists them.
- `tylix db:seed` runs the binary's seeders, then
  `app/seeders/DatabaseSeeder` if it exists. `tylix schedule:work` runs the
  binary's tasks when it has any, else `app/schedule`.
- New Rust apps get `server/src/jobs/` (with `SendWelcomeEmail`, which
  sign-up queues), `server/src/seeders/` and `server/src/schedule.rs`,
  wired into `main.rs`. They no longer get `app/models`, `app/seeders`,
  `app/jobs`, `app/mail`, `app/observers`, `app/traits` or
  `app/schedule.ts`. `tylix doctor` checks `server/` instead.
- In a Rust app: `make:job` writes `server/src/jobs/<name>.rs` and
  registers it (adding the jobs module to an older `main.rs`);
  `make:feature` no longer writes a TypeScript model; `make:mail` writes
  only the view; `make:auth` writes only the migrations and mail views;
  `make:permissions` skips the Node models, seeder and admin API (load
  roles with `permission:sync`); `make:model` and `make:trait` stop with
  what to do instead. `permission:assign` finds users by email without an
  `app/models/User`.

Existing Rust apps keep working unchanged: TypeScript jobs and seeders
still run next to the Rust ones. To move one over, copy the three new
folders' files from a fresh `create-tylix --backend rust` app (or run
`tylix make:job SendWelcomeEmail` and port its body), then delete
`app/models`, `app/observers`, `app/traits`, `app/mail`, `app/jobs`,
`app/seeders` and `app/schedule.ts`. Keep `database/migrations`,
`resources/mail` and `app/permissions`.

### `tylix tinker` and `tylix doctor` know about a Rust backend
In an app with `backend: 'rust'`, tinker's `routes()` showed "API routes:
(none)" and `request()` failed, because they looked only at the Node app.
Now the first `routes()` or `request()` builds and starts `server/` (as
`tylix dev` does, rebuilding when a `.rs` file changes) and lists or calls
its routes; `request(method, url, { as: userId })` signs in as that user.
`seed()` runs the binary's seeders, as `tylix db:seed` does. Tinker still
opens at once; the first call waits for cargo.

`tylix doctor` checks for cargo, and its "Rust build" line reports the
routes, jobs and seeders of the binary cargo last built (a warning if
there is none yet, a failure in production without a release build). It
no longer reports `app/models` for a Rust app.

### Clearer `create-tylix` questions
Each frontend says which API it can have (only `.tyx` pages can have the
Rust one), the hints line up in one column, the language question says
what it covers when the API is Rust, and the summary always shows the
backend.

### SQLite runs in WAL mode
Both backends now open a SQLite file with `journal_mode = WAL` and
`synchronous = NORMAL`. A write no longer waits for another process's read
to finish (the server, `queue:work` and `schedule:work` share the file),
and commits are much cheaper. The mode is stored in the file. New apps
ignore `database.sqlite-wal` and `database.sqlite-shm` in `.gitignore` (and
`deploy:init`'s `.dockerignore`); add those two lines to an existing app.
Copy a WAL database with `sqlite3 database.sqlite ".backup copy.sqlite"`,
not by copying the file alone. `new SqliteAdapter({ journalMode: null })`
keeps a file's own mode.

### Keep-alive connections outlast the load balancer's
Node closed idle keep-alive connections after 5 s. A load balancer whose
idle timeout is longer (AWS ALB and most others: 60 s) could send a
request down a connection the app had just closed, and the client got a
502. `tylix start` and `tylix dev` now keep them for 65 s
(`server.keepAliveTimeoutMs`, `KEEP_ALIVE_TIMEOUT_MS`), with the headers
timeout a second longer, as Node requires. The Rust server never closes
idle connections first, so it is unchanged.

### `like` matches regardless of case on PostgreSQL and CockroachDB
`where(column, 'like', pattern)` ignored case on SQLite, MySQL, MariaDB
and MongoDB but not on PostgreSQL or CockroachDB, in both backends (the
code said the Postgres adapter used `ILIKE`; it never did). Both backends
now send `ILIKE` there (`NOT ILIKE` for Rust's `not like`), so a search
finds the same rows on every database. Raw SQL is unchanged.

### Rust on CockroachDB: ids count 1, 2, 3
The Rust backend didn't apply the session settings Node's
`CockroachAdapter` sets on every connection, so SERIAL ids were 64-bit
`unique_rowid()` values, read back as strings. Its connections now get the
same three settings (`serial_normalization = 'sql_sequence'`,
`default_int_size = 4`, column type changes allowed).

### `count()` and `paginate()` count in the database
`QueryBuilder.count()`, and so `Model.count()` and the `total` of every
`Model.paginate()`, fetched every matching row and counted them in
JavaScript: one page of a million-row table loaded the whole table. They
now send `SELECT COUNT(*)` with the same conditions (`countDocuments` on
MongoDB). With `limit()`/`offset()` the count still matches `get()`.
New: `select('id', 'title')` (also `Model.select(...)`) fetches only those
columns, and `pluck()` uses it; `where(...).delete()` deletes the matching
rows in one statement (at least one condition is required; observers
don't run).

### Transactions belong to the code that started them
`adapter.transaction(fn)` on PostgreSQL and CockroachDB put every
statement of the process on the transaction's connection while it was
open, so a request running at the same time joined it: it could see
uncommitted rows, and a rollback undid its writes too. The transaction's
connection is now tracked per async context (`AsyncLocalStorage`): only
`fn` and what it awaits use it. SQLite, with one connection per process,
makes other queries wait until the transaction ends instead of joining
it. MySQL and MariaDB get `transaction(fn)` too, and `@tylix/orm` exports
`transaction(fn)` for the app's database. A transaction inside another
joins it, as before.

### The database store cleans up after itself
With `STORE_DRIVER=database` (the default), expired values were only
deleted when read again. A shared rate limiter writes a new key per client
per window and never reads it again, so `tylix_store` grew with every new
visitor. Expired values are now swept at most once a minute per process,
in the background, using a new index on `expires_at` (`tylix_events` gets
one on `created_at` for its pruning). Both backends create the indexes on
first use. `store.sweep()` runs it at once.

Fixed: when several workers set up the store at the same moment, the
loser's "already exists" error (on PostgreSQL, a duplicate key in
`pg_type`) broke the store in that process until it restarted. Creation
races are now ignored, and any failed setup is retried by the next call.

### Queue: stalled jobs come back, finished ones go
- A job whose worker stopped mid-run stayed `processing` for ever. Workers
  (Node and Rust) now refresh a running job's `updated_at` every 30 s, and
  put a `processing` job with no heartbeat for 5 minutes back on the
  queue. The lost run counts as an attempt, so a job that takes its worker
  down every time ends `failed` instead of looping.
- `done` jobs are deleted after `queue.keepDoneDays` (default 7, `0` keeps
  them; `QUEUE_KEEP_DONE_DAYS`), hourly by the worker or with
  `tylix queue:prune [--days N]`. Failed jobs are kept for `queue:retry`.
- New apps index `jobs` on `(status, available_at)`, so polling no longer
  reads the whole table. Existing apps: `tylix make:queue-index && tylix migrate`.
- `queue:flush` deletes in one statement.

Upgrade the Rust crate with the npm packages: a Node worker that reclaims
jobs expects every worker on the queue to send heartbeats.

## 2.3.0

### A Rust app no longer ships an unused Node API
`create-tylix --backend rust` used to write the Node starter's API too:
`app/routes/web.ts`, the Post, Upload and Auth controllers and
validators, `app/middleware`, `app/Features/Post` and `tests/api.test.ts`.
`tylix dev` never loads them when `backend: "rust"` is set (the API is
`server/`), and `npm test` ran them in-process, testing Node code instead
of the Rust routes. A Rust app now gets only `server/` for its API. It
keeps what the CLI still runs for both backends: `app/pages`,
`app/models`, `app/jobs` (the Node queue worker runs `SendWelcomeEmail`
beside Rust jobs), `app/mail`, seeders, `app/schedule` and
`database/migrations`. Its `test` script is
`cargo test --manifest-path server/Cargo.toml`, and its README shows the
Rust layout. Existing apps can delete those folders by hand.

### `make:feature`, `make:api` and `make:service` write Rust in a Rust app
With `backend: "rust"` they wrote TypeScript or JavaScript controllers,
validators and route files the app never runs. In a Rust app (crate in
`server/`, or `backend/` from 2.2.0) they now write Rust:
- `make:feature Name field:type ...` writes the migration and the
  `app/models` class as before (for `tylix migrate`, tinker, seeders and
  Node jobs), plus `server/src/routes/<name>.rs`: CRUD on the table with
  `#[derive(Model)]`, input checked by `#[derive(Validate)]`, and the same
  answers as the Node feature controller (`{ data, meta }` lists,
  `{ data }` rows, 422 `{ errors }`, 404). `--public` / `--public=index,show`
  and `--dashboard` work as before. Nullable fields are optional in the
  input, `email` fields are checked, and booleans read correctly from
  SQLite and MySQL (stored as 0/1).
- `make:api name [--method] [--path] [--public]` writes one Rust route,
  with its path params and body.
- `make:service Name` writes `server/src/services/<name>.rs`.
Each new module is added to `server/src/routes/mod.rs` (or `main.rs` for
services). A route already registered on the same method and path is
refused, because it would stop the binary at startup.
`make:controller`, `make:validator`, `make:observer`, `field:add`,
`field:remove` and `remove:feature` stop in a Rust app and say what to do
instead. Node apps are unchanged.

### 34 new icons in `tylix-icons` (571 in all)
For every frontend (`.tyx`, React, Vue, Svelte, Angular): ArrowsUpDown,
Atom, BellDot, Bitcoin, ChartCandlestick, CloudDrizzle, CloudSun,
Dumbbell, Flower, Forward, Hammer, ListPlus, Luggage, MailCheck,
MailPlus, Naira, PackageOpen, PictureInPicture, Pizza, ReplyAll, Rupee,
School, Shirt, Siren, Sofa, SolarPanel, StarHalf, Subscript,
Superscript, Tractor, TrafficCone, Wheat, Wine and Yen.

### The `tylix dev` banner shows the Rust backend
For a Rust app the banner listed no API routes at all (Rust routes were
recorded but no group printed them) and showed Node's ORM and Features
rows. It now shows `Backend  Rust (server/)` and lists the binary's
routes under API (Rust) and Auth. The create-tylix success screen names
`server/src/routes/` and says the first `dev` compiles the crate.

## 2.2.1

### The Rust crate moves from `backend/` to `server/`
`create-tylix --backend rust` now writes the app's Cargo crate to
`server/` (and ignores `server/target/`). `tylix dev`, `build`, `start`,
`routes:types`, `queue:work` and `channels:work` look for
`server/Cargo.toml` first and fall back to `backend/Cargo.toml`, so apps
made with 2.2.0 keep working unchanged. To move one over, rename the
folder and change `backend/target/` to `server/target/` in `.gitignore`.
The `backend: "rust"` setting in `tylix.config` is unchanged.

### Fixes
- A Rust queue or channels worker reads `.env` to decide whether it runs
  in production. Started by supervisor or systemd without `NODE_ENV`, a
  worker with `APP_ENV=production` (or `NODE_ENV=production`) in `.env`
  now runs the release binary instead of compiling a debug build.

## 2.2.0

### The Rust backend: `backend: 'rust'` (RFC 0001, steps R2-R5)
An app can now run its API in Rust: `create-tylix my-app --backend rust`
writes `backend/` (a Cargo crate on the new `tylix` crate) and sets
`backend: "rust"` in `tylix.config`. Pages, migrations, the database, the
auth tables and cookies, and the CLI stay the same.
- The installer asks for the backend (Node.js or Rust) when the frontend
  is Tylix, and `--backend rust` now takes any SQL database: SQLite,
  PostgreSQL, MySQL, MariaDB or CockroachDB (MongoDB stays Node only).
- `tylix dev` builds `backend/` with cargo, runs it next to the page server
  and proxies the API to it. Saving a `.rs` file rebuilds and restarts it
  and reloads the browser; a compile error is printed and returned by API
  calls (`502`) until it is fixed.
- `tylix build` compiles the pages, then `cargo build --release`, which
  embeds the pages and `public/` in the binary. `tylix start` runs it.
- The typed client (`app/types/api.d.ts`) includes the Rust routes with
  their types: an `AuthUser` argument marks a route as signed-in only, a
  `Body<T>`/`Json<T>` argument is its body, a `Json<T>` return its response,
  and `#[derive(Api)]` describes `T` in TypeScript (following serde's
  renames). `tylix routes:types` works for Rust apps too.
- The built-in auth routes (register, verify-email, login, refresh, logout,
  logout-all, me, sessions, change-password) use the same tables, tokens,
  cookies and rate-limit counters as the Node AuthController: a session
  started on a Node server refreshes on a Rust one, and the other way round.
- Proven by `contract/http/run.mjs` (77 cases: the Rust server's responses
  equal Node's byte for byte), `contract/auth/run.mjs` (56 steps equal on
  both, plus 26 steps using both servers on one database) and
  `e2e/rust-backend.mjs` (the starter on Rust in dev and production).
- The rest of the AuthController runs in Rust too: forgot and reset
  password, resend verification, social sign-in (Google, GitHub; a sign-in
  started on one backend can finish on the other), roles and permissions
  (`access` on `/api/me`), the breached-password check and legacy two-part
  tokens. `contract/auth/run.mjs` now has 82 steps plus 33 cross-backend
  ones, and `--db mysql|mariadb|postgres|all` runs it on those databases.
- MySQL, MariaDB and PostgreSQL, besides SQLite.
- `#[derive(Model)]` (`find`, `query`, `create`/`update` with fillable
  columns, soft deletes, `belongs_to`/`has_many`), `#[derive(Validate)]`
  with `Valid<T>` (the same rules, messages and `422 { errors }` as Node),
  and `.auth()` / `.permission("posts.create")` on a route,
  `ctx.can()` / `ctx.authorize()` in a handler.
- Mail, queue, cache and channels (step R5), on the tables and store Node
  uses: `ctx.mail()` with the same transports, views and `mail_logs`;
  `queue::dispatch` and `App::jobs()`; `ctx.cache()`; `ctx.broadcast()` and
  `App::channels()`. `tylix queue:work` runs the Rust jobs in the binary
  and the jobs in `app/jobs` in Node, each claiming only its own, and
  `tylix channels:work` runs the binary's channel server when the app has
  Rust channels. Proven by `contract/subsystems/run.mjs` (32 steps, both
  backends on one database and store; `--db all --store all` covers MySQL,
  MariaDB, Postgres and Redis).
- The binary reads `tylix.config`: `tylix dev` and `tylix build` write what
  it sets (never secrets) to `.tylix/config.json`, which the release build
  embeds; `.env` and the environment still win.
- A Rust compile error in `tylix dev` now shows on every page in the dev
  error page, with the file, line and code, and goes away when a save
  fixes it.
- Still Node only: hosted frontends (React/Vue/Svelte/Angular) and resource
  rules written in JavaScript. The crates are not on crates.io yet; the
  scaffold depends on them by git.
- `tylix db:seed`, `tylix permission:*` and the `queue:*` commands close
  the database when done, so a MySQL or PostgreSQL pool no longer keeps
  them running.
- SQLite connections from Node wait up to 5 s for another process's write
  (`busyTimeoutMs`) instead of failing at once with "database is locked",
  so a server and a queue worker (Node or Rust) can share one file.
- `tylix build` also writes the PWA manifest, service worker and offline
  page into `.tylix/pages/_pwa`, so a server without Node can serve them.
- `POST` (or any write) to a `public/` file path is now a `404`, like any
  unknown route, instead of serving the file.
- The HTTP conformance runner sent `Content-Length` together with
  `Transfer-Encoding: chunked`; it no longer does.

### Precompiled pages: `tylix build` writes `.tylix/pages`
`tylix build` now compiles every native page, `_not-found` page and error
page into `.tylix/pages`: each page's finished HTML with a slot for its
props, and a `manifest.json` of routes. `tylix start` serves those files and
only writes each request's route params into the page. On a 123-page app a
page takes ~5 ms instead of ~100 ms, with byte-for-byte the same response.
The Rust backend will serve the same bundle (RFC 0001, step R1; format in
`contract/pages/README.md`).
- `tylix start` uses the bundle only while it matches the app: if a page,
  component, layout, `app/useApi` helper, the shell, the lockfile, the
  stylesheets or a setting changed after the build, it prints what changed
  and compiles pages on their first request, as before. Run `tylix build`
  before `tylix start`; the banner says which one it is doing.
- A page that fails to compile fails `tylix build` and leaves the previous
  bundle in place.
- Add `.tylix/` to `.gitignore` (new apps have it; the folder also carries
  its own `.gitignore`). `tylix deploy:init docker` leaves it out of the
  image context.
- Pages, `_not-found` pages and error pages are now discovered in name
  order. When two routes with the same number of `:params` both matched a
  URL, the winner used to depend on the file system's directory order.
- The server reads `app/head.html`, `app/index.html`, `app/loading.tyx` and
  `app/capabilities` from the app folder rather than the working directory.

### Faster `tylix dev`
Measured on a 123-page app (Tylix Flux): ready in 1.5 s instead of 4.2 s, a
page you already opened in ~30 ms instead of ~0.7 s, a page opened for the
first time in ~0.2 s instead of ~0.8 s, and a saved page reloads with its new
Tailwind classes in ~0.3 s instead of 3+ s.
- Tailwind runs once in `--watch` mode for the whole session and rebuilds
  only what a save changed. The server no longer waits for a full build
  before it listens (an existing `public/tailwind.css` is served meanwhile),
  and a rebuild that lands after a reload swaps the stylesheet in place.
- Pages are type-checked on a worker thread instead of inside the request,
  and each result is cached until the page or `app/useApi` changes. A page
  with type errors still shows the error page: it renders, the check finds
  the errors, and the browser reloads into them.
- Rendered pages and the compiled components they share are cached until
  the next save under `app/`.
- The CLI loads only the command it runs, the ORM only the database driver
  in use, and the compiler loads TypeScript only when it checks something.
  `app/useApi` helpers are transpiled once and cached in
  `node_modules/.cache/tylix`.
- `app/types/api.d.ts`, which the server rewrites when routes change, no
  longer restarts it (no `.d.ts` file does: they never run). Adding a route
  used to restart the server twice.

### Error pages: `app/pages/errors/<status>.tyx`
- Add `app/pages/errors/404.tyx`, `403.tyx`, `501.tyx`, `503.tyx`, ... and
  browsers get that page for that status. `errors/4xx.tyx` and
  `errors/5xx.tyx` cover every status without a page of its own. The page
  receives `status`, `code`, `title`, `message`, `requestId` and `path` as
  props. Files in `errors/` named this way are never routes.
- Used for unknown URLs (after any matching `_not-found.tyx`), `abort()`,
  and crashes in production. With `APP_DEBUG=true`, crashes keep the debug
  page. If an error page itself fails in production, the built-in page is
  sent instead.
- `tylix make:error-page [status ...]` writes them (no status: `4xx` and
  `5xx`). New projects get `errors/4xx.tyx` and `errors/5xx.tyx`. In a
  React, Vue, Svelte or Angular app it copies the app's own `4xx` / `5xx`
  page as the new status's page.
- React, Vue, Svelte and Angular apps get the same: an error status on a
  browser navigation sends the app's own `index.html` (server-rendered when
  SSR is on) with the error embedded, at the error's status, and the app
  shows `app/views/pages/errors/<status>` or `4xx` / `5xx` (`.jsx`/`.tsx`,
  `.vue`, `.svelte`, Angular `.ts` with the component as default export).
  New: `httpError()`, `pickErrorPage()` and `notFoundError()` in
  `@tylix/client`; `useHttpError()` in `@tylix/react`, `@tylix/vue` and
  `@tylix/svelte`; `injectHttpError()` in `@tylix/angular`. SSR entries
  receive `error` in `render()` and pass it to `renderWithData`. New
  starters ship `pages/errors/4xx` and `5xx` and show them from the
  layout; leaving the page with the app's router clears the error. Apps
  without an `app/views/pages/errors/` folder keep the built-in page, so
  existing apps behave as before until they add one.
- `abort(status, message?, { headers, expose })` and `HttpError` in
  `@tylix/core`: stop a request with a status. API calls get
  `{ "error": message }`, browsers get the error page. 4xx messages are
  shown; 5xx messages only with `expose: true`. 4xx aborts are not logged
  as failures.

### Fixes
- Pages link `public/tailwind.css` and `public/styles.css` with `?v=<hash of
  the file>`. After a deploy that changed the CSS, visitors could get the new
  page with the old stylesheet (unstyled markup) for hours: the URL never
  changed, so the browser cache, a CDN, or the PWA service worker (which
  serves top-level `public/` files cache first) kept the old copy. A changed
  file now has a new URL. The service worker precaches the versioned URLs.
- `tylix tinker`: `routes()` and `pages()` keep the folder of nested pages.
  `docs/[slug].tyx` is listed as `/docs/:slug` (it was `/:slug`), and files in
  `app/pages/components` are no longer shown as page routes.
- `tylix tinker`: `models()` works at the prompt. It threw `ERR_INVALID_THIS`
  reading Node's `crypto` global.
- `tylix tinker --eval`: `models()`, `reload()` and `mail()` work (they threw
  `Cannot access 'replServer' before initialization`), and the mailer
  functions `mail()` loads can be called on the following lines.

## 2.1.1

### create-tylix: a loading indicator on every page
- React, Vue, Svelte and Angular starters get a `PageLoading` component
  (`components/PageLoading.jsx`, `.vue`, `.svelte`, `components/page-loading.ts`):
  the Tylix mark lit stroke by stroke, in light and dark. It fades in after
  150ms, so quick loads never flash it.
- Every page that waits on data (posts, a post, the dashboard's posts, the
  dev mail log) shows it instead of a line of "Loading…" text, and so does
  the session check before a guarded page. `label` adds a caption and
  `compact` sizes it for one section of a page.
- `tylix-ui.css` adds `.tx-loader-label` and `.tx-loader-sm` for your own
  loaders.

### create-tylix: image uploads work out of the box
- New projects set `MAX_BODY_BYTES=4194304` (4 MB) in `.env`. Images up to
  2 MB are sent to `POST /api/uploads` as base64, about a third bigger, so
  the framework's 1 MB default refused most photos.
- The starters' upload forms say what to change when the server answers 413.
  Existing apps: raise `MAX_BODY_BYTES` in `.env` to at least 3 MB.

### Logos
- New `@tylix/excel` and `@tylix/pdf` logos.

## 2.1.0

### Roles and permissions: `@tylix/permissions`
- A new package for any JavaScript app, inspired by spatie/laravel-permission:
  roles, permissions and direct grants, plus built-in wildcards
  (`posts.*`, `posts.edit,delete`, `*`), role inheritance, explicit denies
  (`!posts.delete`, `deny()`) that beat any allow, teams on every
  assignment, grants that expire, default roles for every signed-in user,
  resource rules (`can(user, 'posts.update', post)`), a declarative
  `sync()`, and a shared-cache option for several processes.
- Stores: memory, the Tylix ORM (six tables, `createPermissionTables`), or
  your own (eight methods).
- `user.access` snapshots checked synchronously in the browser with the
  server's matching, with helpers for React (`<Can>`, `useCan`), Vue
  (`v-can`, `$can`, `useCan`), Svelte (`abilityStore`, `use:can`) and
  Angular (`injectCan`, `permissionGuard`).
- HTTP guards: `permissions.middleware()` for Tylix, Express and Connect,
  `guard()` around a handler, `guardRequest()` for web `Request` frameworks.
- `tylix make:permissions` writes the instance and starting roles, `Role`
  and `Permission` models, the migration, a seeder, an admin API and, for
  `.tyx` apps, an admin page at `/admin/access` with modals to create
  roles and permissions and give users roles. Changes that would remove
  your own access are refused and rolled back.
- `tylix permission:create-role`, `permission:create-permission`,
  `permission:assign`, `permission:revoke`, `permission:show` (a role ×
  permission matrix) and `permission:sync`.
- With `app/permissions`, `GET /api/me` and the SSR session carry
  `user.access`; `.tyx` templates get `can()`, `cannot()`, `canAny()` and
  `hasRole()`, and a page's `permissions` block is enforced (login for
  guests, a 403 panel for others). `tylix dev` marks guarded routes with 🔑.

### Progressive web apps: `@tylix/pwa`
- `pwa` in `tylix.config` (or `tylix make:pwa`) makes any Tylix app
  installable and usable offline, for `.tyx` pages and React, Vue, Svelte
  and Angular alike: Tylix serves `/manifest.webmanifest` and a generated
  `/sw.js`, and adds the tags to every page.
- The worker precaches `public/` and the built bundle, never caches pages
  by default (they can hold a signed-in user's data), never touches the
  API, and serves an offline page. Each deploy is a new version that open
  pages offer to switch to. In development it removes itself.
- Install and update prompts: a `Pwa` capability and `PwaPrompt` component
  for `.tyx` apps, generated components for React, Vue, Svelte and
  Angular, and `usePwa()` / `injectPwa()` / a Svelte store.
- Usable without Tylix: `manifest()`, `serviceWorker()`, `headTags()`.

### create-tylix: authentication in every app
- The installer no longer asks about authentication: every app is the full
  Starter App with login, registration, Google/GitHub sign-in, email
  verification, password reset, the dashboard and posts.
- It asks instead whether to make an installable app (PWA); `--pwa` does
  the same without the prompt.
- **None** is gone from the database choices (authentication needs one);
  `--database none` is refused with a message saying why. `--auth` still
  parses so existing scripts run, and `--auth no` is ignored with a note.

### Loading screen
- Pages the browser renders (every `.tyx` page, and React, Vue, Svelte or
  Angular pages that aren't server-rendered) show a loading screen until
  they first render: the Tylix mark lit stroke by stroke over a progress
  track, in the app's theme colours, light and dark. It only appears after
  150ms, and `loadingScreen: false` in `tylix.config` turns it off.
- `.tx-loader` in tylix-ui.css: the same mark as an in-page loader, used by
  the starter apps while a guarded page waits for the session (React and
  Svelte's `PageLoading`, and now Vue and Angular's first navigation too).

### Fixes
- Angular: server rendering failed with `NG0201: No provider found for
  PlatformDestroyListeners` in apps installed from npm. `@tylix/angular`
  was loaded by Node with its own copy of `@angular/core`; it is now
  bundled into the server build with Angular itself.
- Native components' `style` sections were dropped; they now reach the page.
- `public/*.html` files are served as HTML (they were downloads).
- `%tylix.head%` inside an HTML comment in `app/index.html` no longer gets
  a second copy of the head.

### Logos
- `@tylix/auth`, `@tylix/excel` and `@tylix/pdf` have logos in their READMEs.

## 2.0.0

Tylix 2 is stable. Apps made with 1.x keep running: see
[Upgrading from 1.x](README.md#upgrading-from-1x) for the few things to
check (the new `app/views` folder name, log files in `storage/logs`, and
the one migration job delays need).

### MariaDB and CockroachDB
- `DATABASE_DRIVER=mariadb` (MySQL protocol, through `mysql2`) and
  `DATABASE_DRIVER=cockroach` (PostgreSQL protocol, through `pg`), in
  `create-tylix` (`--database mariadb|cockroach`), `.env` defaults, error
  pages and banners. On CockroachDB, `SERIAL` ids count 1, 2, 3 and come
  back as numbers, as on PostgreSQL.
- PostgreSQL and CockroachDB read `DATABASE_URL` and `DATABASE_SSL`.
- Every adapter has a `dialect`; SQLite and PostgreSQL have `transaction(fn)`.

### Migrations: indexes, foreign keys, and changes that work
- The schema builder moved to `@tylix/orm` (`createSchema(adapter)`) and
  now has `notNullable()`, `default()`, `useCurrent()`, `index()`,
  `unique()`, `table.index([...])`, foreign keys (`foreignId().constrained()`,
  `foreign().references().on()`, `onDelete`), `change()`, `renameColumn`,
  `dropIndex`, `dropUnique`, `dropForeign`, `renameTable`, `hasTable`,
  `hasColumn`, and the column types `bigIncrements`, `bigInteger`,
  `decimal`, `enum`, `uuid`, `time`, `char`, `binary`. Laravel's names
  (`schema.create`, `schema.table`, `dropIfExists`) work too.
- Unique columns get named unique indexes. Before, adding a unique column
  with `field:add` failed on SQLite ("Cannot add a UNIQUE column").
- SQLite rebuilds the table for `change()` and foreign-key changes,
  keeping its rows and indexes.
- Tested against PostgreSQL 17, CockroachDB 24.3, MySQL 8.4, MariaDB 11.4,
  SQLite and MongoDB (`TYLIX_TEST_DATABASES` runs the server tests).
- `tylix migrate:status`, `migrate:rollback [--step=N]`, `migrate:reset`,
  `migrate:refresh [--seed]` and `migrate:fresh [--seed]`; migrations are
  recorded in batches (older tables are upgraded in place). The commands
  that undo or drop work need `--force` in production.
- SQLite and PostgreSQL run each migration in a transaction.
- `make:migration` reads the name: `create_x_table`,
  `add_y_to_x_table`, `remove_y_from_x_table`, `--table=`, `--create=`.
- Field modifiers for `make:feature`, `field:add` and `make:migration`:
  `unique`, `index`, `required`, `nullable`, `default=<value>`. `belongsTo`
  foreign keys are indexed.

### create-tylix
- The last step says what to do: **Create project** (Enter) or **Cancel**,
  with the keys shown.
- The Blank template is gone: every project is the Starter App.
  `--template blank` still runs and creates the Starter App, with a note.

### Typed API client generated from the routes
- `tylix routes:types` (and `tylix dev`, on start) writes a client from
  the routes the app registers: `app/views/api.generated.ts` for hosted
  frontends, `app/types/api.d.ts` for native pages. Routes are named
  `posts.index`, `posts.show`, `auth.refresh`, `login`. Feature routes are
  typed from their fields and auth routes from their bodies. `--check`
  fails when the client is stale. `typedRoutes: false` turns the dev
  write off.
- `@tylix/client` exports `createRouteClient` and `buildPath`.

### Job retries with backoff
- Jobs take `tries`, `backoff` (seconds, a list, `'exponential'` or a
  function), `maxBackoff`, `timeout` and a `failed()` hook, and `handle`
  gets `{ id, attempt, tries }`. `queue` in `tylix.config` and
  `QUEUE_TRIES` / `QUEUE_BACKOFF` / `QUEUE_TIMEOUT` set the defaults.
- `dispatch(name, payload, { delay })`, plus `PermanentJobError`.
- `tylix queue:failed`, `queue:retry <id|all>`, `queue:flush`.
- New apps get an `available_at` column on `jobs`. Existing apps run
  `tylix make:queue-retries && tylix migrate`; until then retries happen
  without a delay.

### Logging, as in Laravel
- `Log` from `@tylix/core`: the eight RFC 5424 levels, `Log.channel()`,
  `Log.stack()`, `Log.build()`, `Log.withContext()`, `Log.extend()`.
- Channels in `logging` in `tylix.config`: `stack`, `single`, `daily`
  (rotated, `days` kept), `console`, `stderr`, `null`, `custom`, each with
  its own minimum `level`. `LOG_CHANNEL`, `LOG_STACK` (default
  `console,daily`) and `LOG_DAILY_DAYS`.
- File lines are written as `[date] env.LEVEL: message {context} {extra}`,
  with the stack trace of any error. Files go in `storage/logs/`.
- `tylix log:tail [channel] [--level=] [--lines=] [--no-follow]` and
  `tylix log:clear`.
- A channel that fails is reported once and never breaks a request.

### Static site generation
- `tylix export` writes `dist/static`: every page without parameters, the
  pages they link to, `export.paths`, and their assets, `public/`
  and a `404.html`. `export.exclude`, `export.crawl`, `--out`.

### Plugin system
- `plugins` in `tylix.config` (objects, packages, files, `[file, options]`)
  and `app/plugins/*`. Hooks: `config`, `register` (middleware, readiness
  checks), `routes`, `boot` and `close`. Plugins can also add
  `logDrivers`, `commands` (run as `tylix <command>`) and `deployAdapters`.
- `tylix plugins` lists them, and `definePlugin` gives them types.

### Deployment adapters
- `tylix deploy:init <adapter>` writes the files for `docker`, `fly`,
  `render`, `railway` or `pm2` (servers), or for `netlify`, `vercel`,
  `github-pages` or `cloudflare-pages` (static export). Plugins can add
  more.

### `app/frontend` is now `app/views`
- New React, Vue, Svelte and Angular apps keep their source in
  `app/views`. Existing apps need no change: when only `app/frontend`
  exists, every command uses it.

## 1.5.0

### Social sign-in in every starter
- **Continue with Google / GitHub** on the login and register pages of all
  five frontends (Tylix, React, Vue, Svelte, Angular), through a new
  `OAuthButtons` component. Add `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`
  and `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` to `.env`; the callback
  URLs to register are written next to them.
- `make:auth` adds `oauthStart`, `oauthCallback` and `oauthProviders` to
  `AuthController`, an `OAuthAccount` model and a `create_oauth_accounts_table`
  migration. The server registers `GET /api/auth/oauth/:provider`,
  `GET /api/auth/oauth/:provider/callback` and `GET /api/auth/providers`.
- Built on `createOAuth` (PKCE, sealed state cookie, same-site return
  paths). Accounts are matched by provider id first, then by email only
  when the provider has verified it. Linking to an unverified local
  account resets its password and ends its sessions, so an account opened
  in someone else's name can't be kept. Failures return to
  `/login?error=<code>` with a fixed message, never URL text.

### New look for the starters and the CLI
- New Tylix logo (`logo-mark.svg`, `favicon.svg`, a real multi-size
  `favicon.ico`) in every navbar, footer and status page.
- A design system, `tylix-ui.css`: colour tokens for light and dark
  (`bg-panel`, `text-muted`, `border-line`, `text-brand`, ...) and
  components (`tx-btn`, `tx-input`, `tx-panel`, `tx-glow`, `tx-alert`,
  `tx-auth`, `tx-console`, ...). It ships with Tailwind and plain-CSS
  projects alike, between Tailwind's base and utilities.
- Every starter page is restyled on it: graphite panels, a glowing frame,
  status lights and a console hero, in light and dark.
- `create-tylix` and `tylix dev` print the new logo in the brand blue
  (true colour, with 256-colour and no-colour fallbacks).
- Branded verification and password-reset emails, and the server's status
  pages use the Tylix palette.

### @tylix/auth: works with any framework, hardened
- **Any framework.** A new `createAuth()` engine is built on Web Crypto and
  Web `Request`/`Response`, so it runs on Node, Bun, Deno, Workers and the
  edge. Adapters: `@tylix/auth/next`, `/nuxt` (h3), `/sveltekit`, `/hono`,
  `/express`, `/fastify`, `/koa` and `/web` (Remix, Astro, SolidStart,
  Bun, Deno). There is also a browser client at `/client`.
- **Sessions.** Access tokens are short-lived JWTs. Refresh tokens rotate
  on every use and are stored as HMACs. Replaying an old refresh token
  ends the session (theft detection), with a grace period for parallel
  tabs. Sessions have idle and absolute timeouts, a device list, single
  and all-device revocation, and "remember me". Signing in always ends
  the browser's previous session (no session fixation).
- **Storage adapters:** SQL (`pg`, `mysql2`, SQLite, with a real
  compare-and-swap), Prisma, any key-value store (Redis, Upstash, KV),
  Tylix models, and memory.
- **Tokens.** HS256 JWTs with the algorithm pinned, per-purpose
  HKDF-derived keys, mandatory expiry, canonical base64url decoding, and
  key rotation through key ids. AES-GCM sealing (`createSealer`) covers
  secrets at rest and in cookies.
- **Security checks.** Fetch-Metadata/Origin CSRF checks (sibling
  subdomains are untrusted by default), `__Host-`/`__Secure-` cookie
  prefixes, and a safe-redirect helper.
- **Passwords.** `needsRehash()`, NFC normalization, a 1 KiB input cap,
  and dummy scrypt work for unknown accounts. `checkPasswordStrength()`
  rejects common and contextual passwords and can check Have I Been
  Pwned (k-anonymity).
- **Limits and 2FA.** `createLoginThrottle()` limits per account+IP, per
  account and per IP, so nobody can lock out a victim. TOTP (RFC 6238)
  comes with replay protection and hashed recovery codes.
- **OAuth** with PKCE, encrypted state cookies and verified-email
  semantics. Presets: GitHub, Google, Discord, GitLab, Microsoft.

### Security fixes (Tylix auth flow)
- Email-verification links were valid login tokens for 24 hours. They had
  the same signature as access tokens, and `requireAuth` ignored the
  `purpose` claim. Purpose tokens and never-expiring tokens are now
  refused.
- Logout never revoked the refresh token. The cookie was scoped to
  `/api/auth/refresh`, so `/api/auth/logout` never received it. It is now
  scoped to `/api/auth`.
- Refresh tokens were not rotated, so a stolen one stayed valid for 30
  days.
- Logout, password resets and the new "sign out everywhere" now end
  access immediately: `requireAuth` checks that the token's session still
  exists. Before, access tokens stayed valid until they expired, which in
  scaffolded apps meant up to 7 days.
- The access-token default is now 15 minutes (capped at an hour) instead
  of 7 days.
- Refresh and reset lookups loaded the whole table on every request. They
  are now indexed lookups.
- Login response time revealed which emails were registered. Unknown
  accounts now do the same scrypt work, and forgot-password no longer
  waits on the database for real accounts.
- The login limiter was per-process and keyed by email only. It is now
  shared across workers and keyed per account+IP, per account and per IP.
- Older reset links stayed valid after a new one was issued, and single
  use could be raced. Issuing a link now retires older ones, and claiming
  one is atomic.
- Legacy password hashes were never upgraded. They are now rehashed at
  login.
- The legacy `verifyToken` accepted extra token segments, non-canonical
  signatures and non-object payloads. It now refuses them.

### Tylix apps
- New routes: `POST /api/auth/change-password` (ends other sessions),
  `GET /api/auth/sessions`, `DELETE /api/auth/sessions/:id`,
  `POST /api/auth/logout-all` and `POST /api/auth/resend-verification`.
- `make:auth` writes an `AuthSession` model and a `create_auth_sessions_table`
  migration (it no longer writes `RefreshToken`).
- New passwords are checked for strength. `auth.checkBreachedPasswords`
  (or `AUTH_CHECK_BREACHED_PASSWORDS=true`) also checks breaches.
- **Upgrading:** run `tylix make:auth`, then `tylix migrate`. Everyone
  signs in once more. `AUTH_SECRET` must be at least 32 characters in
  production.

## 1.4.0

### @tylix/pdf (new)
- `createPdf(definition)` builds PDFs from plain objects in Node, Deno,
  Bun, edge runtimes and browsers. It has no dependencies and uses the
  platform's CompressionStream.
- **Layout:** text wraps and flows across pages. Headings keep with the
  next block, and widow and orphan control stops single lines being left
  alone at the top or bottom of a page. Boxes (padding, background,
  border, radius), columns, lists (bullets, check marks, numbers,
  letters, roman numerals), rules, spacers, page breaks, landscape
  sections and absolutely placed nodes are supported.
- **Tables:** built from objects with `columns` (`key`, nested paths,
  `value()`), with formats (currency, number, percent, date…) and column
  widths that are fixed, percentages, flexible or sized to content.
  colSpan, zebra rows, grid / horizontal / outer borders, rounded
  frames, footers and totals. Headers repeat on every page, and rows
  taller than a page are split.
- **Graphics:** JPEG (with EXIF rotation) and PNG (alpha, palettes,
  interlacing); SVG with gradients, opacity, text and `<style>` rules;
  `@tylix/charts` drawn as vectors; QR codes (all versions and EC
  levels); barcodes (Code 128, EAN-13, UPC-A, EAN-8, Code 39); a canvas
  painter for custom drawing.
- **Fonts:** the built-in Helvetica, Times and Courier (kerned), plus
  TrueType / OpenType embedding with subsetting, ToUnicode maps and
  fallback fonts for CJK and other scripts.
- **Navigation and pages:** headers and footers with `{page}` /
  `{pages}`, backgrounds and watermarks, bookmarks from headings, a
  clickable table of contents with page numbers, and internal and
  external links.
- **HTML:** `{ html }` converts headings, inline formatting, lists,
  tables, images, blockquotes, `pre` and inline styles.
- **Output:** `toBuffer`, `save`, `send(res)`, `toResponse` (fetch),
  `toBlob`, `download`, `open` and `toDataUrl`.

### @tylix/excel (new)
- **One-liners:** `toXlsx(rows)` and `fromXlsx(file)`. The output has a
  styled, frozen header with filters and columns fitted to the content.
- **Workbooks:** `createWorkbook()` with sheets from `columns` and `rows`.
  Named formats (`currency`, `percent`, `date`…) or Excel format codes;
  totals rows; formulas; rich text; hyperlinks; merges; freeze panes;
  Excel tables; dropdowns and other data validation; conditional
  formatting (rules, expressions, duplicates, top N, data bars, color
  scales); images; print setup; named ranges.
- **Reading:** `readWorkbook()` reads `.xlsx` and `.csv`: typed values,
  dates from number formats, formulas with cached results, merges,
  widths and frozen panes.
- **CSV:** `parseCsv` / `toCsv` follow RFC 4180, detect the delimiter,
  handle byte-order marks and neutralize formula injection by default.
- **Speed:** 100,000 rows × 6 columns write in about 2.5 s and read in
  under 2 s.

### Tylix integration
- `res.download(data, filename, { inline })` sends bytes, strings, or
  any document with `toBuffer()` (PDFs, workbooks), with the content
  type taken from the file name.
- `@tylix/mail` attachments accept PDF documents and workbooks directly:
  `{ filename: 'invoice.pdf', content: invoicePdf(invoice) }`.
- `tylix make:pdf <Name>` and `tylix make:export <Name>` generators.
- `.tyx` pages can import both packages in the browser from
  `/_tylix/pdf/` and `/_tylix/excel/`.

## 1.3.0

### @tylix/mail: usable in any Node app
- `createMailer({ transport, from, views })` works without Tylix.
  `@tylix/orm` is now an optional peer and `@tylix/generator` is no longer
  a dependency. Existing `Mail.send()`, Mailables and the mail log are
  unchanged.
- Transports: SMTP (now with AUTH PLAIN and an opt-in `requireTLS`),
  Resend, SendGrid, Postmark, Mailgun (US/EU), Amazon SES (SigV4 signing,
  no SDK), log and memory. In Tylix apps, `MAIL_DRIVER` picks one, with
  `MAIL_API_KEY`, `MAIL_DOMAIN` and `MAIL_REGION` in the starter `.env`.
- Messages take cc, bcc (envelope only), replyTo, a per-message from,
  display names, attachments (from disk or memory), inline images (cid),
  custom headers and provider tags. Header injection is refused before
  anything is sent.
- Templates escape values by default. They support `{{{ raw }}}`,
  dotted paths, `{{#if}}` / `{{#each}}` and an optional `.txt` text part,
  or you can bring your own renderer.
- `Mail.fake()` / `createFakeTransport()` with `assertSent`,
  `assertNotSent`, `assertNothingSent` and `assertSentCount`, plus
  `preview()` for the full `.eml` text. The package now has a test suite
  (29 tests, including a real SMTP conversation).

### Native .tyx syntax
- `bind:value` (text, number, textarea, select, select multiple),
  `bind:checked`, and `bind:group` for radios and checkbox lists.
- `class:name="{{ cond }}"` (and the `class:name` shorthand) and
  `style:prop="{{ value }}"`. These work alongside a dynamic `class` or
  `style` attribute.
- Event modifiers: `.prevent .stop .self .once .capture .passive`, key
  filters (`.enter .esc .space .tab .up .down .left .right .delete
  .backspace`) and `.ctrl .shift .alt .meta`.
- Component children: `<Card>…</Card>` renders where the component puts
  `<slot />`, with named slots (`slot="footer"`) and fallback content.
  Previously the children were dropped silently.
- `{{#await p}}…{{#then v}}…{{#catch e}}…{{/await}}`, the short form
  `{{#await p then v}}`, and `{{@html trusted}}`.
- **Fixed**: a template variable with the same name as an internal
  temporary (`v`, `frag`, `p`…) rendered nothing, for example
  `{{#each v in list}}{{ v }}{{/each}}`.
- **Fixed**: a function used as an operand lost its parentheses, so
  `a ?? (v => v)` compiled to invalid JavaScript.
- The VS Code grammar, snippets and language server know the new syntax.

### @tylix/charts
- New charts: scatter / bubble, gauge, and calendar heatmap, each with a
  `.tyx` component (`<ScatterChart>`, `<Gauge>`, `<Heatmap>`).
- Time axes: `Date` x values tick on calendar boundaries with matching
  labels and tooltip dates (`timeZone`, `locale`).
- Accessibility: `<title>` and a plain-language `<desc>` in every SVG,
  `dataTable()` and `describeSeries()`, a hidden data table in the
  components, and `role="meter"` on the gauge.
- React (`@tylix/charts/react`), Vue (`/vue`) and Svelte 5 (`/svelte`)
  wrappers with SSR-safe ids and the interactive crosshair, plus
  `renderChart(type, data, options)` for anything else.
- README rewritten to cover every chart.

## 1.2.0

- **VS Code extension** ships as `tylix.tyx-language` 1.2.0, the next
  version of the earlier grammar-only extension. It keeps the Tylix
  Dark/Light color themes (ported to the new grammar) and adds the Tylix
  logo as its icon, a `.tyx` file icon that works in any icon theme, and
  a **Tylix Icons** theme with Tylix folder icons (`pages`, `components`,
  `capabilities`, `controllers`, `models`, …). The DevTools extension
  uses the Tylix logo too.

- **Compiler diagnostics**: `diagnoseTyx(source, options)` returns every
  problem in a page, component or capability with its line and column in
  the file, plus an outline of its props, state, computed values and
  actions. Lexer, parser and template errors now carry a source offset.
  Errors inside `{{ }}`, attribute values and `{{#if}}` / `{{#each}}`
  headers point inside the expression. Unclosed tags and blocks point at
  where they were opened, and an unclosed bracket that hides the
  `template` section is reported where it opens.
- **Fixed**: typecheck errors in a page's template were reported on the
  wrong line (counted as if they were in the script).
- **Fixed**: the dev error page took the line from "at line N" in the
  message, which counts from the start of a section, so the code frame
  often showed the wrong line. Errors in a component or capability were
  framed against the page's source.
- **`tylix check`**: parses (and in TypeScript projects typechecks) every
  `.tyx` file under `app/` with `pretty`, `json` and `github` output.
- **`tylix build`** checks every `.tyx` file, not just pages, and now does
  it in JavaScript projects too: a syntax error used to pass the build and
  fail at runtime.
- **Faster typechecking**: TypeScript's lib files are parsed once per
  process. `tylix check` on the starter app went from 18.6s to 6.0s.
- **Dev error overlay**: the compile error page names the file that
  failed (component, layout or capability), underlines the line and
  column, lists every other problem in the file, links to the file in
  VS Code, and reloads by itself when the fix is saved. Uncaught errors
  and unhandled rejections in the browser show in an overlay.
- **`@tylix/language-server`** (new package) and a **VS Code extension**
  (`editors/vscode`): highlighting, snippets, live errors, type checking,
  completion, hover, go to definition and outline for `.tyx` files. Files
  that don't start with `page`, `component` or `capability` (generator
  templates) are left alone.
- **Tylix DevTools** (`devtools/extension`): a Chrome/Firefox panel to
  inspect and edit the live state of pages, components and capabilities.
  The native runtime reports instances to `window.__TYLIX_DEVTOOLS_HOOK__`
  when it exists. `tylix dev` installs the hook; production pages don't
  have it.

## 1.1.0

- **Hot reload**: saving `app/loading.tyx`, `app/index.html`,
  `app/tailwind-input.css` or any `.tyx`/`.css` file outside `app/pages`
  now reloads the page; a new or deleted page is routed without a manual
  restart; Tailwind and PostCSS config changes restart the server.
- **Hot reload, hosted frontends**: after a backend change restarts the
  server, open tabs now reload (the Vite HMR port stays the same across
  restarts). Angular pages edited under SSR render the new template on the
  server too, not only in the browser.
- **Error pages**: browsers get a themed page for a production 500 (with the
  request id to quote), a 400 and a 404 instead of JSON; API clients still
  get JSON. A production `.tyx` page that fails to render shows the same
  page. In development, a failed server render opens Vite's error overlay
  over the page, and a frontend that can't load shows the full debug page.
- **Frontends**: `ErrorBoundary` in `@tylix/react` and `@tylix/vue`, and
  `provideAppErrorHandler()` / `injectAppError()` in `@tylix/angular`. The
  starters use them (Svelte uses `<svelte:boundary>`) to show an error page
  when a page throws, with the error in development only; a server-rendered
  error page answers with status 500.
- **Angular**: peer dependencies are now `>=20.0.0 <23.0.0` instead of
  open-ended.
- **Testing**: `npm run test:e2e:frontends` (all starters, dev and
  production), `npm run test:compat` (framework majors), `npm run verify`,
  and a CI workflow running all three. The parity check also sends
  concurrent server renders for different visitors and checks each gets its
  own page.

## 1.0.0

The first stable release. From here on, Tylix follows semantic versioning:
1.x releases won't break apps built on 1.0; breaking changes wait for 2.0.

No changes from 0.7.0 beyond the version.

## 0.7.0

- **Frontends**: React, Vue, Svelte and Angular starters keep data in
  `providers/` and API calls in `services/`; pages only render. React
  routes live in `AppRoutes`.
- **Icons**: `tylix-icons` grows to 537 icons, for native Tylix, React,
  Vue, Svelte and Angular.
- **Validation**: many new rules, nested fields, typed results, and
  `@tylix/shared/validation`, which runs in the browser too.
- **Settings**: `app`, `server`, `store`, `channels` and `observability`
  sections checked on startup; layered `.env` files; `tylix doctor` shows
  where each value comes from.
- **Observability**: request ids, JSON logs, slow-request and slow-query
  warnings, `/health`, `/ready` and `/metrics`.
- **Scaling**: `tylix start --workers`, a shared store (database or
  Redis) for the cache, rate limits and channel messages, `broadcast()`
  from app code, and atomic job claiming.
- **Performance**: a segment-tree router, cached SQLite statements, JSON
  compression, and cheaper responses.
- **Fixes**: `@tylix/mail` declares its `@tylix/generator` dependency; a
  running server now sees columns added by migrations from other
  processes.
- Every package now ships with the MIT license, a README and `engines`
  (Node 22.13 or later).
