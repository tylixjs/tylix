package db

import (
	"context"
	"crypto/tls"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"go.tylix.dev/env"
	"go.tylix.dev/ordered"
)

// One scenario on every database: SQLite always, and MySQL, MariaDB,
// PostgreSQL and CockroachDB when a URL for them is set (the same
// variables the Rust crate's driver tests and contract/auth read):
//
//	TYLIX_TEST_MYSQL=mysql://root:secret@127.0.0.1:33306/tylix_test \
//	TYLIX_TEST_MARIADB=mariadb://root:secret@127.0.0.1:33307/tylix_test \
//	TYLIX_TEST_POSTGRES=postgres://postgres:secret@127.0.0.1:35432/tylix_test \
//	TYLIX_TEST_COCKROACH=cockroach://root@127.0.0.1:36257/defaultdb \
//	go test ./db/
//
// Tables use the column types the ORM's migrations create on each
// database, and values are written the way the ORM writes them (ISO
// times, JSON as text, booleans as 1/true), so this checks that a row
// reads as it does in Node.
func databases(t testing.TB) map[string]*DB {
	t.Helper()
	out := map[string]*DB{}
	sqlite, err := OpenSQLite(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	out["sqlite"] = sqlite
	for _, name := range []string{"MYSQL", "MARIADB", "POSTGRES", "COCKROACH"} {
		raw := os.Getenv("TYLIX_TEST_" + name)
		if raw == "" {
			continue
		}
		d, err := OpenURL(raw)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		out[strings.ToLower(name)] = d
	}
	t.Cleanup(func() {
		for _, d := range out {
			_ = d.Close()
		}
	})
	return out
}

// The ORM's column types per database (MysqlAdapter, PostgresAdapter, ...).
func createTable(d *DB, table string) string {
	inc, str, boolean, datetime, js, float := "INTEGER PRIMARY KEY AUTOINCREMENT", "TEXT", "INTEGER", "TEXT", "TEXT", "REAL"
	switch {
	case d.Dialect().IsMySQL():
		inc, str, boolean, datetime, js, float = "INT AUTO_INCREMENT PRIMARY KEY", "VARCHAR(255)", "TINYINT(1)", "DATETIME", "JSON", "DOUBLE"
	case d.Dialect().IsPostgres():
		inc, str, boolean, datetime, js, float = "SERIAL PRIMARY KEY", "TEXT", "BOOLEAN", "TIMESTAMP", "JSONB", "DOUBLE PRECISION"
	}
	q := d.Quote
	return fmt.Sprintf("CREATE TABLE %s (%s %s, %s %s, %s %s UNIQUE, %s %s, %s %s, %s %s, %s %s, %s %s, %s %s, %s %s)",
		q(table), q("id"), inc, q("title"), str, q("slug"), str, q("published"), boolean, q("score"), float,
		q("meta"), js, q("published_at"), datetime, q("deleted_at"), datetime, q("created_at"), datetime, q("updated_at"), datetime)
}

func fresh(t *testing.T, d *DB, table string) {
	t.Helper()
	if _, err := d.Run(ctx, "DROP TABLE IF EXISTS "+d.Quote(table)); err != nil {
		t.Fatal(err)
	}
	if _, err := d.Run(ctx, createTable(d, table)); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = d.Run(context.Background(), "DROP TABLE IF EXISTS "+d.Quote(table)) })
}

