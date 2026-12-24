package db

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"database/sql"
	sqldriver "database/sql/driver"
	"errors"
	"fmt"
	"math"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/go-sql-driver/mysql"

	"go.tylix.dev/ordered"
)

// MySQL and MariaDB, with mysql2's values (the ORM's MysqlAdapter).

func openMySQL(s Settings) (*DB, error) {
	cfg := mysql.NewConfig()
	cfg.Net = "tcp"
	cfg.Addr = fmt.Sprintf("%s:%d", s.Host, s.Port)
	cfg.User = s.User
	cfg.Passwd = s.Password
	cfg.DBName = s.Name
	// mysql2's defaults: utf8mb4 (its UTF8MB4_UNICODE_CI, sent in the
	// handshake), times as written (read as UTC here, as the Node backend
	// writes them), affected rows counting the rows a WHERE matched
	// (CLIENT_FOUND_ROWS).
	cfg.Collation = "utf8mb4_unicode_ci"
	cfg.ParseTime = false
	cfg.Loc = time.UTC
	cfg.ClientFoundRows = true
	// A schema without parameters may hold several statements (Run).
	cfg.MultiStatements = true
	cfg.AllowNativePasswords = true
	tlsConfig, err := mysqlTLS(s)
	if err != nil {
		return nil, err
	}
	cfg.TLS = tlsConfig
	if s.isReplica {
		cfg.Timeout = replicaConnectTimeout
	}
	connector, err := mysql.NewConnector(cfg)
	if err != nil {
		return nil, newError("%v", err)
	}
	// Times are UTC, also the ones the server fills in: CURRENT_TIMESTAMP,
	// NOW(), and TIMESTAMP columns, which it converts to the session's zone.
	session := []string{"SET time_zone = '+00:00'"}
	if ms := s.QueryTimeout.Milliseconds(); ms > 0 {
		if s.Dialect == MariaDB {
			session = append(session, "SET SESSION max_statement_time = "+strconv.FormatFloat(float64(ms)/1000, 'f', -1, 64))
		} else {
			// MySQL has a limit for SELECT only.
			session = append(session, fmt.Sprintf("SET SESSION max_execution_time = %d", ms))
		}
	}
	if s.ReadOnly {
		session = append(session, "SET SESSION TRANSACTION READ ONLY")
	}
	pool := sql.OpenDB(sessionConnector{connector, session})
	size := 10
	if s.PoolMax > 0 {
		size = s.PoolMax
	}
	pool.SetMaxOpenConns(size)
	pool.SetMaxIdleConns(size)
	// Servers close idle connections (wait_timeout, 8 hours by default);
	// renew them well before that.
	pool.SetConnMaxIdleTime(5 * time.Minute)
	return &DB{conn: &mysqlPool{pool: pool, statements: newMySQLStatements(pool, !s.NoPrepare)}, dialect: s.Dialect, readOnly: s.ReadOnly}, nil
}

// sessionConnector sets up every new connection's session. A connection
// whose setup fails is closed, never used.
type sessionConnector struct {
	sqldriver.Connector
	statements []string
}

func (c sessionConnector) Connect(ctx context.Context) (sqldriver.Conn, error) {
	conn, err := c.Connector.Connect(ctx)
	if err != nil {
		return nil, err
	}
	exec, ok := conn.(sqldriver.ExecerContext)
	if !ok {
		_ = conn.Close()
		return nil, errors.New("db: the MySQL driver can't set up a session")
	}
	for _, statement := range c.statements {
		if _, err := exec.ExecContext(ctx, statement, nil); err != nil {
			_ = conn.Close()
			return nil, err
		}
	}
	return conn, nil
}

// mysqlTLS is the TLS setup of DATABASE_SSL and DATABASE_SSL_CA, with the
// certificate and host name checked, or nil for a connection without TLS.
func mysqlTLS(s Settings) (*tls.Config, error) {
	if s.SSL != nil && !*s.SSL || s.SSL == nil && s.SSLCA == "" {
		return nil, nil
	}
	cfg := &tls.Config{ServerName: s.Host, MinVersion: tls.VersionTLS12}
	if s.SSLCA != "" {
		pem, err := os.ReadFile(s.SSLCA)
		if err != nil {
			return nil, newError("can't read DATABASE_SSL_CA: %v", err)
		}
		cfg.RootCAs = x509.NewCertPool()
		if !cfg.RootCAs.AppendCertsFromPEM(pem) {
			return nil, newError("DATABASE_SSL_CA (%s) holds no PEM certificate", s.SSLCA)
		}
	}
	return cfg, nil
}

// queryer is a pool, a connection or a transaction.
type queryer interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

type mysqlPool struct {
	pool       *sql.DB
	statements *mysqlStatements
}

