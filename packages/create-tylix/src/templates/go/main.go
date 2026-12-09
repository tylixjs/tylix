// The app's API in Go. Pages, migrations, the database and the auth tables
// are the same ones the Node backend uses (see rfcs/0002-go-and-java-backends.md
// in the Tylix repository).
//
// tylix dev builds and runs this, tylix build makes one binary with the
// pages inside, tylix start runs it.
package main

import (
	_ "embed"

	"__MODULE__/jobs"
	"__MODULE__/routes"
	"__MODULE__/schedule"
	"__MODULE__/seeders"

	"github.com/tylixjs/tylix/go/tylix"
)

// The pages and public/ files `tylix build` packed (empty in development
// builds, where `tylix dev` serves them).
//
//go:embed tylix.pack
var pack []byte

func main() {
	newApp().Run()
}

// newApp is the app: main runs it, and the tests in main_test.go build it
// too (tylixtest).
func newApp() *tylix.App {
	return tylix.New().
		Pack(pack).
		// Sign-up, login, sessions: POST /api/register, /api/login,
		// /api/auth/refresh, /api/auth/logout, GET /api/me, ...
		Auth().
		Routes(routes.All).
		// tylix queue:work
		Jobs(jobs.All).
		// tylix db:seed
		Seeders(seeders.All).
		// tylix schedule:work
		Schedule(schedule.All)
}
