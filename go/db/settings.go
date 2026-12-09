package db

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/tylixjs/tylix/go/env"
)

// FromEnv opens the database .env describes, as loadConfig reads it:
// DATABASE_DRIVER (default sqlite; "none" counts as unset) and
// DATABASE_FILENAME (default database.sqlite, relative to baseDir, the app
// folder). Connections open on first use.
func FromEnv(e *env.Env, baseDir string) (*DB, error) {
	nonEmpty := func(key string) string { return strings.TrimSpace(e.Get(key)) }
	driver := strings.ToLower(nonEmpty("DATABASE_DRIVER"))
	if driver == "" || driver == "none" {
		driver = "sqlite"
	}
	if n := nonEmpty("DATABASE_POOL_MAX"); n != "" {
		if v, err := strconv.Atoi(n); err != nil || v <= 0 {
			return nil, newError("DATABASE_POOL_MAX must be a whole number above 0, got %q.", n)
		}
	}
	switch driver {
	case "sqlite":
		filename := e.Get("DATABASE_FILENAME")
		if filename == "" {
			filename = "database.sqlite"
		}
		if filename != ":memory:" && !filepath.IsAbs(filename) {
			filename = filepath.Join(baseDir, filename)
		}
		if filename != ":memory:" {
			if dir := filepath.Dir(filename); dir != "" {
				if _, err := os.Stat(dir); err != nil {
					return nil, newError("the folder of DATABASE_FILENAME (%s) doesn't exist", dir)
				}
			}
		}
		return OpenSQLite(filename)
	case "mysql", "mariadb", "postgres", "postgresql", "cockroach", "cockroachdb":
		return nil, newError("DATABASE_DRIVER=%s isn't supported by the Go backend yet (step G4 of rfcs/0002-go-and-java-backends.md). Use SQLite for now.", driver)
	case "mongodb":
		return nil, newError("DATABASE_DRIVER=mongodb isn't supported by the Go backend (rfcs/0002-go-and-java-backends.md). Use SQLite, MySQL, MariaDB, PostgreSQL or CockroachDB.")
	default:
		return nil, newError("Unknown DATABASE_DRIVER %q. Use sqlite, mysql, mariadb, postgres or cockroach.", driver)
	}
}
