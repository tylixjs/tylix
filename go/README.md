# Tylix Go backend (`go.tylix.dev`)

The Go side of `backend: 'go'` (see `rfcs/0002-go-and-java-backends.md`).
Like the Rust backend, it serves an app's API, and in production its
pages too, from one binary, while the app keeps its `.tyx` pages, its
database and the `tylix` CLI.

Steps **G0** (auth), **G1** (the HTTP server and pages), **G2** (sign-up
and sessions), **G3** (`tylix dev`, `create-tylix --backend go`, the
typed client) and **G4** (every SQL database, models, validation,
permissions, more sign-in providers, auth hooks) and **G5** (jobs,
mail, cache, the store's messages, channels, seeders, the scheduler and
the document builders) and **G6** (the `make:*` generators, `tylixtest`,
`go vet` in `tylix check`, deploy templates) are done, and so are hosted
frontends (React, Vue, Svelte, Angular). Still to come: the Tylix Flux site
type for deploys.
`docs/roadmap/BACKENDS.md` tracks every feature.

```sh
npm create tylix@latest my-app -- --backend go
cd my-app && npm run dev   # builds server/ with go build, rebuilds on save
```

| Package | Status |
|---|---|
| `tylix` | The server: routes and middleware, errors (`tylix.Abort`), body limits, security headers, CSP, the same-site write check, JSON compression, error pages, `/health`, `/ready`, maintenance mode, graceful shutdown. Passes `contract/http` byte for byte. G1. Sign-up, login, sessions, email verification, password reset and Google/GitHub sign-in (`App.Auth`, `RequireAuth`) on the tables `tylix make:auth` creates. Passes `contract/auth`, sharing a database with Node. G2. |
| `db` | The app's database: SQLite, MySQL, MariaDB, PostgreSQL and CockroachDB (pure Go drivers), a query builder, models (`db.Model`: soft deletes, relations, pagination), transactions, rows as the ORM returns them. G2, G4. |
| `validate` | `@tylix/shared/validation` in Go: the same rules and messages (all 2 998 shared vectors pass), schemas from struct tags, `unique`. G4. |
| `store`, `ratelimit` | The shared store (memory, database or Redis, Node's keys), its messages (publish and subscribe, between Node, Rust and Go), and the rate limits and login throttle on it. G2, G5. |
| `cache` | `cache.Remember` and friends on the store, under Node's `cache:` keys. G5. |
| `channels` | The channel server (WebSockets) and `Broadcast`, sharing channels with Node and Rust through the store. G5. |
| `permissions` | Roles and permissions on the shared tables: wildcards, inheritance, denies, teams, expiring grants, resource rules. G2, G4. |
| `mail` | Mail views, attachments, SMTP, Resend, SendGrid, Postmark, Mailgun and SES, `mail_logs`, a fake for tests; messages built as `@tylix/mail` builds them. G2, G5. |
| `queue` | The jobs table: dispatch, a worker that claims jobs next to Node's and Rust's workers, retries with backoff, timeouts, stuck-job recovery, pruning. G2, G5. |
| `documents` | PDFs and workbooks (`@tylix/pdf`, `@tylix/excel`): builders that make Node's descriptions (D2), rendered by a Node worker the package starts and keeps (D1), and `.xlsx` read back into rows. |
| `pages` | The page bundle (`.tylix/pages`), `public/`, PWA files, and packs to embed in a binary (the same format as the Rust crate's). G1. |
| `env` | `.env` files and `.tylix/config.json`, read as Node reads them. G1. |
| `auth` | Password hashes, keyring, JWTs, refresh hashes, cookies, sealed values, legacy tokens, TOTP and recovery codes, byte-compatible with `@tylix/auth` and `tylix-auth`. Passes `contract/auth/vectors.json` both ways. Works on its own, in any Go program. G0. |
| `tylixtest` | API tests: requests in-process as any user, on the real database in a transaction rolled back after each test, mail faked, queued jobs readable, a frozen clock. G6. |
| `storage` | Where uploaded files are kept: a folder, or an S3 bucket (R2, MinIO, Spaces). |
| `metrics`, `trace` | Counters, gauges and histograms for `/metrics`; spans for an OpenTelemetry collector. |
| `clock` | The time Tylix reads for data (timestamps, expiry, TTLs, due jobs), which tests can stop. G6. |
| `ordered` | JSON as JavaScript sees it: objects keep key order, and `Marshal` writes the bytes `JSON.stringify` writes. G0. |

## A server

```go
package main

import (
	_ "embed"

	"go.tylix.dev/tylix"
)

//go:embed tylix.pack
var pack []byte // go run go.tylix.dev/cmd/tylix-pack .. tylix.pack

func main() {
	tylix.New().Pack(pack).Routes(posts).Run()
}

func posts(r *tylix.Router) {
	tylix.Get(r, "/api/posts/:id", show)
}

type Post struct {
	ID    int64  `json:"id"`
	Title string `json:"title"`
}

func show(c *tylix.Ctx) (*Post, error) {
	id, err := c.ParamInt64("id") // 404 when it isn't a number
	if err != nil {
		return nil, err
	}
	if id != 1 {
		return nil, tylix.Abort(404)
	}
	return &Post{ID: 1, Title: "Hello"}, nil
}
```

The returned value is written as JSON with `JSON.stringify`'s bytes. An
`*HTTPError` keeps its status; any other error is a 500 whose message is
logged, not shown. Browsers get the app's error pages
(`app/pages/errors/*.tyx`), API clients `{"error": ...}`, as on Node.
Without `Pack`, `AppDir(".")` serves `.tylix/pages` and `public/` from
disk. When several routes match, the first registered wins, as in Node.

Go's own HTTP parser answers a request whose path has a bad `%` escape
with a bare `400` before any handler runs; Node shows its error pages
instead. `Run` (and `tylix.Listener`, if you serve `Handler()` yourself)
handles those requests too, so the answers stay Node's.

### Bodies, validation and the typed client

```go
type PostInput struct {
	Title  string  `json:"title" validate:"max_length=255,required_message='Give the post a title.'"`
	Slug   string  `json:"slug" validate:"matches='^[a-z0-9-]+$',unique=posts,ignore=id"`
	Status *string `json:"status" validate:"one_of=draft|published"`
}

func routes(r *tylix.Router) {
	tylix.PostJSON(r, "/api/posts", store).Permission("posts.create")
	tylix.PutJSON(r, "/api/posts/:id", update).Auth()
}

func store(c *tylix.Ctx, in PostInput) (*Post, error) {
	return tylix.Create[Post](c, in)
}
```

`PostJSON`, `PutJSON` and `PatchJSON` check the body against the struct's
`validate` tags before the handler runs and answer 422 `{ "errors": {
field: [message] } }` with Node's messages. A field that isn't a pointer,
slice or map is required, and its type adds a type rule; the other rules
are `optional`, `nullable`, `email`, `url`, `date`, `min_length=`,
`max_length=`, `min=`, `max=`, `one_of=a|b`, `matches=`, `confirmed`,
`unique=table[.column]` (with `ignore=id`, a body field or route
parameter), `message=` and `required_message=`. Only declared fields
reach the handler. For a body without a struct, `c.Validate(schema)` with
a `validate.Schema`. `tylix.Invalid("title", "...")` answers 422 from the
handler.

`.Auth()` lets only signed-in users through (`c.User()`);
`.Permission("posts.create")` also needs the permission (403 `{ error,
required }`). In a handler: `c.Can("posts.update", post)`, `c.CanAny`,
`c.CanAll`, `c.HasRole`, `c.Authorize` (an error to return), and
`c.Permissions().For(user).Team("acme")` for team checks; rules for
checks with a resource go in `app.PermissionRule`.

Run with `TYLIX_DESCRIBE=1`, the binary prints its routes and their types
(`contract/describe`), which `tylix routes:types` turns into
`app/types/api.d.ts`: each handler's return type is the response, the
`PostJSON` struct the body.

### File uploads

```go
tylix.Post(r, "/api/covers", store).Auth().Upload(tylix.UploadRules{
	MaxBytes: 2 << 20, MaxFiles: 1, Types: []string{"image/png", "image/jpeg"},
})

func store(c *tylix.Ctx) (*tylix.StoredFile, error) {
	cover := c.File("cover")
	if cover == nil {
		return nil, tylix.Invalid("cover", "Choose an image.")
	}
	return cover.Store("covers") // {key, url, size, type}
}
```

Files are written to disk as they arrive, after the route's guards passed.
Their type comes from their bytes; `cover.Name` is only for showing. Text
fields are the body. They are stored in `public/uploads`, or in a bucket with
`STORAGE_DRIVER=s3` and `S3_BUCKET`; `c.Storage()` is the storage itself
(`Put`, `Delete`, `URL`, `SignedURL`). Limits, answers and settings:
`contract/http/uploads.md`.

### Models and transactions

```go
type Post struct {
	tylix.Model `table:"posts" fillable:"title,slug,status,user_id" softDeletes:"true"`
	ID          int64   `json:"id"`
	Title       string  `json:"title"`
	UserID      int64   `json:"user_id"`
	DeletedAt   *string `json:"deleted_at"`
}

posts, err := tylix.Query[Post](c).Where("user_id", id).Latest().Paginate(ctx, page, 20)
post, err := tylix.FindOrFail[Post](c, c.Param("id")) // 404 when missing
err = c.Transaction(func(c *tylix.Ctx) error {         // rolls back on an error
	_, err := tylix.Create[Post](c, tylix.Map{"title": "Hi", "user_id": id})
	return err
})
```

The database is `DATABASE_DRIVER` and friends from `.env`, as Node reads
them: SQLite, MySQL, MariaDB, PostgreSQL or CockroachDB. Values come back
the way Node's drivers give them (dates as ISO text, JSON parsed). Also:
`db.FirstOrCreate`, `UpdateOrCreate`, `UpdateWhere`, `BelongsTo`,
`HasMany`, `WithTrashed`, `Restore`, `ForceDelete`, and rows into structs
with `db.Decode[Post](row)`. Queries slower than `SLOW_QUERY_MS` (200 ms)
are logged.

- **Prepared statements:** a query seen twice on a connection is prepared
  (not on SQLite). `DATABASE_PREPARE=false` turns that off; behind a pooler
  that can't keep them (PgBouncer before 1.21) it turns itself off.
- **Timeouts:** `DATABASE_QUERY_TIMEOUT_MS` makes the database stop a slow
  statement (MySQL: `SELECT` only).
- **Read replicas:** with `DATABASE_REPLICA_HOSTS=db2,db3:5433`,
  `c.DB().Replica()` reads from one of them. What it reads may be a moment
  behind.

### Customizing auth

```go
app.Auth().
	OAuth(tylix.Discord(), tylix.GitLab(""), tylix.Microsoft("common")). // after Google and GitHub
	RegisterFields(validate.SchemaOf[SignupExtras]()).                    // more sign-up fields, stored in users
	OnRegister(createTeam).                                               // in the sign-up's transaction
	OnLogin(refuseClosedAccounts).
	MeFields(addPlan)                                                     // more on /api/me
```

A provider of your own is a `tylix.OAuthProvider` with its URLs, scopes
and a `Profile` function; each is on once `<ID>_CLIENT_ID` and
`<ID>_CLIENT_SECRET` are set.

Two-factor sign-in (an authenticator app and recovery codes) is on when the
database has the `auth_two_factor` table, which `tylix make:auth` adds.

### Documents

```go
func invoice(c *tylix.Ctx) (*tylix.Reply, error) {
	pdf := documents.NewPDF().Title("Invoice 42").PageNumbers().
		H1("Invoice 42").
		Table(documents.Table(lines).Col("Item", "name").ColFmt("Price", "price", documents.Currency)).
		Text(documents.Span("Thank you.").Size(9))
	return c.Download(pdf, "invoice-42.pdf") // or DownloadOptions{Inline: true}
}

book := documents.NewWorkbook().Sheet(
	documents.NewSheet("Orders").Col("Order", "id").Col("Total", "total").Rows(rows).Freeze("A2"))
```

The builders make the description `pdf()` and `workbook()` make in Node,
key for key (`contract/documents/vectors.json`); `documents.Table`,
`Columns`, `Stack`, `QR`, `Barcode`, `Chart` and the rest are nodes for
`Add`. `c.Documents().Render(ctx, doc)` returns the bytes,
`c.Download(doc, name)` answers with them as Node's `res.download` does,
and `c.Attachment(doc, name)` makes a mail attachment. A description of
your own (a `map[string]any` or `*ordered.Object`) goes to
`c.Documents().PDF` or `.XLSX`.

Rendering runs in `node` with `@tylix/cli`'s `renderer/worker.mjs`, which
`tylix dev` and `tylix start` point the binary at (`TYLIX_NODE`,
`TYLIX_RENDERER`); a worker starts on the first document, two at most by
default, and stops after five idle minutes. `documents.New(Options{...})`
makes a renderer of your own. `ReadXLSX` returns a workbook's sheets as
rows.

### Jobs

```go
tylix.New().Pack(pack).Routes(routes).Jobs(func(q *tylix.Jobs) {
	q.Job("SendInvoice", sendInvoice).Tries(5).Backoff(queue.Exponential()).Timeout(time.Minute)
}).Run()

func sendInvoice(job *tylix.Job) error {
	var in struct{ OrderID int64 `json:"order_id"` }
	if err := job.Bind(&in); err != nil {
		return queue.Permanent(err) // no more tries
	}
	// job.DB(), job.Mail(), job.Documents(): the app's, as in a handler
	return nil
}

_, err := c.Dispatch("SendInvoice", tylix.Map{"order_id": 42}, 10*time.Second) // the delay is optional
```

`tylix queue:work` runs the binary's worker (`<binary> queue:work`) on the
`jobs` table Node uses, so Node, Rust and Go workers can share one queue:
each claims only the jobs it has a handler for. A failed job is tried
again after its backoff (`queue.Fixed`, `queue.List`, `queue.Exponential`
with jitter) until `Tries`; `Failed` runs after the last. Jobs whose worker
stopped are taken back after five minutes without a heartbeat, and done
jobs are pruned after `QUEUE_KEEP_DONE_DAYS` (7). The defaults come from
`QUEUE_TRIES`, `QUEUE_BACKOFF`, `QUEUE_TIMEOUT` and `queue` in
`tylix.config`.

A worker runs one job at a time; `tylix queue:work --concurrency 10` or
`QUEUE_CONCURRENCY` runs more side by side.

### Cache, store and channels

```go
stats, err := cache.Remember(c.Context(), c.Cache(), "stats", time.Minute, loadStats)
err = c.Cache().Forget(c.Context(), "stats")

app.Channels(func(ch *channels.Channels) {
	ch.Channel("chat").Relay() // what a client sends goes to everyone on the channel
	ch.Channel("orders").OnConnect(func(cl *channels.Client, s *channels.Server) { ... })
})
err = c.Broadcast("orders", tylix.Map{"id": 42, "status": "paid"})
```

The store is `STORE_DRIVER` (`memory`, `database` or `redis` with
`REDIS_URL`), keyed with Node's prefix, so a value cached or a limit
counted by one backend is seen by the others. `c.Store().Publish` and
`Subscribe` carry messages between processes; `Broadcast` uses them, so a
job on a Go worker reaches clients of a channel server run by Node, Rust or
Go. `tylix channels:work` runs the binary's channel server on
`CHANNELS_PORT` (6001); a `memory` store only reaches clients of the
same process.

### Mail

```go
_, err := c.Mail().Send(c.Context(), mail.Message{
	To: []string{user.Email}, Subject: "Your invoice",
	View: "invoice", Data: tylix.Map{"name": user.Name}, // resources/mail/invoice.html (+ .txt)
	Attachments: []mail.Attachment{pdf},                    // c.Attachment(doc, "invoice.pdf")
})
```

`MAIL_DRIVER` is `log` (the default), `smtp` (`MAIL_HOST`, `MAIL_PORT`,
`MAIL_USER`, `MAIL_PASSWORD`, `MAIL_SECURE`), `resend`, `sendgrid`,
`postmark`, `mailgun` or `ses`, with the settings Node reads. Every send is
recorded in `mail_logs`. Messages are built as `@tylix/mail` builds them
(the same headers and parts); without a text part, one is made from the
HTML. To send from a job, dispatch a job that sends. In tests,
`c.Mail().Fake()` keeps messages instead of sending them and `Faked()`
returns them.

### Seeders and the scheduler

```go
app.Seeders(func(s *tylix.Seeders) {
	s.Seeder("Users", seedUsers).Seeder("Posts", seedPosts) // run in this order
}).Schedule(func(s *tylix.Schedule) {
	s.Every("5m", "prune-carts", pruneCarts)
	s.Daily("03:00", "nightly-report", nightlyReport) // server time
})
```

`tylix db:seed` runs every seeder (`--class Users` one of them);
`tylix schedule:work` runs the scheduler. `tylix` finds the binary's
jobs, channels, seeders and tasks in its `TYLIX_DESCRIBE` output, so these
commands need nothing else.

### Metrics and tracing

```go
var sent = metrics.NewCounter("invoices_sent_total", "Invoices sent", "plan")
sent.Inc("pro")

ctx, span := trace.Start(c.Context(), "fetch rates", "currency", "EUR")
defer span.End()
```

`METRICS=true` turns on `/metrics` (`METRICS_TOKEN` guards it), with the names
Node uses. `OTEL_EXPORTER_OTLP_ENDPOINT` sends a trace of each request, its
statements and the jobs it queued to an OpenTelemetry collector.

### Testing

```go
// server/main.go: func newApp() *tylix.App { return tylix.New().Pack(pack).Auth().Routes(routes.All) }

func TestPosts(t *testing.T) {
	c := tylixtest.New(t, newApp)
	res := c.Post("/api/posts", tylix.Map{"title": "Hi", "body": "..."}, tylixtest.As(userID))
	res.AssertStatus(201)
	if len(c.Dispatched("SendWelcomeEmail")) != 0 || len(c.Mail()) != 0 { ... }
	clock := tylixtest.FreezeTime(t, time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC))
	clock.Advance(time.Hour) // tokens expire, delayed jobs become due
}
```

`tylixtest.New` finds the app's folder (the one with `tylix.config`),
sets the mode to `test` and the store to `memory` unless they're set, and
runs the test in a transaction (`db.Begin`) rolled back at the end.
`tylix test` runs `go test ./...` in `server/`. The starter has a
`main_test.go`.

`tylix make:feature`, `make:api`, `make:service`, `make:job`,
`make:channel`, `make:mail`, `make:pdf` and `make:export` write Go in a Go
app (`packages/cli/src/commands/makeGo.js`); what they write compiles,
passes `go vet` and is gofmt'd (`makeGo.test.js`, run by CI's Go job).

## `auth` in any Go program

```go
import "go.tylix.dev/auth"

keys, err := auth.KeyringFromEnv() // AUTH_SECRET, comma-separated during rotation

hash, err := auth.HashPassword("correct horse battery staple")
ok := auth.VerifyPassword(input, hash) // pass "" as the hash for unknown users

signer := auth.NewTokenSigner(keys)
token, err := signer.Sign(ordered.New("sid", "sess_1"), auth.SignOptions{
	Type: "access", ExpiresIn: 15 * time.Minute, Subject: "42",
})
claims, err := signer.Verify(token, auth.VerifyOptions{Type: "access"})
// err is an auth.TokenError with @tylix/auth's text: "Token expired", ...

sealed, err := auth.NewSealer(keys).Seal(state, "oauth-state", 10*time.Minute)

result := auth.VerifyTOTP(code, secret, auth.VerifyTOTPOptions{LastUsedStep: &lastStep})
```

A password hashed by Node, Rust or Go verifies in the others; a token,
refresh cookie or sealed value made by one is accepted by the others. An
app can switch backends without signing anyone out.

scrypt takes about 32 MiB per hash; at most `GOMAXPROCS` run at once
(`auth.SetMaxConcurrentHashes` changes that), so a burst of logins queues
instead of exhausting memory.

## Working on it

Go 1.26 or newer.

```sh
cd go
go vet ./...
go test -race ./...        # includes contract/auth/vectors.json
go run ./internal/cmd/auth-vectors | node ../scripts/auth-vectors.mjs --verify-go
node ../contract/http/run.mjs --only go,go-pack   # Node and Go, byte for byte
node ../contract/auth/run.mjs --only go           # Node and Go on one database
node ../contract/subsystems/run.mjs --only go     # queue, cache, mail, channels, seeders with Node
node --test ../packages/cli/src/commands/makeGo.test.js   # the generators' Go compiles
node ../e2e/backend.mjs --backend go              # scaffold, generate, test, build, run
```

CI also runs `gofmt`, `staticcheck` and `govulncheck` (job "Go backend").
The vectors come from the JS code (`node scripts/auth-vectors.mjs`); a
change to them is a change to the contract, and every backend must follow.
