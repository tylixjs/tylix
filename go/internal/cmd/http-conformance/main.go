// Command http-conformance is the HTTP conformance fixture
// (contract/http/fixture) served by Go. It registers the same routes as the
// fixture's app/routes/conformance.js and crates/tylix/examples/
// http_conformance.rs.
//
//	http-conformance --app <app dir>                  pages and public/ from disk
//	http-conformance --app <app dir> --pack <file>    pages and public/ from a pack
//
// Settings come from <app dir>/.env and the environment, as in Node.
package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"go.tylix.dev/env"
	"go.tylix.dev/ordered"
	"go.tylix.dev/tylix"
)

func main() {
	var appDir, pack string
	args := os.Args[1:]
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--app", "--pack":
			if i+1 >= len(args) {
				usage()
			}
			if args[i] == "--app" {
				appDir = args[i+1]
			} else {
				pack = args[i+1]
			}
			i++
		default:
			fmt.Fprintln(os.Stderr, "unknown argument", args[i])
			os.Exit(2)
		}
	}
	if appDir == "" {
		usage()
	}
	e, err := env.Load(appDir, "production")
	if err != nil {
		fmt.Fprintln(os.Stderr, "reading .env:", err)
		os.Exit(1)
	}
	app := tylix.WithEnv(e)
	if pack != "" {
		app.PackFile(pack, filepath.Join(appDir, "public")).MaintenanceFile(filepath.Join(appDir, tylix.MaintenanceFile))
	} else {
		app.AppDir(appDir)
	}
	app.Routes(func(r *tylix.Router) {
		tylix.Get(r, "/conformance/forbidden", func(*tylix.Ctx) (any, error) {
			return nil, tylix.Abort(403, "CONFORMANCE_FORBIDDEN")
		})
		tylix.Get(r, "/conformance/maintenance", func(*tylix.Ctx) (any, error) {
			return nil, tylix.NewHTTPError(503).Header("Retry-After", "120")
		})
		tylix.Get(r, "/conformance/boom", func(*tylix.Ctx) (any, error) {
			return nil, errors.New("CONFORMANCE_BOOM")
		})
		tylix.Post(r, "/api/conformance/echo", func(c *tylix.Ctx) (*ordered.Object, error) {
			return ordered.New("body", c.Body(), "raw", string(c.RawBody())), nil
		})
		// router.rules gives it a bodyLimit above MAX_BODY_BYTES (http.rules.*).
		tylix.Post(r, "/api/conformance/upload", func(c *tylix.Ctx) (*ordered.Object, error) {
			return ordered.New("bytes", len(c.RawBody())), nil
		})
		tylix.PostJSON(r, "/api/conformance/signup", func(_ *tylix.Ctx, in signup) (signup, error) {
			return in, nil
		})
		tylix.Get(r, "/api/conformance/big", func(*tylix.Ctx) (*ordered.Object, error) {
			items := make([]any, 200)
			for i := range items {
				items[i] = ordered.New("i", i, "text", "conformance")
			}
			return ordered.New("items", items), nil
		})
		tylix.Get(r, "/api/conformance/small", func(*tylix.Ctx) (*ordered.Object, error) {
			return ordered.New("ok", true), nil
		})
		// For streamed server renders: the page waits on it.
		tylix.Get(r, "/api/conformance/slow", func(*tylix.Ctx) (*ordered.Object, error) {
			time.Sleep(400 * time.Millisecond)
			return ordered.New("ok", true), nil
		})
		// Longer than the server render may take (TYLIX_RENDER_TIMEOUT_MS=1000).
		tylix.Get(r, "/api/conformance/stuck", func(*tylix.Ctx) (*ordered.Object, error) {
			time.Sleep(1500 * time.Millisecond)
			return ordered.New("ok", true), nil
		})
	})
	app.Run()
}

// The same rules as the Node fixture's signup schema.
type signup struct {
	Name     string  `json:"name" validate:"max_length=20,required_message='Tell us your name.'"`
	Email    string  `json:"email" validate:"email"`
	Age      *int64  `json:"age,omitempty" validate:"min=13,max=120"`
	Role     *string `json:"role,omitempty" validate:"one_of=admin|member"`
	Password string  `json:"password" validate:"min_length=8,confirmed"`
}

func usage() {
	fmt.Fprintln(os.Stderr, "usage: http-conformance --app <dir> [--pack <file>]")
	os.Exit(2)
}
