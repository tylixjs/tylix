package db

import (
	"context"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/ncruces/go-sqlite3"

	"go.tylix.dev/ordered"
)

// OpenSQLite opens a SQLite database file, created when missing, as Node
// does. As node:sqlite with the ORM's SqliteAdapter: foreign keys
// enforced, WAL (readers keep reading while the queue worker or a Node CLI
// command writes), synchronous = NORMAL, and a 5 s busy timeout. ":memory:"
// is one private in-memory database. Connections open on first use.
func OpenSQLite(path string) (*DB, error) { return openSQLite(path, 8, false) }

func openSQLite(path string, size int, readOnly bool) (*DB, error) {
	if path == ":memory:" {
		size = 1 // every connection would be its own database
	}
	return &DB{conn: &sqlitePool{path: path, readOnly: readOnly, free: make(chan *sqlite3.Conn, size), slots: make(chan struct{}, size)}, dialect: SQLite, readOnly: readOnly}, nil
}

// sqlitePool hands each statement a connection of its own (a connection
// is not safe for concurrent use). It uses SQLite's own API rather than
// database/sql, whose drivers turn text in DATE and DATETIME columns into
// time.Time: node:sqlite returns the stored text, and so must this.
type sqlitePool struct {
	path     string
	readOnly bool
	free     chan *sqlite3.Conn
	slots    chan struct{} // one per open connection
	mu       sync.Mutex
	closed   bool
}

func (p *sqlitePool) open() (*sqlite3.Conn, error) {
	flags := sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE | sqlite3.OPEN_URI
	if p.readOnly && p.path != ":memory:" {
		flags = sqlite3.OPEN_READONLY | sqlite3.OPEN_URI
	}
	c, err := sqlite3.OpenFlags(p.path, flags)
	if err != nil {
		return nil, &Error{Message: err.Error()}
	}
	setup := "PRAGMA foreign_keys = ON"
	if p.readOnly {
		// The file keeps the journal mode it has. (query_only also covers an
		// in-memory database, which can't be opened read-only.)
		setup += "; PRAGMA query_only = ON"
	} else if p.path != ":memory:" {
		setup += "; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL"
	}
	err = c.BusyTimeout(5 * time.Second)
	if err == nil {
		err = c.Exec(setup)
	}
	if err != nil {
		_ = c.Close()
		return nil, &Error{Message: err.Error()}
	}
	return c, nil
}

func (p *sqlitePool) acquire(ctx context.Context) (*sqlite3.Conn, error) {
	p.mu.Lock()
	closed := p.closed
	p.mu.Unlock()
	if closed {
		return nil, &Error{Message: "the database is closed"}
	}
	select {
	case c := <-p.free:
		return c, nil
	default:
	}
	select {
	case c := <-p.free:
		return c, nil
	case p.slots <- struct{}{}:
		c, err := p.open()
		if err != nil {
			<-p.slots
		}
		return c, err
	case <-ctx.Done():
		return nil, &Error{Message: ctx.Err().Error()}
	}
}

func (p *sqlitePool) release(c *sqlite3.Conn) {
	c.SetInterrupt(context.Background())
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		_ = c.Close()
		<-p.slots
		return
	}
	p.free <- c
}

func (p *sqlitePool) stats() PoolStats {
	idle := len(p.free)
	return PoolStats{InUse: max(len(p.slots)-idle, 0), Idle: idle, Max: cap(p.slots)}
}

func (p *sqlitePool) close() error {
	p.mu.Lock()
	p.closed = true
	p.mu.Unlock()
	for {
		select {
		case c := <-p.free:
			_ = c.Close()
			<-p.slots
		default:
			return nil
		}
	}
}

// prepare binds params to the first statement of query.
func prepare(c *sqlite3.Conn, query string, params []any) (*sqlite3.Stmt, string, error) {
	stmt, tail, err := c.Prepare(query)
	if err != nil {
		return nil, "", &Error{Message: err.Error(), SQL: query}
	}
	if stmt == nil { // only whitespace or comments
		return nil, tail, nil
	}
	for i, v := range params {
		n := i + 1
		switch v := v.(type) {
		case nil:
			err = stmt.BindNull(n)
		case int64:
			err = stmt.BindInt64(n, v)
		case float64:
			err = stmt.BindFloat(n, v)
		case string:
			err = stmt.BindText(n, v)
		}
		if err != nil {
			_ = stmt.Close()
			return nil, "", &Error{Message: err.Error(), SQL: query}
		}
	}
	return stmt, tail, nil
}

