package db

import (
	"context"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"go.tylix.dev/env"
	"go.tylix.dev/ordered"
)

// The settings of the server in TYLIX_TEST_<name>, as .env has them; nil
// when it isn't set.
func serverEnv(t *testing.T, name string, more map[string]string) map[string]string {
	t.Helper()
	raw := os.Getenv("TYLIX_TEST_" + name)
	if raw == "" {
		return nil
	}
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	password, _ := u.User.Password()
	vars := map[string]string{
		"DATABASE_DRIVER": strings.ToLower(name), "DATABASE_HOST": u.Hostname(), "DATABASE_PORT": u.Port(),
		"DATABASE_USER": u.User.Username(), "DATABASE_PASSWORD": password, "DATABASE_NAME": strings.TrimPrefix(u.Path, "/"),
	}
	for k, v := range more {
		vars[k] = strings.ReplaceAll(v, "$HOST", u.Host)
	}
	return vars
}

func TestReplicaIsTheDatabaseWithoutReplicas(t *testing.T) {
	d, err := OpenSQLite(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	if d.Replica() != d {
		t.Error("Replica() without replicas isn't the database")
	}
}

func TestReplica(t *testing.T) {
	ctx := context.Background()
	for _, name := range []string{"MYSQL", "MARIADB", "POSTGRES", "COCKROACH"} {
		// The first can't be reached; the second is the same server.
		vars := serverEnv(t, name, map[string]string{"DATABASE_REPLICA_HOSTS": "127.0.0.1:1, $HOST"})
		if vars == nil {
			continue
		}
		t.Run(name, func(t *testing.T) {
			d, err := FromEnv(env.FromMap(vars), ".")
			if err != nil {
				t.Fatal(err)
			}
			defer d.Close()
			const table = "replica_probe_go"
			fresh(t, d, table)
			queries := 0
			d.OnQuery(func(QueryEvent) { queries++ })
			if _, err := d.Table(table).Create(ctx, ordered.New("title", "one")); err != nil {
				t.Fatal(err)
			}
			set := d.replica.conn.(*replicaSet)
			before := queries
			for range 4 {
				n, err := d.Replica().Table(table).Count(ctx)
				if err != nil || n != 1 {
					t.Fatalf("count on the replica: %d, %v", n, err)
				}
			}
			if queries != before+4 {
				t.Errorf("OnQuery saw %d of the replica's 4 queries", queries-before)
			}
			if set.replicas[0].restsUntil.Load() == 0 || set.replicas[1].restsUntil.Load() != 0 {
				t.Error("only the unreachable replica should rest")
			}
			if open := set.replicas[1].conn.stats(); open.InUse+open.Idle == 0 {
				t.Error("the replica that works was never used")
			}
			// Its own errors are errors, not a reason to ask elsewhere.
			if _, err := d.Replica().All(ctx, "SELECT nope FROM "+table); err == nil || set.replicas[1].restsUntil.Load() != 0 {
				t.Errorf("a bad statement: %v", err)
			}
			if _, err := d.Replica().Table(table).Create(ctx, ordered.New("title", "two")); err == nil {
				t.Error("a write on the replica worked")
			}
			// In a transaction, reads see what it wrote.
			err = d.Transaction(ctx, func(ctx context.Context) error {
				if _, err := d.Table(table).Create(ctx, ordered.New("title", "two")); err != nil {
					return err
				}
				n, err := d.Replica().Table(table).Count(ctx)
				if n != 2 {
					t.Errorf("in a transaction the replica counts %d", n)
				}
				return err
			})
			if err != nil {
				t.Error(err)
			}
			// With none left, the database answers.
			set.replicas[1].restsUntil.Store(time.Now().Add(time.Minute).UnixMilli())
			if n, err := d.Replica().Table(table).Count(ctx); err != nil || n != 2 {
				t.Errorf("count without a replica: %d, %v", n, err)
			}
		})
	}
	if _, err := FromEnv(env.FromMap(map[string]string{"DATABASE_DRIVER": "postgres", "DATABASE_REPLICA_HOSTS": "db:port"}), "."); err == nil {
		t.Error("a bad port was taken")
	}
}

func TestQueryTimeout(t *testing.T) {
	sleep := map[string]string{"MYSQL": "SELECT SLEEP(5) AS s", "MARIADB": "SELECT SLEEP(5) AS s", "POSTGRES": "SELECT pg_sleep(5)", "COCKROACH": "SELECT pg_sleep(5)"}
	for name, query := range sleep {
		vars := serverEnv(t, name, map[string]string{"DATABASE_QUERY_TIMEOUT_MS": "150"})
		if vars == nil {
			continue
		}
		t.Run(name, func(t *testing.T) {
			d, err := FromEnv(env.FromMap(vars), ".")
			if err != nil {
				t.Fatal(err)
			}
			defer d.Close()
			started := time.Now()
			_, err = d.All(context.Background(), query)
			// MySQL and MariaDB may end SLEEP() early instead of failing.
			if err == nil && d.Dialect().IsPostgres() {
				t.Error("the slow statement finished")
			}
			if took := time.Since(started); took > 2*time.Second {
				t.Errorf("the slow statement ran for %s", took)
			}
			if _, err := d.All(context.Background(), "SELECT 1 AS one"); err != nil {
				t.Errorf("the next statement: %v", err)
			}
		})
	}
	if _, err := FromEnv(env.FromMap(map[string]string{"DATABASE_QUERY_TIMEOUT_MS": "soon"}), "."); err == nil {
		t.Error("a bad timeout was taken")
	}
}
