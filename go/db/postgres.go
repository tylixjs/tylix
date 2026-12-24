package db

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"go.tylix.dev/ordered"
)

// PostgreSQL and CockroachDB, with node-postgres's values (the ORM's
// PostgresAdapter). As node-postgres does, every parameter goes as text
// with no type, so the server decides what each one is from where it
// appears ('1' into a boolean column is true, '7' compared with an
// integer column is 7), and every value comes back as text, parsed as
// pg-types parses it.

// cockroachSession is what the CockroachAdapter sets on each connection:
// SERIAL ids count 1, 2, 3 from a sequence (not 64-bit unique_rowid()
// values), INT is 4 bytes as on PostgreSQL, and change() migrations may
// alter a column's type.
var cockroachSession = []string{
	"SET serial_normalization = 'sql_sequence'",
	"SET default_int_size = 4",
	"SET enable_experimental_alter_column_type_general = true",
}

func openPostgres(s Settings) (*DB, error) {
	raw := s.URL
	if raw == "" {
		u := url.URL{
			Scheme: "postgres",
			User:   url.UserPassword(s.User, s.Password),
			Host:   net.JoinHostPort(s.Host, strconv.Itoa(s.Port)),
			Path:   "/" + s.Name,
		}
		raw = u.String()
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil, newError("DATABASE_URL isn't a usable PostgreSQL URL: %v", err)
	}
	if s.isReplica {
		u.Host = net.JoinHostPort(s.Host, strconv.Itoa(s.Port))
	}
	q := u.Query()
	switch {
	case s.SSL != nil && *s.SSL:
		// node-postgres's ssl: true: TLS with the certificate checked.
		q.Set("sslmode", "verify-full")
	case s.SSL != nil:
		q.Set("sslmode", "disable")
	case !q.Has("sslmode"):
		// node-postgres doesn't use TLS unless asked to.
		q.Set("sslmode", "disable")
	}
	u.RawQuery = q.Encode()
	cfg, err := pgxpool.ParseConfig(u.String())
	if err != nil {
		return nil, newError("DATABASE_URL isn't a usable PostgreSQL URL: %v", err)
	}
	cfg.MaxConns = 10
	if s.PoolMax > 0 {
		cfg.MaxConns = int32(min(s.PoolMax, math.MaxInt32))
	}
	cfg.MinConns = 0
	if s.isReplica {
		cfg.ConnConfig.ConnectTimeout = replicaConnectTimeout
	}
	cfg.MaxConnIdleTime = 5 * time.Minute
	// Times are UTC, also the ones the server fills in (CURRENT_TIMESTAMP).
	cfg.ConnConfig.RuntimeParams["timezone"] = "UTC"
	var session []string
	if s.Dialect == Cockroach {
		session = append(session, cockroachSession...)
	}
	if s.QueryTimeout > 0 {
		session = append(session, fmt.Sprintf("SET statement_timeout = %d", s.QueryTimeout.Milliseconds()))
	}
	if s.ReadOnly {
		session = append(session, "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY")
	}
	prepare := &preparing{}
	prepare.off.Store(s.NoPrepare)
	// A connection whose setup fails is closed, never used.
	cfg.AfterConnect = func(ctx context.Context, c *pgx.Conn) error {
		c.PgConn().CustomData()[pgStatementsKey] = &pgStatements{pool: prepare, lru: newLRU[string](maxStatements)}
		for _, statement := range session {
			if _, err := c.Exec(ctx, statement); err != nil {
				return err
			}
		}
		return nil
	}
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		return nil, newError("%v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &DB{conn: &pgPool{pool: pool, open: ctx, cancel: cancel}, dialect: s.Dialect, readOnly: s.ReadOnly}, nil
}

type pgPool struct {
	pool *pgxpool.Pool
	// open is done once the database is closed: listeners stop.
	open   context.Context
	cancel context.CancelFunc
}

// listen runs LISTEN on a connection of its own, outside the pool.
func (p *pgPool) listen(ctx context.Context, channel string, onListen func(), onMessage func(payload string)) error {
	if p.open.Err() != nil {
		return ErrClosed
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	defer context.AfterFunc(p.open, cancel)()
	conn, err := pgx.ConnectConfig(ctx, p.pool.Config().ConnConfig)
	if err != nil {
		return pgError(err, "LISTEN")
	}
	defer func() {
		closing, done := context.WithTimeout(context.Background(), time.Second)
		defer done()
		_ = conn.Close(closing)
	}()
	if _, err := conn.Exec(ctx, "LISTEN "+pgx.Identifier{channel}.Sanitize()); err != nil {
		return pgError(err, "LISTEN")
	}
	onListen()
	for {
		n, err := conn.WaitForNotification(ctx)
		if err != nil {
			if p.open.Err() != nil {
				return ErrClosed
			}
			return pgError(err, "LISTEN")
		}
		onMessage(n.Payload)
	}
}

func (p *pgPool) acquire(ctx context.Context, query string) (*pgxpool.Conn, error) {
	c, err := p.pool.Acquire(ctx)
	if err != nil {
		return nil, pgError(err, query)
	}
	return c, nil
}

func (p *pgPool) query(ctx context.Context, query string, params []any, limit int) ([]Row, error) {
	c, err := p.acquire(ctx, query)
	if err != nil {
		return nil, err
	}
	defer c.Release()
	return pgQuery(ctx, c.Conn().PgConn(), query, params, limit)
}

func (p *pgPool) run(ctx context.Context, query string, params []any) (Result, error) {
	c, err := p.acquire(ctx, query)
	if err != nil {
		return Result{}, err
	}
	defer c.Release()
	return pgRun(ctx, c.Conn().PgConn(), query, params)
}

func (p *pgPool) begin(ctx context.Context) (tx, error) {
	c, err := p.acquire(ctx, "BEGIN")
	if err != nil {
		return nil, err
	}
	if err := c.Conn().PgConn().Exec(ctx, "BEGIN").Close(); err != nil {
		c.Release()
		return nil, pgError(err, "BEGIN")
	}
	return &pgTx{conn: c}, nil
}

func (p *pgPool) stats() PoolStats {
	s := p.pool.Stat()
	return PoolStats{InUse: int(s.AcquiredConns()), Idle: int(s.IdleConns()), Max: int(s.MaxConns())}
}

func (p *pgPool) close() error {
	p.cancel()
	p.pool.Close()
	return nil
}

type pgTx struct {
	conn *pgxpool.Conn
	once sync.Once
}

func (t *pgTx) query(ctx context.Context, query string, params []any, limit int) ([]Row, error) {
	return pgQuery(ctx, t.conn.Conn().PgConn(), query, params, limit)
}

func (t *pgTx) run(ctx context.Context, query string, params []any) (Result, error) {
	return pgRun(ctx, t.conn.Conn().PgConn(), query, params)
}

func (t *pgTx) end(ctx context.Context, statement string) error {
	err := errors.New("db: the transaction is over")
	t.once.Do(func() {
		pg := t.conn.Conn().PgConn()
		err = pg.Exec(ctx, statement).Close()
		if err != nil {
			err = pgError(err, statement)
			_ = pg.Exec(context.Background(), "ROLLBACK").Close()
		}
		t.conn.Release()
	})
	return err
}

func (t *pgTx) commit(ctx context.Context) error { return t.end(ctx, "COMMIT") }
func (t *pgTx) rollback() error                  { return t.end(context.Background(), "ROLLBACK") }

// pgError keeps the server's message as node-postgres reports it
// ("duplicate key value violates unique constraint ...").
func pgError(err error, query string) error {
	var e *Error
	if errors.As(err, &e) {
		return err
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		return &Error{Message: pgErr.Message, SQL: query, lost: isConnectionError(err)}
	}
	return &Error{Message: err.Error(), SQL: query, lost: isConnectionError(err)}
}

// pgParams is the text node-postgres sends for each value (prepareValue).
func pgParams(params []any) [][]byte {
	out := make([][]byte, len(params))
	for i, p := range params {
		switch v := p.(type) {
		case nil:
			out[i] = nil
		case string:
			out[i] = []byte(v)
		case int64:
			out[i] = strconv.AppendInt(nil, v, 10)
		case float64:
			out[i] = []byte(ordered.FormatNumber(v))
		default:
			text, _ := ordered.MarshalString(v)
			out[i] = []byte(text)
		}
	}
	return out
}

const pgStatementsKey = "tylix.statements"

// pgStatements are one connection's prepared statements, by their SQL. A
// connection is used by one goroutine at a time.
type pgStatements struct {
	pool *preparing
	lru  *lru[string] // the statement's name on the server
}

// named is the prepared statement for sql, or "" to run it unprepared.
func (p *pgStatements) named(ctx context.Context, pg *pgconn.PgConn, sql string) (string, error) {
	if p == nil || p.pool.off.Load() || !preparable(sql) {
		return "", nil
	}
	entry, seen, out := p.lru.use(sql)
	if out != nil && out.prepared {
		if err := pg.Deallocate(ctx, out.stmt); err != nil {
			return "", err
		}
	}
	if entry.prepared || !seen {
		return entry.stmt, nil
	}
	// Named by its text: behind a pooler, where another client's statement
	// may be on this connection, a name never means another statement.
	sum := sha256.Sum256([]byte(sql))
	name := "tylix_" + hex.EncodeToString(sum[:16])
	idle := pg.TxStatus() == 'I'
	if _, err := pg.Prepare(ctx, name, sql, nil); err != nil {
		p.lru.remove(sql)
		if pgCode(err) == "42P05" { // it exists already: a pooler
			p.pool.disable()
			if idle {
				return "", nil
			}
		}
		return "", err
	}
	entry.stmt, entry.prepared = name, true
	return name, nil
}

func (p *preparing) disable() {
	p.off.Store(true)
	p.once.Do(func() {
		slog.Warn("PostgreSQL doesn't keep this server's prepared statements (PgBouncer in transaction mode before 1.21?). Statements run unprepared from now on; DATABASE_PREPARE=false does so from the start.")
	})
}

func pgCode(err error) string {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		return pgErr.Code
	}
	return ""
}

// pgExec runs sql, prepared when it was seen before, and gives its result
// to read, which returns the result's error.
func pgExec(ctx context.Context, pg *pgconn.PgConn, sql string, params []any, read func(*pgconn.ResultReader) error) error {
	values := pgParams(params)
	statements, _ := pg.CustomData()[pgStatementsKey].(*pgStatements)
	name, err := statements.named(ctx, pg, sql)
	if err != nil {
		return err
	}
	if name != "" {
		idle := pg.TxStatus() == 'I'
		err := read(pg.ExecPrepared(ctx, name, values, nil, nil))
		code := pgCode(err)
		// 26000: the server doesn't have the statement (a pooler, or
		// DEALLOCATE ALL). 0A000 and class 42, for a statement that was fine
		// when it was prepared: a migration changed its tables since.
		if code != "26000" && code != "0A000" && !strings.HasPrefix(code, "42") {
			return err
		}
		statements.lru.remove(sql)
		if code == "26000" {
			statements.pool.disable()
		}
		if !idle {
			return err // the transaction has failed
		}
		if code != "26000" {
			if err := pg.Deallocate(ctx, name); err != nil {
				return err
			}
		}
		// It failed as a whole, so running it again repeats nothing.
	}
	return read(pg.ExecParams(ctx, sql, values, nil, nil, nil))
}

func pgQuery(ctx context.Context, pg *pgconn.PgConn, query string, params []any, limit int) ([]Row, error) {
	var out []Row
	err := pgExec(ctx, pg, positional(query), params, func(rr *pgconn.ResultReader) error {
		out = nil
		fields := rr.FieldDescriptions()
		for rr.NextRow() {
			if limit > 0 && len(out) >= limit {
				continue // read to the end, so the connection is ready again
			}
			out = append(out, pgRow(fields, rr.Values()))
		}
		_, err := rr.Close()
		return err
	})
	if err != nil {
		return nil, pgError(err, query)
	}
	return out, nil
}

func pgRow(fields []pgconn.FieldDescription, values [][]byte) Row {
	row := &ordered.Object{}
	for i, f := range fields {
		var v any
		if values[i] != nil {
			v = pgValue(f.DataTypeOID, string(values[i]))
		}
		row.Set(f.Name, v)
	}
	return row
}

func pgRun(ctx context.Context, pg *pgconn.PgConn, query string, params []any) (Result, error) {
	sql := positional(returningID(query))
	withRows := returning.MatchString(sql)
	var results []*pgconn.Result
	if len(params) == 0 {
		// The simple protocol: a schema may hold several statements.
		all, err := pg.Exec(ctx, sql).ReadAll()
		if err != nil {
			return Result{}, pgError(err, query)
		}
		results = all
	} else {
		err := pgExec(ctx, pg, sql, params, func(rr *pgconn.ResultReader) error {
			r := rr.Read()
			results = []*pgconn.Result{r}
			return r.Err
		})
		if err != nil {
			return Result{}, pgError(err, query)
		}
	}
	if len(results) == 0 {
		return Result{}, nil
	}
	last := results[len(results)-1]
	if !withRows {
		return Result{Changes: last.CommandTag.RowsAffected()}, nil
	}
	out := Result{Changes: int64(len(last.Rows))}
	if len(last.Rows) > 0 {
		if id, ok := pgRow(last.FieldDescriptions, last.Rows[0]).Get("id"); ok {
			out.LastInsertID, _ = Int64(id)
		}
	}
	return out, nil
}

// pgValue is pg-types' value for the text of a column of type oid.
func pgValue(oid uint32, text string) any {
	switch oid {
	case pgtype.BoolOID:
		return text == "t"
	case pgtype.Int2OID, pgtype.Int4OID, pgtype.OIDOID:
		if n, err := strconv.ParseInt(text, 10, 64); err == nil {
			return n
		}
		return text
	case pgtype.Int8OID, pgtype.NumericOID:
		// Too big for a JavaScript number: node-postgres returns text.
		return text
	case pgtype.Float4OID, pgtype.Float8OID:
		f, err := strconv.ParseFloat(text, 64)
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return nil // NaN and Infinity are null in JSON
		}
		return f
	case pgtype.TimestampOID, pgtype.DateOID:
		if ms, ok := MsFromISO(text); ok {
			return ISOFromMs(ms)
		}
		return nil // infinity, BC dates: an Invalid Date
	case pgtype.TimestamptzOID:
		if ms, ok := pgInstant(text); ok {
			return ISOFromMs(ms)
		}
		return nil
	case pgtype.JSONOID, pgtype.JSONBOID:
		if v, err := ordered.Decode([]byte(text)); err == nil {
			return v
		}
		return text
	case pgtype.ByteaOID:
		if b, err := hex.DecodeString(strings.TrimPrefix(text, `\x`)); err == nil {
			return strings.ToValidUTF8(string(b), "�")
		}
		return text
	case pgtype.TextArrayOID, pgtype.VarcharArrayOID, pgtype.BPCharArrayOID, pgtype.NameArrayOID,
		pgtype.UUIDArrayOID, pgtype.Int8ArrayOID, pgtype.NumericArrayOID:
		return pgArray(text, func(s string) any { return s })
	case pgtype.Int2ArrayOID, pgtype.Int4ArrayOID:
		return pgArray(text, func(s string) any { return pgValue(pgtype.Int4OID, s) })
	case pgtype.Float4ArrayOID, pgtype.Float8ArrayOID:
		return pgArray(text, func(s string) any { return pgValue(pgtype.Float8OID, s) })
	case pgtype.BoolArrayOID:
		return pgArray(text, func(s string) any { return s == "t" })
	}
	return strings.ToValidUTF8(text, "�")
}

