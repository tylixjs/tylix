// Command auth-conformance is the auth conformance fixture
// (contract/auth/fixture, after `tylix make:auth` and `tylix migrate`)
// served by Go: the same database and .env as the Node server next to it.
//
//	auth-conformance --app <app dir> [command]
//
// The command line is the app binary's (contract/describe), plus --app.
package main

import (
	"fmt"
	"os"

	"github.com/tylixjs/tylix/go/env"
	"github.com/tylixjs/tylix/go/tylix"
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
	tylix.WithEnv(e).AppDir(appDir).Auth().Args(rest).Run()
}
