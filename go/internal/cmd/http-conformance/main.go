// Command http-conformance is the HTTP conformance fixture
// (contract/http/fixture) served by Go. It registers the same routes as the
// fixture's app/routes/conformance.js and crates/tylix-http/examples/
// conformance.rs.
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

	"github.com/tylixjs/tylix/go/env"
	"github.com/tylixjs/tylix/go/ordered"
	"github.com/tylixjs/tylix/go/tylix"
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
	})
	app.Run()
}

func usage() {
	fmt.Fprintln(os.Stderr, "usage: http-conformance --app <dir> [--pack <file>]")
	os.Exit(2)
}
