package db

import (
	"context"
	sqldriver "database/sql/driver"
	"errors"
	"io"
	"net"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5/pgconn"
)

// replicaRest is how long a replica that can't be reached is left alone.
const replicaRest = 10 * time.Second

// replicaConnectTimeout is how long a replica may take to accept a
// connection before the next one is asked.
const replicaConnectTimeout = 2 * time.Second

// Replica is the database's read replicas (DATABASE_REPLICA_HOSTS), for
// reads that may be a moment behind: a list, a report, a search.
//
//	posts, err := db.Models[Post](d.Replica()).Latest().Get(ctx)
//
// Each statement goes to the next replica. One that can't be reached is
// skipped for 10 s; with none left, the database itself answers. Inside a
// transaction of the database, reads stay in the transaction. Writes fail.
// Without replicas, Replica is the database itself.
func (d *DB) Replica() *DB {
	if d.replica == nil {
		return d
	}
	return d.replica
}

// addReplicas makes the DB that Replica returns.
func (d *DB) addReplicas(replicas []*DB) {
	set := &replicaSet{primary: d.conn}
	for _, r := range replicas {
		set.replicas = append(set.replicas, &replica{conn: r.conn})
	}
	d.replica = &DB{conn: set, dialect: d.dialect, readOnly: true, primary: d}
}

// root is the database a Replica belongs to, or d.
func (d *DB) root() *DB {
	if d.primary != nil {
		return d.primary
	}
	return d
}

type replica struct {
	conn driver
	// restsUntil is Unix ms; 0: it answered last time.
	restsUntil atomic.Int64
}

// replicaSet reads from the replicas in turn.
type replicaSet struct {
	primary  driver
	replicas []*replica
	next     atomic.Uint64
}

func (s *replicaSet) query(ctx context.Context, query string, params []any, limit int) ([]Row, error) {
	first := s.next.Add(1)
	for i := range s.replicas {
		r := s.replicas[(first+uint64(i))%uint64(len(s.replicas))]
		rests, later := r.restsUntil.Load(), time.Now().Add(replicaRest).UnixMilli()
		// After its rest, one statement tries it; the others go on without
		// it until that one has an answer.
		if rests != 0 && (time.Now().UnixMilli() < rests || !r.restsUntil.CompareAndSwap(rests, later)) {
			continue
		}
		rows, err := r.conn.query(ctx, query, params, limit)
		if err == nil || ctx.Err() != nil || !connectionLost(err) {
			if rests != 0 && ctx.Err() == nil {
				r.restsUntil.Store(0)
			}
			return rows, err
		}
		r.restsUntil.Store(time.Now().Add(replicaRest).UnixMilli())
	}
	return s.primary.query(ctx, query, params, limit)
}

var errReplicaWrites = newError("Replica() only reads. Write to the database itself.")

func (s *replicaSet) run(context.Context, string, []any) (Result, error) {
	return Result{}, errReplicaWrites
}

func (s *replicaSet) begin(context.Context) (tx, error) {
	return nil, newError("Replica() has no transactions. Start one on the database itself.")
}

func (s *replicaSet) stats() PoolStats {
	var total PoolStats
	for _, r := range s.replicas {
		one := r.conn.stats()
		total.InUse += one.InUse
		total.Idle += one.Idle
		total.Max += one.Max
	}
	return total
}

// close closes the replicas; the database closes itself.
func (s *replicaSet) close() error {
	var errs []error
	for _, r := range s.replicas {
		errs = append(errs, r.conn.close())
	}
	return errors.Join(errs...)
}

// connectionLost is an error of the connection rather than of the
// statement: another server may answer it.
func connectionLost(err error) bool {
	var e *Error
	return errors.As(err, &e) && e.lost
}

// isConnectionError reads a driver's error for connectionLost.
func isConnectionError(err error) bool {
	var pg *pgconn.PgError
	if errors.As(err, &pg) {
		// Shutting down, starting up, too many connections, connection
		// exceptions.
		return strings.HasPrefix(pg.Code, "57P0") || pg.Code == "53300" || strings.HasPrefix(pg.Code, "08")
	}
	var my *mysql.MySQLError
	if errors.As(err, &my) {
		return my.Number == 1040 || my.Number == 1053
	}
	var connect *pgconn.ConnectError
	var network net.Error
	return errors.As(err, &connect) || errors.As(err, &network) || errors.Is(err, sqldriver.ErrBadConn) ||
		errors.Is(err, mysql.ErrInvalidConn) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF)
}

// replicaSettings are the settings of each DATABASE_REPLICA_HOSTS entry:
// the database's own, at another host (and port).
func (s Settings) replicaSettings() ([]Settings, error) {
	var out []Settings
	for _, entry := range s.Replicas {
		r := s
		r.Replicas = nil
		r.ReadOnly = true
		r.isReplica = true
		r.Host = entry
		if host, port, err := net.SplitHostPort(entry); err == nil {
			n, err := strconv.Atoi(port)
			if err != nil || n <= 0 || n > 65535 {
				return nil, newError("DATABASE_REPLICA_HOSTS has a bad port: %q.", entry)
			}
			r.Host, r.Port = host, n
		} else {
			r.Host = strings.Trim(entry, "[]")
		}
		out = append(out, r)
	}
	return out, nil
}