func asJSON(t *testing.T, v any) string {
	t.Helper()
	s, err := ordered.MarshalString(v)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestValuesReadLikeTheNodeDrivers(t *testing.T) {
	for name, d := range databases(t) {
		t.Run(name, func(t *testing.T) {
			table := "tylix_go_values"
			fresh(t, d, table)
			row, err := d.Table(table).Create(ctx, ordered.New(
				"title", "Hello", "slug", "hello", "published", true, "score", 2.5,
				"meta", `{"tags":["a"]}`, "published_at", "2026-12-02T09:30:00.123Z",
			))
			if err != nil {
				t.Fatalf("%v (%s)", err, err.(*Error).SQL)
			}
			want := []string{"id", "title", "slug", "published", "score", "meta", "published_at", "deleted_at", "created_at", "updated_at"}
			if !slices.Equal(row.Keys(), want) {
				t.Fatalf("columns in table order: %v", row.Keys())
			}
			check := func(key, want string) {
				t.Helper()
				v, _ := row.Get(key)
				if got := asJSON(t, v); got != want {
					t.Errorf("%s = %s, want %s", key, got, want)
				}
			}
			check("id", "1")
			check("score", "2.5")
			check("deleted_at", "null")
			switch {
			case d.Dialect() == SQLite:
				check("published", "1")
				check("meta", `"{\"tags\":[\"a\"]}"`)
				check("published_at", `"2026-12-02T09:30:00.123Z"`)
			case d.Dialect().IsMySQL():
				check("published", "1")
				if d.Dialect() == MySQL {
					check("meta", `{"tags":["a"]}`) // JSON parsed (MariaDB's JSON is text)
				}
				// DATETIME keeps seconds (the ORM drops the milliseconds).
				check("published_at", `"2026-12-02T09:30:00.000Z"`)
			default:
				check("published", "true")
				check("meta", `{"tags":["a"]}`)
				check("published_at", `"2026-12-02T09:30:00.123Z"`)
			}
			created, _ := row.String("created_at")
			if len(created) != 24 || !strings.HasSuffix(created, "Z") {
				t.Errorf("created_at %q", created)
			}

			// Values the server converts (pg's untyped parameters): a number
			// into a boolean, text compared with an integer, "4" as a float.
			if _, err := d.Table(table).Where("id", "1").Update(ctx, ordered.New("published", 0, "score", "4")); err != nil {
				t.Fatal(err)
			}
			again, err := d.Table(table).Where("id", 1).First(ctx)
			if err != nil || again == nil {
				t.Fatal(err)
			}
			if v, _ := again.Get("score"); asJSON(t, v) != "4" {
				t.Errorf("score %v", v)
			}
			if v, _ := again.Get("published"); v != false && v != int64(0) {
				t.Errorf("published %v", v)
			}

			for i := 2; i <= 5; i++ {
				if _, err := d.Table(table).Insert(ctx, ordered.New("title", fmt.Sprintf("Post %d", i), "slug", fmt.Sprintf("p%d", i))); err != nil {
					t.Fatal(err)
				}
			}
			count := func(q *Query) int64 {
				t.Helper()
				n, err := q.Count(ctx)
				if err != nil {
					t.Fatal(err)
				}
				return n
			}
			if n := count(d.Table(table)); n != 5 {
				t.Errorf("count %d", n)
			}
			if n := count(d.Table(table).WhereOp("id", ">=", 3)); n != 3 {
				t.Errorf(">= %d", n)
			}
			if n := count(d.Table(table).WhereIn("slug", []any{"p2", "p4"})); n != 2 {
				t.Errorf("in %d", n)
			}
			if n := count(d.Table(table).WhereIn("slug", nil)); n != 0 {
				t.Errorf("in () %d", n)
			}
			slugs, err := d.Table(table).OrderBy("id", Desc).Offset(3).Pluck(ctx, "slug")
			if err != nil || asJSON(t, slugs) != `["p2","hello"]` {
				t.Errorf("offset: %v %v", slugs, err)
			}
			if ok, err := d.Table(table).Where("slug", "p3").Exists(ctx); !ok || err != nil {
				t.Errorf("exists %v %v", ok, err)
			}
			if ok, err := d.HasTable(ctx, table); !ok || err != nil {
				t.Errorf("HasTable %v %v", ok, err)
			}
			if ok, err := d.HasTable(ctx, "tylix_go_missing"); ok || err != nil {
				t.Errorf("HasTable(missing) %v %v", ok, err)
			}
			if cols, err := d.Columns(ctx, table); err != nil || len(cols) != 10 || cols[0] != "id" || cols[1] != "title" {
				t.Errorf("Columns %v %v", cols, err)
			}
			if _, err := d.Table(table).Insert(ctx, ordered.New("title", "Dup", "slug", "p3")); !IsUniqueViolation(err) {
				t.Errorf("unique: %v", err)
			}
			if _, err := d.Table("tylix_go_missing").Get(ctx); !IsMissingTable(err) {
				t.Errorf("missing table: %v", err)
			}
		})
	}
}

// WhereOp(col, "like", ...) matches regardless of case on every database,
// as in Node (PostgreSQL and CockroachDB use ILIKE).
func TestLikeIgnoresCaseEverywhere(t *testing.T) {
	for name, d := range databases(t) {
		t.Run(name, func(t *testing.T) {
			table := "tylix_go_like"
			fresh(t, d, table)
			for i, title := range []string{"Hello World", "HELLO there", "Goodbye"} {
				if _, err := d.Table(table).Insert(ctx, ordered.New("title", title, "slug", fmt.Sprint(i))); err != nil {
					t.Fatal(err)
				}
			}
			if n, err := d.Table(table).WhereOp("title", "like", "hello%").Count(ctx); n != 2 || err != nil {
				t.Errorf("LIKE %d %v", n, err)
			}
			if n, err := d.Table(table).WhereOp("title", "not like", "%WORLD").Count(ctx); n != 2 || err != nil {
				t.Errorf("NOT LIKE %d %v", n, err)
			}
		})
	}
}

func TestTransactions(t *testing.T) {
	for name, d := range databases(t) {
		t.Run(name, func(t *testing.T) {
			table := "tylix_go_tx"
			fresh(t, d, table)
			insert := func(ctx context.Context, slug string) error {
				_, err := d.Table(table).Insert(ctx, ordered.New("title", "T", "slug", slug))
				return err
			}
			// Committed.
			err := d.Transaction(ctx, func(ctx context.Context) error {
				if !d.InTransaction(ctx) {
					t.Error("not in the transaction")
				}
				return insert(ctx, "a")
			})
			if err != nil {
				t.Fatal(err)
			}
			// Rolled back on an error, with a nested Transaction joining.
			boom := fmt.Errorf("boom")
			err = d.Transaction(ctx, func(ctx context.Context) error {
				if err := insert(ctx, "b"); err != nil {
					return err
				}
				return d.Transaction(ctx, func(ctx context.Context) error {
					if err := insert(ctx, "c"); err != nil {
						return err
					}
					// Inside the transaction its rows are visible.
					if n, _ := d.Table(table).Count(ctx); n != 3 {
						t.Errorf("inside: %d rows", n)
					}
					return boom
				})
			})
			if err != boom {
				t.Fatalf("error: %v", err)
			}
			// Rolled back on a panic.
			func() {
				defer func() { _ = recover() }()
				_ = d.Transaction(ctx, func(ctx context.Context) error {
					_ = insert(ctx, "d")
					panic("boom")
				})
			}()
			slugs, err := d.Table(table).OrderBy("id", Asc).Pluck(ctx, "slug")
			if err != nil || asJSON(t, slugs) != `["a"]` {
				t.Errorf("after: %v %v", slugs, err)
			}
		})
	}
}

func TestOnQuery(t *testing.T) {
	d, _ := OpenSQLite(":memory:")
	defer d.Close()
	var events []QueryEvent
	d.OnQuery(func(e QueryEvent) { events = append(events, e) })
	_, _ = d.Get(ctx, "SELECT 1")
	_, _ = d.Get(ctx, "SELECT nope")
	if len(events) != 2 || events[0].Driver != "sqlite" || events[0].SQL != "SELECT 1" || events[0].Err != nil || events[1].Err == nil {
		t.Fatalf("%+v", events)
	}
}

func TestSettingsFollowLoadConfig(t *testing.T) {
	dir := t.TempDir()
	read := func(m map[string]string) Settings {
		t.Helper()
		s, err := SettingsFromEnv(env.FromMap(m), dir)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	if s := read(nil); s.Dialect != SQLite || !strings.HasSuffix(s.Filename, "database.sqlite") {
		t.Errorf("%+v", s)
	}
	if s := read(map[string]string{"DATABASE_DRIVER": "none"}); s.Dialect != SQLite {
		t.Errorf("none: %+v", s)
	}
	s := read(map[string]string{"DATABASE_DRIVER": "mariadb"})
	if s.Dialect != MariaDB || s.Port != 3306 || s.User != "root" || s.Host != "127.0.0.1" || s.Name == "" {
		t.Errorf("mariadb: %+v", s)
	}
	s = read(map[string]string{"DATABASE_DRIVER": "postgres", "DATABASE_SSL": "true", "DATABASE_NAME": "app"})
	if s.Dialect != Postgres || s.Port != 5432 || s.User != "postgres" || s.Name != "app" || s.SSL == nil || !*s.SSL {
		t.Errorf("postgres: %+v", s)
	}
	if s := read(map[string]string{"DATABASE_DRIVER": "cockroach"}); s.Port != 26257 || s.User != "root" {
		t.Errorf("cockroach: %+v", s)
	}
}

func TestMySQLTLSSettings(t *testing.T) {
	dir := t.TempDir()
	config := func(m map[string]string) (*tls.Config, error) {
		t.Helper()
		m["DATABASE_DRIVER"], m["DATABASE_HOST"] = "mysql", "db.example.com"
		s, err := SettingsFromEnv(env.FromMap(m), dir)
		if err != nil {
			t.Fatal(err)
		}
		return mysqlTLS(s)
	}
	if c, err := config(map[string]string{}); c != nil || err != nil {
		t.Errorf("no TLS unless asked: %v %v", c, err)
	}
	if c, err := config(map[string]string{"DATABASE_SSL": "false", "DATABASE_SSL_CA": "ca.pem"}); c != nil || err != nil {
		t.Errorf("DATABASE_SSL=false wins: %v %v", c, err)
	}
	c, err := config(map[string]string{"DATABASE_SSL": "true"})
	if err != nil || c == nil || c.ServerName != "db.example.com" || c.InsecureSkipVerify {
		t.Errorf("DATABASE_SSL=true checks the host: %+v %v", c, err)
	}
	if _, err := config(map[string]string{"DATABASE_SSL_CA": "missing.pem"}); err == nil {
		t.Error("a missing CA file should be refused")
	}
}

// CURRENT_TIMESTAMP goes into a column without a time zone, which is read as
// UTC, so the session has to be in UTC too, wherever the server is.
func TestServerTimesAreUTC(t *testing.T) {
	for name, d := range databases(t) {
		t.Run(name, func(t *testing.T) {
			if d.Dialect() == SQLite {
				t.Skip("SQLite's CURRENT_TIMESTAMP is always UTC")
			}
			table := "tylix_go_now"
			fresh(t, d, table)
			q := d.Quote
			if _, err := d.Run(ctx, fmt.Sprintf("INSERT INTO %s (%s, %s) VALUES ('now', CURRENT_TIMESTAMP)", q(table), q("title"), q("created_at"))); err != nil {
				t.Fatal(err)
			}
			row, err := d.Table(table).First(ctx)
			if err != nil {
				t.Fatal(err)
			}
			v, _ := row.Get("created_at")
			at, err := time.Parse(time.RFC3339, fmt.Sprint(v))
			if err != nil {
				t.Fatal(err)
			}
			if off := time.Since(at).Abs(); off > time.Minute {
				t.Errorf("CURRENT_TIMESTAMP reads as %v, %v from now", v, off.Round(time.Second))
			}
		})
	}
}
