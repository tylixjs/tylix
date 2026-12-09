// Command frontend-conformance is the hosted-frontend conformance fixture
// (contract/frontend) served by Go: the create-tylix starter's API (auth
// and the posts routes, a copy of the starter's routes/posts.go) next to
// the Node server running the same app, so server-rendered pages load the
// same data on both.
//
//	frontend-conformance --app <app dir>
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
		fmt.Fprintln(os.Stderr, "usage: frontend-conformance --app <dir>")
		os.Exit(2)
	}
	e, err := env.Load(appDir, "production")
	if err != nil {
		fmt.Fprintln(os.Stderr, "reading .env:", err)
		os.Exit(1)
	}
	config, err := env.LoadConfig(appDir)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if config != nil {
		e = e.WithConfig(config)
	}
	tylix.WithEnv(e).AppDir(appDir).Routes(postRoutes).Auth().Args(rest).Run()
}