// pgInstant reads timestamptz text (2026-12-02 09:30:00.123+05:30) as
// milliseconds since the epoch.
func pgInstant(text string) (int64, bool) {
	// The zone starts at the last + or - after the date.
	i := strings.LastIndexAny(text, "+-")
	if i <= 10 {
		return MsFromISO(text)
	}
	ms, ok := MsFromISO(text[:i])
	if !ok {
		return 0, false
	}
	zone := text[i+1:]
	parts := strings.Split(zone, ":")
	var offset int64
	for j, unit := range []int64{3_600_000, 60_000, 1000} {
		if j >= len(parts) {
			break
		}
		n, err := strconv.ParseInt(parts[j], 10, 64)
		if err != nil {
			return 0, false
		}
		offset += n * unit
	}
	if text[i] == '+' {
		offset = -offset
	}
	return ms + offset, true
}

// pgArray reads a one-dimensional array literal ({a,"b c",NULL}). Others
// stay text.
func pgArray(text string, elem func(string) any) any {
	if len(text) < 2 || text[0] != '{' || text[len(text)-1] != '}' {
		return text
	}
	body := text[1 : len(text)-1]
	out := []any{}
	if body == "" {
		return out
	}
	for i := 0; i <= len(body); {
		if i < len(body) && body[i] == '{' {
			return text // more than one dimension
		}
		var b strings.Builder
		quoted := i < len(body) && body[i] == '"'
		if quoted {
			i++
			for i < len(body) && body[i] != '"' {
				if body[i] == '\\' && i+1 < len(body) {
					i++
				}
				b.WriteByte(body[i])
				i++
			}
			i++ // the closing quote
		} else {
			for i < len(body) && body[i] != ',' {
				b.WriteByte(body[i])
				i++
			}
		}
		s := b.String()
		if !quoted && s == "NULL" {
			out = append(out, nil)
		} else {
			out = append(out, elem(s))
		}
		i++ // the comma
	}
	return out
}