// mysqlStatements are the pool's prepared statements, by their SQL.
// database/sql prepares each on the connections it is used on. Without
// them, a query with values is prepared, run and closed every time: three
// messages to the server instead of one.
type mysqlStatements struct {
	pool *sql.DB
	mu   sync.Mutex
	lru  *lru[*sql.Stmt] // nil: turned off
}

func newMySQLStatements(pool *sql.DB, on bool) *mysqlStatements {
	s := &mysqlStatements{pool: pool}
	if on {
		s.lru = newLRU[*sql.Stmt](maxStatements)
	}
	return s
}

// get is the prepared statement for query, or nil to run it as it is.
func (s *mysqlStatements) get(ctx context.Context, query string, params []any) *sql.Stmt {
	// Without values there is nothing to prepare: it is sent as text.
	if s.lru == nil || len(params) == 0 || !preparable(query) {
		return nil
	}
	s.mu.Lock()
	entry, seen, out := s.lru.use(query)
	stmt, prepared := entry.stmt, entry.prepared
	s.mu.Unlock()
	if out != nil && out.prepared {
		// Closed once the queries still using it are done.
		_ = out.stmt.Close()
	}
	if prepared || !seen {
		return stmt
	}
	stmt, err := s.pool.PrepareContext(ctx, query)
	if err != nil {
		return nil // running it gives the error
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if now, ok := s.lru.items[query]; ok && !now.Value.(*lruEntry[*sql.Stmt]).prepared {
		e := now.Value.(*lruEntry[*sql.Stmt])
		e.stmt, e.prepared = stmt, true
		return stmt
	}
	// Another request prepared it meanwhile, or it is already forgotten.
	_ = stmt.Close()
	return nil
}

func (p *mysqlPool) query(ctx context.Context, query string, params []any, limit int) ([]Row, error) {
	return mysqlQuery(ctx, mysqlQueryer{q: p.pool, stmt: p.statements.get(ctx, query, params)}, query, params, limit)
}

func (p *mysqlPool) run(ctx context.Context, query string, params []any) (Result, error) {
	return mysqlRun(ctx, mysqlQueryer{q: p.pool, stmt: p.statements.get(ctx, query, params)}, query, params)
}

func (p *mysqlPool) begin(ctx context.Context) (tx, error) {
	t, err := p.pool.BeginTx(ctx, nil)
	if err != nil {
		return nil, mysqlError(err, "BEGIN")
	}
	return &mysqlTx{tx: t, statements: p.statements}, nil
}

func (p *mysqlPool) stats() PoolStats {
	s := p.pool.Stats()
	return PoolStats{InUse: s.InUse, Idle: s.Idle, Max: s.MaxOpenConnections}
}

func (p *mysqlPool) close() error { return p.pool.Close() }

type mysqlTx struct {
	tx         *sql.Tx
	statements *mysqlStatements
}

// queryer uses a statement that is already prepared. It prepares none:
// that takes a connection of its own, and with every connection in a
// transaction that waits for one, none would get further.
func (t *mysqlTx) queryer(ctx context.Context, query string, params []any) queryer {
	if stmt := t.statements.ready(query, params); stmt != nil {
		return mysqlQueryer{q: t.tx, stmt: t.tx.StmtContext(ctx, stmt)}
	}
	return t.tx
}

func (s *mysqlStatements) ready(query string, params []any) *sql.Stmt {
	if s.lru == nil || len(params) == 0 {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if e, ok := s.lru.items[query]; ok {
		s.lru.order.MoveToFront(e)
		return e.Value.(*lruEntry[*sql.Stmt]).stmt
	}
	return nil
}

// mysqlQueryer runs a query with its prepared statement, if it has one.
type mysqlQueryer struct {
	q    queryer
	stmt *sql.Stmt
}

// closedStatement is database/sql's error, checked before anything is
// sent: another request's statement took this one's place in the meantime.
func closedStatement(err error) bool {
	return err != nil && err.Error() == "sql: statement is closed"
}

func (m mysqlQueryer) QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	if m.stmt != nil {
		if rows, err := m.stmt.QueryContext(ctx, args...); !closedStatement(err) {
			return rows, err
		}
	}
	return m.q.QueryContext(ctx, query, args...)
}

func (m mysqlQueryer) ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error) {
	if m.stmt != nil {
		if res, err := m.stmt.ExecContext(ctx, args...); !closedStatement(err) {
			return res, err
		}
	}
	return m.q.ExecContext(ctx, query, args...)
}

func (t *mysqlTx) query(ctx context.Context, query string, params []any, limit int) ([]Row, error) {
	return mysqlQuery(ctx, t.queryer(ctx, query, params), query, params, limit)
}

