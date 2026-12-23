// Command auth-conformance is the auth conformance fixture
// (contract/auth/fixture, after `tylix make:auth` and `tylix migrate`)
// served by Go: the same database and .env as the Node server next to it.
//
//	auth-conformance --app <app dir> [command]
//
// The command line is the app binary's (contract/describe), plus --app.
// Its routes behind permissions are the fixture's app/routes/conformance.js.
package main

import (
	"fmt"
	"os"

	"go.tylix.dev/env"
	"go.tylix.dev/ordered"
	"go.tylix.dev/tylix"
)

func main() {
	var appDir string
	var rest []string
	args := os.Args[1:]
	for i := 0; i < len(args); i++ {
		if args[i] == "--app" && i+1 < len(args) {
			appDir = args[i+1]
			i++
			continue
		}
		rest = append(rest, args[i])
	}
	if appDir == "" {
		fmt.Fprintln(os.Stderr, "usage: auth-conformance --app <dir> [command]")
		os.Exit(2)
	}
	e, err := env.Load(appDir, "production")
	if err != nil {
		fmt.Fprintln(os.Stderr, "reading .env:", err)
		os.Exit(1)
	}
	// tylix.config and app/permissions, as `tylix build` resolves them.
	config, err := env.LoadConfig(appDir)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if config != nil {
		e = e.WithConfig(config)
	}
	tylix.WithEnv(e).AppDir(appDir).Routes(routes).Auth().Args(rest).Run()
}

func done(*tylix.Ctx) (*ordered.Object, error) { return ordered.New("ok", true), nil }

func routes(r *tylix.Router) {
	tylix.Post(r, "/api/conformance/posts", done).Permission("posts.create").Untyped()
	tylix.Delete(r, "/api/conformance/posts/:id", done).Permission("posts.delete").Untyped()
	tylix.Get(r, "/api/conformance/users", done).Permission("users.view").Untyped()
	// Read only once the guard let the request in.
	tylix.Post(r, "/api/conformance/covers", func(c *tylix.Ctx) (*ordered.Object, error) {
		return ordered.New("files", len(c.Files())), nil
	}).Permission("posts.create").Upload(tylix.UploadRules{Types: []string{"image/*"}}).Untyped()
	// In the team named in the path: its grants and the global ones.
	tylix.Get(r, "/api/conformance/teams/:team/users", func(c *tylix.Ctx) (*ordered.Object, error) {
		user := c.Permissions().For(c.User().Subject()).Team(c.Param("team"))
		if err := user.Authorize(c.Context(), "users.view"); err != nil {
			return nil, err
		}
		return done(c)
	}).Auth().Untyped()
}
