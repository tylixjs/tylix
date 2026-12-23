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
// Drivers, all pure Go (CGO_ENABLED=0 builds a static binary):
//
//   - SQLite (github.com/ncruces/go-sqlite3), with node:sqlite's values:
//     integers and reals are numbers (int64, float64), text is the stored
//     text (DATE and DATETIME columns too: nothing is parsed), NULL is nil.
//   - MySQL and MariaDB (github.com/go-sql-driver/mysql), with mysql2's
//     values: DATETIME as an ISO time, DECIMAL as text, JSON parsed.
//   - PostgreSQL and CockroachDB (github.com/jackc/pgx/v5), with
//     node-postgres's: parameters sent as text for the server to type,
//     BIGINT and NUMERIC as text, TIMESTAMP as an ISO time, JSON parsed.
//
// Times without a zone are read as UTC, as the Node backend writes them.
package db

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"

	"go.tylix.dev/clock"
	"go.tylix.dev/ordered"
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

// HasReturning is INSERT/UPDATE ... RETURNING *: a written row comes back
// from the same statement (SQLite 3.35+, PostgreSQL, CockroachDB).
func (d Dialect) HasReturning() bool { return !d.IsMySQL() }

// Error is a database error: the driver's message, and the statement that
// failed (kept out of Error(), so responses and logs never print
// parameters by accident).
type Error struct {
	Message string
	SQL     string
	// lost is a failed connection rather than a failed statement.
	lost bool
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
	conn     driver
	dialect  Dialect
	readOnly bool

	// replica is what Replica returns (nil: no replicas); primary is set on
	// it.
	replica *DB
	primary *DB

	mu      sync.RWMutex
	onQuery []func(QueryEvent)
}

// ErrClosed is Listen's answer once the database is closed.
var ErrClosed = errors.New("db: the database is closed")

// CanListen is whether the database has LISTEN/NOTIFY: PostgreSQL does.
// CockroachDB speaks its protocol, but doesn't.
func (d *DB) CanListen() bool { return d.dialect == Postgres }

// Listen runs LISTEN on a connection of its own and calls onMessage with
// the payload of each NOTIFY on channel, until ctx is done, the connection
// is lost or the database is closed (ErrClosed). onListen is called once
// it listens. PostgreSQL only.
func (d *DB) Listen(ctx context.Context, channel string, onListen func(), onMessage func(payload string)) error {
	pool, ok := d.conn.(*pgPool)
	if !ok || !d.CanListen() {
		return newError("LISTEN needs PostgreSQL.")
	}
	return pool.listen(ctx, channel, onListen, onMessage)
}

// runner runs statements: the pool, or one transaction's connection.
type runner interface {
	query(ctx context.Context, query string, params []any, limit int) ([]Row, error)
	run(ctx context.Context, query string, params []any) (Result, error)
}

// driver is one database engine.
type driver interface {
	runner
	// begin starts a transaction on a connection of its own.
	begin(ctx context.Context) (tx, error)
	stats() PoolStats
	close() error
}

// tx is an open transaction.
type tx interface {
	runner
	commit(ctx context.Context) error
	rollback() error
}

// QueryEvent is one statement the database ran (onQuery in @tylix/orm):
// for slow-query logs and metrics.
type QueryEvent struct {
	// Context is the context the statement ran with.
	Context context.Context
	// Driver is the DATABASE_DRIVER name (sqlite, mysql, ...).
	Driver   string
	SQL      string
	Duration time.Duration
	// Err is the statement's error, if it failed.
	Err error
}

// OnQuery calls fn after every statement, with its duration. fn runs on
// the request's goroutine: keep it quick, and never let it panic.
func (d *DB) OnQuery(fn func(QueryEvent)) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.onQuery = append(d.onQuery, fn)
}

// timed runs f, reporting it to the OnQuery listeners when there are any.
func timed[T any](d *DB, ctx context.Context, query string, f func(runner) (T, error)) (T, error) {
	var target runner = d.conn
	if t := txFrom(ctx, d); t != nil {
		target = t
	}
	root := d.root()
	root.mu.RLock()
	listeners := root.onQuery
	root.mu.RUnlock()
	if len(listeners) == 0 {
		return f(target)
	}
	start := time.Now()
	out, err := f(target)
	event := QueryEvent{Context: ctx, Driver: d.dialect.Name(), SQL: query, Duration: time.Since(start), Err: err}
	for _, fn := range listeners {
		fn(event)
	}
	return out, err
}

// PoolStats is the connections a DB has open.
type PoolStats struct {
	InUse, Idle, Max int
}

// Pool is the connections open now, for metrics.
func (d *DB) Pool() PoolStats { return d.conn.stats() }

