package db

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"testing"

	"go.tylix.dev/env"
	"go.tylix.dev/ordered"
)

func TestPreparable(t *testing.T) {
	for query, want := range map[string]bool{
		"SELECT 1":                                         true,
		"  \n(select 1) union (select 2)":                  true,
		"with a as (select 1) select 1":                    true,
		"INSERT INTO t VALUES (?)":                         true,
		"CREATE TABLE t (id int)":                          false,
		"SET search_path = x":                              false,
		"SELECT " + strings.Repeat("1", maxStatementBytes): false,
	} {
		if got := preparable(query); got != want {
			t.Errorf("preparable(%.40q) = %v", query, got)
		}
	}
	s, err := SettingsFromEnv(env.FromMap(map[string]string{"DATABASE_DRIVER": "postgres", "DATABASE_PREPARE": "false"}), t.TempDir())
	if err != nil || !s.NoPrepare {
		t.Errorf("DATABASE_PREPARE=false: %+v %v", s.NoPrepare, err)
	}
}

// Statements stay right when they are reused, when a migration changes
// their table, and when there are more than are kept.
func TestPreparedStatements(t *testing.T) {
	for name, d := range databases(t) {
		t.Run(name, func(t *testing.T) {
			table := "tylix_go_statements"
			fresh(t, d, table)
			for i := range 3 {
				if _, err := d.Table(table).Create(ctx, ordered.New("title", fmt.Sprint("t", i), "slug", fmt.Sprint("s", i))); err != nil {
					t.Fatal(err)
				}
			}
			q := d.Quote
			all := fmt.Sprintf("SELECT * FROM %s WHERE %s = ?", q(table), q("title"))
			read := func(query string, value any) Row {
				t.Helper()
				row, err := d.Get(ctx, query, value)
				if err != nil || row == nil {
					t.Fatalf("%s: %v %v", query, row, err)
				}
				return row
			}
			columns := len(read(all, "t1").Keys())
			for i := range 4 {
				title := fmt.Sprint("t", i%3)
				if got, _ := read(all, title).String("title"); got != title {
					t.Fatalf("read %s, want %s", got, title)
				}
			}

			// More statements than are kept, from several requests at once.
			var wait sync.WaitGroup
			for worker := range 4 {
				wait.Go(func() {
					for i := range 3 * maxStatements {
						n := (i + worker*7) % (maxStatements + 20)
						row, err := d.Get(ctx, fmt.Sprintf("SELECT %s, %d AS n FROM %s WHERE %s = ?", q("id"), n, q(table), q("title")), "t2")
						if err != nil {
							t.Error(err)
							return
						}
						if v, _ := row.Get("n"); asJSON(t, v) != fmt.Sprint(n) {
							t.Errorf("n = %v, want %d", v, n)
							return
						}
					}
				})
			}
			wait.Wait()

			// A migration while the server runs.
			for range 3 {
				read(all, "t1")
			}
			if _, err := d.Run(ctx, fmt.Sprintf("ALTER TABLE %s ADD COLUMN %s INTEGER", q(table), q("extra"))); err != nil {
				t.Fatal(err)
			}
			for range 3 {
				if got := len(read(all, "t1").Keys()); got != columns+1 {
					t.Fatalf("%d columns after ADD COLUMN, want %d", got, columns+1)
				}
			}

			// In a transaction, the same statements.
			err := d.Transaction(ctx, func(ctx context.Context) error {
				for i := range 3 {
					if _, err := d.Run(ctx, fmt.Sprintf("UPDATE %s SET %s = ? WHERE %s = ?", q(table), q("extra"), q("title")), i, "t0"); err != nil {
						return err
					}
				}
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			if v, _ := read(all, "t0").Get("extra"); asJSON(t, v) != "2" {
				t.Errorf("extra = %v", v)
			}

			if d.Dialect() != Postgres {
				return
			}
			// A column whose type changed: the statement's parameter had the old one.
			byExtra := fmt.Sprintf("SELECT %s FROM %s WHERE %s = ?", q("title"), q(table), q("extra"))
			for range 3 {
				read(byExtra, 2)
			}
			if _, err := d.Run(ctx, fmt.Sprintf("ALTER TABLE %s ALTER COLUMN %s TYPE TEXT", q(table), q("extra"))); err != nil {
				t.Fatal(err)
			}
			for range 3 {
				read(byExtra, "2")
			}
			// What a pooler does: the server no longer has the statements.
			c, err := d.conn.(*pgPool).pool.Acquire(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer c.Release()
			pg := c.Conn().PgConn()
			for i := range 6 {
				if i == 3 {
					if _, err := pg.Exec(ctx, "DEALLOCATE ALL").ReadAll(); err != nil {
						t.Fatal(err)
					}
				}
				rows, err := pgQuery(ctx, pg, byExtra, []any{"2"}, 0)
				if err != nil || len(rows) != 1 {
					t.Fatalf("read %d: %v %v", i, rows, err)
				}
			}
			if !pg.CustomData()[pgStatementsKey].(*pgStatements).pool.off.Load() {
				t.Error("still preparing after the server lost the statements")
			}
		})
	}
}

func BenchmarkGet(b *testing.B) {
	for name, d := range databases(b) {
		b.Run(name, func(b *testing.B) {
			for b.Loop() {
				if _, err := d.Get(context.Background(), "SELECT a.x, b.y FROM (SELECT 1 AS x) a JOIN (SELECT 1 AS k, 2 AS y) b ON b.k = a.x WHERE a.x = ?", 1); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
