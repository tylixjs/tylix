// Package db is the app's database for the Go backend: the same settings
// as @tylix/orm (DATABASE_DRIVER, DATABASE_FILENAME, ...), the same tables
// and the same values. Rows come back as *ordered.Object with the columns
// in table order, exactly what a Node model returns, so a row reads and
// serializes the same from either backend. Times are the ISO text the ORM
// writes (see NowISO).
//
// Migrations stay with `tylix migrate` (Node), so every backend shares one
// migration history.
//
//	d, err := db.FromEnv(e, ".")
//	user, err := d.Table("users").Where("email", "ann@example.com").First(ctx)
//	id, err := d.Table("posts").Insert(ctx, ordered.New("title", "Hi"))
//
// Drivers: SQLite (github.com/ncruces/go-sqlite3: SQLite translated to
// Go, so CGO_ENABLED=0 builds a static binary). MySQL, MariaDB, PostgreSQL
// and CockroachDB follow in G4 (rfcs/0002-go-and-java-backends.md). Values
// follow node:sqlite: integers and reals are numbers (int64, float64), text
// is the stored text (DATE and DATETIME columns too: nothing is parsed),
// NULL is nil.
package db

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/tylixjs/tylix/go/ordered"
)

// Row is one row: column -> value, in the table's column order.
type Row = *ordered.Object

// Result is what a write did.
type Result struct {
	// Changes is how many rows were inserted, updated or deleted.
	Changes int64
	// LastInsertID is the id of an inserted row (0 when none).
	LastInsertID int64
}

// Dialect is which database the app uses. MariaDB speaks MySQL and
// CockroachDB speaks PostgreSQL: they share their SQL with those, as in
// the ORM.
type Dialect int

const (
	SQLite Dialect = iota
	MySQL
	MariaDB
	Postgres
	Cockroach
)

// Name is the DATABASE_DRIVER name.
func (d Dialect) Name() string {
	return [...]string{"sqlite", "mysql", "mariadb", "postgres", "cockroach"}[d]
}

// IsMySQL is MySQL or MariaDB: backtick quoting, no RETURNING.
func (d Dialect) IsMySQL() bool { return d == MySQL || d == MariaDB }

// IsPostgres is PostgreSQL or CockroachDB: $1 placeholders, RETURNING.
func (d Dialect) IsPostgres() bool { return d == Postgres || d == Cockroach }

// Error is a database error: the driver's message, and the statement that
// failed (kept out of Error(), so responses and logs never print
// parameters by accident).
type Error struct {
	Message string
	SQL     string
}

func (e *Error) Error() string { return "Database error: " + e.Message }

func newError(format string, args ...any) *Error {
	return &Error{Message: fmt.Sprintf(format, args...)}
}

// IsUniqueViolation is true when a unique index refused the row (two
// sign-ups with one email).
func IsUniqueViolation(err error) bool {
	var e *Error
	if !errors.As(err, &e) {
		return false
	}
	m := strings.ToLower(e.Message)
	return strings.Contains(m, "unique constraint") || strings.Contains(m, "duplicate entry") || strings.Contains(m, "duplicate key")
}

// IsMissingTable is true when the table doesn't exist (migrations not run).
func IsMissingTable(err error) bool {
	var e *Error
	if !errors.As(err, &e) {
		return false
	}
	m := strings.ToLower(e.Message)
	return strings.Contains(m, "no such table") ||
		strings.Contains(m, "table") && strings.Contains(m, "doesn't exist") ||
		strings.Contains(m, "relation") && strings.Contains(m, "does not exist")
}

// DB is a connection pool to the app's database. Safe for concurrent use.
type DB struct {
	conn    driver
	dialect Dialect
}

// driver is one database engine.
type driver interface {
	query(ctx context.Context, query string, params []any, limit int) ([]Row, error)
	run(ctx context.Context, query string, params []any) (Result, error)
	close() error
}

// Dialect is which database this is.
func (d *DB) Dialect() Dialect { return d.dialect }

// Quote quotes a column or table name for this database ("name", or
// `name` on MySQL).
func (d *DB) Quote(name string) string {
	if d.dialect.IsMySQL() {
		return "`" + strings.ReplaceAll(name, "`", "``") + "`"
	}
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}