func (p *sqlitePool) query(ctx context.Context, query string, params []any, limit int) ([]Row, error) {
	c, err := p.acquire(ctx)
	if err != nil {
		return nil, err
	}
	defer p.release(c)
	return sqliteQuery(ctx, c, query, params, limit)
}

func (p *sqlitePool) run(ctx context.Context, query string, params []any) (Result, error) {
	c, err := p.acquire(ctx)
	if err != nil {
		return Result{}, err
	}
	defer p.release(c)
	return sqliteRun(ctx, c, query, params)
}

// begin holds a connection for the transaction. BEGIN IMMEDIATE takes the
// write lock up front: with several connections, a transaction that reads
// and then writes could otherwise fail at its first write.
func (p *sqlitePool) begin(ctx context.Context) (tx, error) {
	c, err := p.acquire(ctx)
	if err != nil {
		return nil, err
	}
	begin := "BEGIN IMMEDIATE"
	if p.readOnly {
		begin = "BEGIN" // there is no write lock to take
	}
	if _, err := sqliteRun(ctx, c, begin, nil); err != nil {
		p.release(c)
		return nil, err
	}
	return &sqliteTx{pool: p, conn: c}, nil
}

type sqliteTx struct {
	pool *sqlitePool
	conn *sqlite3.Conn
	once sync.Once
}

func (t *sqliteTx) query(ctx context.Context, query string, params []any, limit int) ([]Row, error) {
	return sqliteQuery(ctx, t.conn, query, params, limit)
}

func (t *sqliteTx) run(ctx context.Context, query string, params []any) (Result, error) {
	return sqliteRun(ctx, t.conn, query, params)
}

func (t *sqliteTx) end(statement string) error {
	err := errors.New("db: the transaction is over")
	t.once.Do(func() {
		_, err = sqliteRun(context.Background(), t.conn, statement, nil)
		if err != nil && statement == "COMMIT" {
			_, _ = sqliteRun(context.Background(), t.conn, "ROLLBACK", nil)
		}
		t.pool.release(t.conn)
	})
	return err
}

func (t *sqliteTx) commit(context.Context) error { return t.end("COMMIT") }
func (t *sqliteTx) rollback() error              { return t.end("ROLLBACK") }

func sqliteQuery(ctx context.Context, c *sqlite3.Conn, query string, params []any, limit int) ([]Row, error) {
	c.SetInterrupt(ctx)
	defer c.SetInterrupt(context.Background())
	stmt, _, err := prepare(c, query, params)
	if err != nil || stmt == nil {
		return nil, err
	}
	defer stmt.Close()
	n := stmt.ColumnCount()
	names := make([]string, n)
	for i := range names {
		names[i] = stmt.ColumnName(i)
	}
	var out []Row
	for (limit == 0 || len(out) < limit) && stmt.Step() {
		row := &ordered.Object{}
		for i, name := range names {
			switch stmt.ColumnType(i) {
			case sqlite3.INTEGER:
				row.Set(name, stmt.ColumnInt64(i))
			case sqlite3.FLOAT:
				row.Set(name, stmt.ColumnFloat(i))
			case sqlite3.NULL:
				row.Set(name, nil)
			default: // TEXT; BLOBs as text (the ORM never writes them)
				row.Set(name, strings.ToValidUTF8(stmt.ColumnText(i), "�"))
			}
		}
		out = append(out, row)
	}
	if err := stmt.Err(); err != nil {
		return nil, &Error{Message: err.Error(), SQL: query}
	}
	return out, nil
}

func sqliteRun(ctx context.Context, c *sqlite3.Conn, query string, params []any) (Result, error) {
	c.SetInterrupt(ctx)
	defer c.SetInterrupt(context.Background())
	var result Result
	for rest := query; strings.TrimSpace(rest) != ""; {
		stmt, tail, err := prepare(c, rest, params)
		if err != nil {
			return Result{}, err
		}
		if stmt == nil {
			break
		}
		err = stmt.Exec()
		_ = stmt.Close()
		if err != nil {
			return Result{}, &Error{Message: err.Error(), SQL: query}
		}
		result.Changes = c.Changes()
		if id := c.LastInsertRowID(); id != 0 && strings.HasPrefix(strings.ToUpper(strings.TrimSpace(rest)), "INSERT") {
			result.LastInsertID = id
		}
		if len(params) > 0 {
			break // one statement takes the params
		}
		rest = tail
	}
	return result, nil
}