func (t *mysqlTx) run(ctx context.Context, query string, params []any) (Result, error) {
	return mysqlRun(ctx, t.queryer(ctx, query, params), query, params)
}

func (t *mysqlTx) commit(context.Context) error {
	if err := t.tx.Commit(); err != nil {
		return mysqlError(err, "COMMIT")
	}
	return nil
}

func (t *mysqlTx) rollback() error {
	if err := t.tx.Rollback(); err != nil && !errors.Is(err, sql.ErrTxDone) {
		return mysqlError(err, "ROLLBACK")
	}
	return nil
}

func mysqlError(err error, query string) error {
	var e *Error
	if errors.As(err, &e) {
		return err
	}
	return &Error{Message: err.Error(), SQL: query, lost: isConnectionError(err)}
}

// mysqlParams: ISO UTC times as DATETIME text (toMysqlDateTime).
func mysqlParams(params []any) []any {
	out := make([]any, len(params))
	for i, p := range params {
		if s, ok := p.(string); ok {
			out[i] = mysqlDateTime(s)
		} else {
			out[i] = p
		}
	}
	return out
}

func mysqlQuery(ctx context.Context, q queryer, query string, params []any, limit int) ([]Row, error) {
	rows, err := q.QueryContext(ctx, query, mysqlParams(params)...)
	if err != nil {
		return nil, mysqlError(err, query)
	}
	defer rows.Close()
	types, err := rows.ColumnTypes()
	if err != nil {
		return nil, mysqlError(err, query)
	}
	values := make([]any, len(types))
	targets := make([]any, len(types))
	for i := range values {
		targets[i] = &values[i]
	}
	var out []Row
	for (limit == 0 || len(out) < limit) && rows.Next() {
		if err := rows.Scan(targets...); err != nil {
			return nil, mysqlError(err, query)
		}
		row := &ordered.Object{}
		for i, t := range types {
			row.Set(t.Name(), mysqlValue(t.DatabaseTypeName(), values[i]))
		}
		out = append(out, row)
	}
	if err := rows.Err(); err != nil {
		return nil, mysqlError(err, query)
	}
	return out, nil
}

func mysqlRun(ctx context.Context, q queryer, query string, params []any) (Result, error) {
	res, err := q.ExecContext(ctx, query, mysqlParams(params)...)
	if err != nil {
		return Result{}, mysqlError(err, query)
	}
	var r Result
	r.Changes, _ = res.RowsAffected()
	r.LastInsertID, _ = res.LastInsertId()
	return r, nil
}

// mysqlValue is mysql2's value for a column of type typ (DatabaseTypeName:
// INT, UNSIGNED BIGINT, DATETIME, ...). The driver gives int64, uint64,
// float32/float64 or []byte (text), whichever protocol ran the statement.
func mysqlValue(typ string, v any) any {
	if v == nil {
		return nil
	}
	text := func() string {
		switch t := v.(type) {
		case []byte:
			return string(t)
		case string:
			return t
		case time.Time:
			return t.UTC().Format("2006-01-02 15:04:05.000")
		}
		return fmt.Sprint(v)
	}
	base := strings.TrimPrefix(typ, "UNSIGNED ")
	switch base {
	// TINYINT(1) is a number in mysql2, not a boolean.
	case "TINYINT", "SMALLINT", "MEDIUMINT", "INT", "INTEGER", "BIGINT", "YEAR":
		switch n := v.(type) {
		case int64:
			return n
		case uint64:
			if n <= math.MaxInt64 {
				return int64(n)
			}
			return float64(n)
		}
		s := text()
		if i, err := strconv.ParseInt(s, 10, 64); err == nil {
			return i
		}
		if f, err := strconv.ParseFloat(s, 64); err == nil {
			return f
		}
		return s
	case "FLOAT", "DOUBLE", "REAL":
		switch n := v.(type) {
		case float64:
			return n
		case float32:
			return float64(n)
		}
		s := text()
		bits := 64
		if base == "FLOAT" {
			bits = 32
		}
		if f, err := strconv.ParseFloat(s, bits); err == nil {
			return f
		}
		return s
	case "DECIMAL", "NEWDECIMAL":
		// mysql2 returns DECIMAL as text (decimalNumbers: false).
		return text()
	case "DATETIME", "TIMESTAMP", "DATE":
		// An invalid time (0000-00-00) is an Invalid Date in mysql2,
		// which JSON writes as null.
		if ms, ok := MsFromISO(text()); ok {
			return ISOFromMs(ms)
		}
		return nil
	case "JSON":
		// mysql2 parses JSON columns.
		s := text()
		parsed, err := ordered.Decode([]byte(s))
		if err != nil {
			return s
		}
		return parsed
	}
	return strings.ToValidUTF8(text(), "�")
}