// ReadOnly is whether the database was opened read-only
// (TYLIX_DB_READ_ONLY=1): every write fails.
func (d *DB) ReadOnly() bool { return d.readOnly }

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

// args turns values as the ORM binds them: booleans as 0/1 (true and
// false on PostgreSQL, as node-postgres sends them), arrays and objects as
// JSON text (the ORM's json columns).
func (d *DB) args(params []any) ([]any, error) {
	out := make([]any, len(params))
	for i, p := range params {
		switch v := p.(type) {
		case nil, string, int64, float64:
			out[i] = v
		case bool:
			switch {
			case d.dialect.IsPostgres():
				out[i] = strconv.FormatBool(v)
			case v:
				out[i] = int64(1)
			default:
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
	bound, err := d.args(params)
	if err != nil {
		return nil, err
	}
	return timed(d, ctx, query, func(r runner) ([]Row, error) { return r.query(ctx, query, bound, limit) })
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
	bound, err := d.args(params)
	if err != nil {
		return Result{}, err
	}
	return timed(d, ctx, query, func(r runner) (Result, error) { return r.run(ctx, query, bound) })
}

// Ping returns nil when the database answers (/ready).
func (d *DB) Ping(ctx context.Context) error {
	_, err := d.Get(ctx, "SELECT 1")
	return err
}

// HasTable is whether a table exists (in the current database or schema).
func (d *DB) HasTable(ctx context.Context, table string) (bool, error) {
	var query string
	switch {
	case d.dialect == SQLite:
		query = "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?"
	case d.dialect.IsMySQL():
		query = "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?"
	default:
		query = "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ?"
	}
	row, err := d.Get(ctx, query, table)
	return row != nil, err
}

// Columns are a table's columns in table order (none when it doesn't
// exist).
func (d *DB) Columns(ctx context.Context, table string) ([]string, error) {
	var query string
	switch {
	case d.dialect == SQLite:
		query = "SELECT name FROM pragma_table_info(?)"
	case d.dialect.IsMySQL():
		query = "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? ORDER BY ordinal_position"
	default:
		query = "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? ORDER BY ordinal_position"
	}
	rows, err := d.All(ctx, query, table)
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
func (d *DB) Close() error {
	if d.replica != nil {
		_ = d.replica.conn.close()
	}
	return d.conn.close()
}

type txKey struct{ db *DB }

func txFrom(ctx context.Context, d *DB) tx {
	t, _ := ctx.Value(txKey{d.root()}).(tx)
	return t
}

// Transaction runs fn inside a transaction (transaction(fn) in the ORM):
// committed when fn returns nil, rolled back when it returns an error or
// panics. Statements see the transaction through the ctx fn receives;
// anything run with another context runs outside it. A Transaction inside
// another joins it. MySQL commits by itself before schema changes, so
// those can't be rolled back there.
func (d *DB) Transaction(ctx context.Context, fn func(ctx context.Context) error) (err error) {
	if txFrom(ctx, d) != nil {
		return fn(ctx)
	}
	t, err := d.conn.begin(ctx)
	if err != nil {
		return err
	}
	done := false
	defer func() {
		if !done {
			_ = t.rollback()
		}
	}()
	if err := fn(context.WithValue(ctx, txKey{d.root()}, t)); err != nil {
		done = true
		_ = t.rollback()
		return err
	}
	done = true
	return t.commit(ctx)
}

// Begin starts a transaction and returns a context whose statements run
// in it, and end, which commits it (commit true) or rolls it back.
// Transaction is the usual way in; Begin is for work that isn't one
// callback, such as a test that rolls back everything it did (tylixtest).
// Inside another transaction, it joins it and end does nothing.
func (d *DB) Begin(ctx context.Context) (context.Context, func(commit bool) error, error) {
	if txFrom(ctx, d) != nil {
		return ctx, func(bool) error { return nil }, nil
	}
	t, err := d.conn.begin(ctx)
	if err != nil {
		return nil, nil, err
	}
	var once sync.Once
	end := func(commit bool) (err error) {
		once.Do(func() {
			if commit {
				err = t.commit(ctx)
			} else {
				err = t.rollback()
			}
		})
		return err
	}
	return context.WithValue(ctx, txKey{d.root()}, t), end, nil
}

// InTransaction is whether ctx runs inside one of d's transactions.
func (d *DB) InTransaction(ctx context.Context) bool { return txFrom(ctx, d) != nil }

// NowISO is the current time as the ORM writes it (Date#toISOString:
// UTC, milliseconds).
func NowISO() string { return ISO(clock.Now()) }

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