// args turns values as the ORM binds them: booleans as 0/1, arrays and
// objects as JSON text (the ORM's json columns).
func args(params []any) ([]any, error) {
	out := make([]any, len(params))
	for i, p := range params {
		switch v := p.(type) {
		case nil, string, int64, float64:
			out[i] = v
		case bool:
			if v {
				out[i] = int64(1)
			} else {
				out[i] = int64(0)
			}
		case int:
			out[i] = int64(v)
		case int32:
			out[i] = int64(v)
		case uint32:
			out[i] = int64(v)
		case float32:
			out[i] = float64(v)
		case time.Time:
			out[i] = ISO(v)
		case []byte:
			out[i] = string(v)
		default:
			if n, ok := v.(interface{ Int64() (int64, error) }); ok { // json.Number
				if i64, err := n.Int64(); err == nil {
					out[i] = i64
					continue
				}
				f, err := strconv.ParseFloat(fmt.Sprint(v), 64)
				if err != nil {
					return nil, newError("parameter %d: %v", i+1, err)
				}
				out[i] = f
				continue
			}
			text, err := ordered.MarshalString(v)
			if err != nil {
				return nil, newError("parameter %d: %v", i+1, err)
			}
			out[i] = text
		}
	}
	return out, nil
}

func (d *DB) query(ctx context.Context, query string, params []any, limit int) ([]Row, error) {
	bound, err := args(params)
	if err != nil {
		return nil, err
	}
	return d.conn.query(ctx, query, bound, limit)
}

// Get is the first row of a query, or nil. Placeholders are ? on every
// database.
func (d *DB) Get(ctx context.Context, query string, params ...any) (Row, error) {
	rows, err := d.query(ctx, query, params, 1)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	return rows[0], nil
}

// All is every row of a query.
func (d *DB) All(ctx context.Context, query string, params ...any) ([]Row, error) {
	return d.query(ctx, query, params, 0)
}

// Run runs a statement that returns no rows. Without params, query may
// hold several statements (a schema), run in order.
func (d *DB) Run(ctx context.Context, query string, params ...any) (Result, error) {
	bound, err := args(params)
	if err != nil {
		return Result{}, err
	}
	return d.conn.run(ctx, query, bound)
}

// Ping returns nil when the database answers (/ready).
func (d *DB) Ping(ctx context.Context) error {
	_, err := d.Get(ctx, "SELECT 1")
	return err
}

// HasTable is whether a table exists.
func (d *DB) HasTable(ctx context.Context, table string) (bool, error) {
	row, err := d.Get(ctx, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", table)
	return row != nil, err
}

// Columns are a table's columns in table order (none when it doesn't
// exist).
func (d *DB) Columns(ctx context.Context, table string) ([]string, error) {
	rows, err := d.All(ctx, "SELECT name FROM pragma_table_info(?)", table)
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(rows))
	for _, r := range rows {
		if n, ok := r.String("name"); ok {
			names = append(names, n)
		}
	}
	return names, nil
}

// Close closes every connection.
func (d *DB) Close() error { return d.conn.close() }

// NowISO is the current time as the ORM writes it (Date#toISOString:
// UTC, milliseconds).
func NowISO() string { return ISO(time.Now()) }

// ISO is t as Date#toISOString writes it.
func ISO(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

// Int64 reads a number column whichever way the driver returned it (pg
// returns BIGINT and COUNT(*) as text).
func Int64(v any) (int64, bool) {
	switch n := v.(type) {
	case int64:
		return n, true
	case int:
		return int64(n), true
	case float64:
		return int64(n), true
	case bool:
		if n {
			return 1, true
		}
		return 0, true
	case string:
		i, err := strconv.ParseInt(strings.TrimSpace(n), 10, 64)
		return i, err == nil
	case interface{ Int64() (int64, error) }:
		i, err := n.Int64()
		return i, err == nil
	}
	return 0, false
}

// Decode reads a row into T (a struct with json tags, or a map) by its
// JSON names, as the row would be sent to a client:
//
//	post, err := db.Decode[Post](row)
func Decode[T any](row Row) (T, error) {
	var out T
	data, err := ordered.Marshal(row)
	if err != nil {
		return out, err
	}
	if err := json.Unmarshal(data, &out); err != nil {
		return out, fmt.Errorf("db: a row doesn't fit %T: %w", out, err)
	}
	return out, nil
}

// DecodeAll is Decode for every row.
func DecodeAll[T any](rows []Row) ([]T, error) {
	out := make([]T, 0, len(rows))
	for _, row := range rows {
		v, err := Decode[T](row)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, nil
}
