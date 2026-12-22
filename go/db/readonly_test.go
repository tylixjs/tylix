package db

import (
	"context"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"go.tylix.dev/env"
)

// TYLIX_DB_READ_ONLY=1 (tylix tinker --read-only): the database refuses
// writes on every connection of the pool. SQLite always, and the servers in
// TYLIX_TEST_* (drivers_test.go).
func TestReadOnly(t *testing.T) {
	cases := map[string]map[string]string{
		"sqlite": {"DATABASE_DRIVER": "sqlite", "DATABASE_FILENAME": filepath.Join(t.TempDir(), "app.sqlite")},
	}
	for _, name := range []string{"MYSQL", "MARIADB", "POSTGRES", "COCKROACH"} {
		raw := os.Getenv("TYLIX_TEST_" + name)
		if raw == "" {
			continue
		}
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		password, _ := u.User.Password()
		cases[strings.ToLower(name)] = map[string]string{
			"DATABASE_DRIVER": strings.ToLower(name), "DATABASE_HOST": u.Hostname(), "DATABASE_PORT": u.Port(),
			"DATABASE_USER": u.User.Username(), "DATABASE_PASSWORD": password, "DATABASE_NAME": strings.TrimPrefix(u.Path, "/"),
		}
	}
	const table = "read_only_probe_go"
	ctx := context.Background()
	for name, vars := range cases {
		t.Run(name, func(t *testing.T) {
			writer, err := FromEnv(env.FromMap(vars), ".")
			if err != nil {
				t.Fatal(err)
			}
			defer writer.Close()
			fresh(t, writer, table)
			if _, err := writer.Run(ctx, "INSERT INTO "+table+" (title) VALUES (?)", "kept"); err != nil {
				t.Fatal(err)
			}
			vars["TYLIX_DB_READ_ONLY"] = "1"
			reader, err := FromEnv(env.FromMap(vars), ".")
			if err != nil {
				t.Fatal(err)
			}
			defer reader.Close()
			if !reader.ReadOnly() || writer.ReadOnly() {
				t.Error("ReadOnly()")
			}
			refused := func(what string, err error) {
				t.Helper()
				message := ""
				if err != nil {
					message = strings.ToLower(err.Error())
				}
				if !strings.Contains(message, "read only") && !strings.Contains(message, "read-only") && !strings.Contains(message, "readonly") {
					t.Errorf("%s: %v", what, err)
				}
			}
			// At once, so the pool opens several connections.
			var wg sync.WaitGroup
			for range 12 {
				wg.Go(func() {
					_, err := reader.Run(ctx, "INSERT INTO "+table+" (title) VALUES (?)", "no")
					refused("insert", err)
				})
			}
			wg.Wait()
			_, err = reader.Run(ctx, "DROP TABLE "+table)
			refused("drop", err)
			refused("transaction", reader.Transaction(ctx, func(ctx context.Context) error {
				if row, err := reader.Get(ctx, "SELECT title FROM "+table); err != nil || row == nil {
					t.Errorf("read in a transaction: %v %v", row, err)
				}
				_, err := reader.Run(ctx, "UPDATE "+table+" SET title = ?", "no")
				return err
			}))
			rows, err := reader.All(ctx, "SELECT title FROM "+table)
			if err != nil || len(rows) != 1 {
				t.Fatalf("%v %v", rows, err)
			}
			if title, _ := rows[0].String("title"); title != "kept" {
				t.Error(title)
			}
		})
	}
}

// A read-only app never creates the SQLite file.
func TestReadOnlyMissingFile(t *testing.T) {
	file := filepath.Join(t.TempDir(), "missing.sqlite")
	d, err := Open(Settings{Dialect: SQLite, Filename: file, ReadOnly: true})
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	if err := d.Ping(context.Background()); err == nil {
		t.Error("opened a file that isn't there")
	}
	if _, err := os.Stat(file); err == nil {
		t.Error("created the file")
	}
}
