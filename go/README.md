# Tylix Go backend (`github.com/tylixjs/tylix/go`)

The Go side of `backend: 'go'` (see `rfcs/0002-go-and-java-backends.md`).
Like the Rust backend, it will serve an app's API, and in production its
pages too, from one binary, while the app keeps its `.tyx` pages, its
database and the `tylix` CLI.

Steps **G0** (auth) and **G1** (the HTTP server and pages) are done.
`backend: 'go'` in an app (`tylix dev`, `create-tylix --backend go`)
arrives with G3; `docs/roadmap/BACKENDS.md` tracks every feature.

| Package | Status |
|---|---|
| `tylix` | The server: routes and middleware, errors (`tylix.Abort`), body limits, security headers, CSP, the same-site write check, JSON compression, error pages, `/health`, `/ready`, maintenance mode, graceful shutdown. Passes `contract/http` byte for byte. G1. |
| `pages` | The page bundle (`.tylix/pages`), `public/`, PWA files, and packs to embed in a binary (the same format as the Rust crate's). G1. |
| `env` | `.env` files and `.tylix/config.json`, read as Node reads them. G1. |
| `auth` | Password hashes, keyring, JWTs, refresh hashes, cookies, sealed values, legacy tokens, TOTP and recovery codes, byte-compatible with `@tylix/auth` and `tylix-auth`. Passes `contract/auth/vectors.json` both ways. Works on its own, in any Go program. G0. |
| `ordered` | JSON as JavaScript sees it: objects keep key order, and `Marshal` writes the bytes `JSON.stringify` writes. G0. |

## A server

```go
package main

import (
	_ "embed"

	"github.com/tylixjs/tylix/go/tylix"
)

//go:embed tylix.pack
var pack []byte // go run github.com/tylixjs/tylix/go/cmd/tylix-pack .. tylix.pack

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

## `auth` in any Go program

```go
import "github.com/tylixjs/tylix/go/auth"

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
```

CI also runs `gofmt`, `staticcheck` and `govulncheck` (job "Go backend").
The vectors come from the JS code (`node scripts/auth-vectors.mjs`); a
change to them is a change to the contract, and every backend must follow.
