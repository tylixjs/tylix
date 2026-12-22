package store

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"go.tylix.dev/db"
	"go.tylix.dev/env"
	"go.tylix.dev/ordered"
)

func exercise(t *testing.T, s *Store) {
	t.Helper()
	ctx := context.Background()
	js := func(v any) string { out, _ := ordered.MarshalString(v); return out }
	if n, _ := s.Increment(ctx, "a", 1, time.Minute); n != 1 {
		t.Errorf("%s: first increment %d", s.Driver(), n)
	}
	if n, _ := s.Increment(ctx, "a", 2, time.Minute); n != 3 {
		t.Errorf("%s: second increment %d", s.Driver(), n)
	}
	if v, ok, _ := s.Get(ctx, "a"); !ok || js(v) != "3" {
		t.Errorf("%s: get counter %v %v", s.Driver(), v, ok)
	}
	if n, _ := s.Increment(ctx, "b", 1, 50*time.Millisecond); n != 1 {
		t.Error(n)
	}
	time.Sleep(120 * time.Millisecond)
	if n, _ := s.Increment(ctx, "b", 1, time.Minute); n != 1 {
		t.Errorf("%s: an expired counter restarts, got %d", s.Driver(), n)
	}
	if err := s.Set(ctx, "v", ordered.New("n", 1, "list", []any{1, "x"}), 0); err != nil {
		t.Fatal(err)
	}
	if v, _, _ := s.Get(ctx, "v"); js(v) != `{"n":1,"list":[1,"x"]}` {
		t.Errorf("%s: value %s", s.Driver(), js(v))
	}
	_ = s.Set(ctx, "short", "x", 50*time.Millisecond)
	time.Sleep(120 * time.Millisecond)
	if _, ok, _ := s.Get(ctx, "short"); ok {
		t.Errorf("%s: expired value", s.Driver())
	}
	_ = s.Delete(ctx, "a")
	if _, ok, _ := s.Get(ctx, "a"); ok {
		t.Errorf("%s: deleted", s.Driver())
	}
	for _, k := range []string{"p:1", "p:2", "p_x", "q:1"} {
		_ = s.Set(ctx, k, 1, 0)
	}
	if n, _ := s.DeletePrefix(ctx, "p:"); n != 2 {
		t.Errorf("%s: delete prefix %d", s.Driver(), n)
	}
	if _, ok, _ := s.Get(ctx, "p_x"); !ok {
		t.Errorf("%s: _ is not a wildcard", s.Driver())
	}
	// Messages: only the channel subscribed to, from any process.
	sub, err := s.Subscribe(ctx, "chan")
	if err != nil {
		t.Fatal(err)
	}
	defer sub.Close()
	other, _ := s.Subscribe(ctx, "other")
	defer other.Close()
	if err := s.Publish(ctx, "chan", ordered.New("hi", 1)); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-sub.C:
		if js(got) != `{"hi":1}` {
			t.Errorf("%s: message %s", s.Driver(), js(got))
		}
	case <-time.After(3 * time.Second):
		t.Errorf("%s: no message", s.Driver())
	}
	select {
	case got := <-other.C:
		t.Errorf("%s: another channel got %s", s.Driver(), js(got))
	case <-time.After(400 * time.Millisecond):
	}
}

func TestSharedDriversFromTheEnvironment(t *testing.T) {
	for _, v := range []string{"TYLIX_TEST_MYSQL", "TYLIX_TEST_MARIADB", "TYLIX_TEST_POSTGRES"} {
		if url := os.Getenv(v); url != "" {
			d, err := db.OpenURL(url)
			if err != nil {
				t.Fatal(err)
			}
			prefix := fmt.Sprintf("t%d:", time.Now().UnixNano())
			exercise(t, Database(d, prefix))
			_, _ = Database(d, prefix).DeletePrefix(context.Background(), "")
			d.Close()
		}
	}
	if url := os.Getenv("TYLIX_TEST_REDIS"); url != "" {
		s, err := Redis(url, fmt.Sprintf("t%d:", time.Now().UnixNano()))
		if err != nil {
			t.Fatal(err)
		}
		exercise(t, s)
		_, _ = s.DeletePrefix(context.Background(), "")
	}
}

func TestSweep(t *testing.T) {
	d, _ := db.OpenSQLite(filepath.Join(t.TempDir(), "s.sqlite"))
	defer d.Close()
	s := Database(d, "")
	ctx := context.Background()
	_ = s.Set(ctx, "gone", 1, time.Millisecond)
	_ = s.Set(ctx, "kept", 1, 0)
	time.Sleep(5 * time.Millisecond)
	if n, err := s.Sweep(ctx); n != 1 || err != nil {
		t.Errorf("swept %d %v", n, err)
	}
	if n, _ := Memory("").Sweep(ctx); n != 0 {
		t.Error(n)
	}
}

func TestDrivers(t *testing.T) {
	exercise(t, Memory("t:"))
	d, err := db.OpenSQLite(filepath.Join(t.TempDir(), "s.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	s := Database(d, "t:")
	exercise(t, s)
	// Keys and values as Node stores them.
	_, _ = s.Increment(context.Background(), "n", 4, 0)
	row, _ := d.Get(context.Background(), `SELECT * FROM tylix_store WHERE "key" = 't:n'`)
	if got, _ := ordered.MarshalString(row); got != `{"key":"t:n","value":"4","expires_at":null}` {
		t.Errorf("row %s", got)
	}
}

func TestFromEnv(t *testing.T) {
	if DefaultPrefix("Auth Conformance") != "auth-conformance:" || DefaultPrefix("My Cool App!") != "my-cool-app-:" {
		t.Error("prefix")
	}
	s, err := FromEnv(env.FromMap(map[string]string{"STORE_DRIVER": "memory", "APP_NAME": "X Y"}), nil)
	if err != nil || s.prefix != "x-y:" {
		t.Errorf("%v %v", s, err)
	}
	s, _ = FromEnv(env.FromMap(map[string]string{"STORE_DRIVER": "memory", "STORE_PREFIX": ""}), nil)
	if s.prefix != "" {
		t.Error("an empty STORE_PREFIX is used as set")
	}
	if s, err := FromEnv(env.FromMap(map[string]string{"STORE_DRIVER": "redis"}), nil); err != nil || s.Driver() != "redis" || !s.IsShared() {
		t.Errorf("redis: %v", err)
	}
	if _, err := FromEnv(env.FromMap(map[string]string{"STORE_DRIVER": "redis", "REDIS_URL": "http://x"}), nil); err == nil {
		t.Error("a bad REDIS_URL fails")
	}
	for _, bad := range []map[string]string{{}, {"STORE_DRIVER": "nope"}} {
		if _, err := FromEnv(env.FromMap(bad), nil); err == nil {
			t.Errorf("%v should fail", bad)
		}
	}
}

// On a read-only database the store reads its table and keeps writes in
// this process's memory.
func TestReadOnlyDatabase(t *testing.T) {
	file := filepath.Join(t.TempDir(), "s.sqlite")
	d, err := db.OpenSQLite(file)
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	ctx := context.Background()
	if _, err := d.Run(ctx, "CREATE TABLE other (id INTEGER)"); err != nil {
		t.Fatal(err)
	}
	ro, err := db.Open(db.Settings{Dialect: db.SQLite, Filename: file, ReadOnly: true})
	if err != nil {
		t.Fatal(err)
	}
	defer ro.Close()
	s := Database(ro, "")
	if _, ok, err := s.Get(ctx, "x"); ok || err != nil {
		t.Errorf("no table yet: %v %v", ok, err)
	}
	shared := Database(d, "")
	if err := shared.Set(ctx, "stats", 3, 0); err != nil {
		t.Fatal(err)
	}
	if v, ok, err := s.Get(ctx, "stats"); !ok || err != nil || fmt.Sprint(v) != "3" {
		t.Errorf("%v %v %v", v, ok, err)
	}
	_, _ = s.Increment(ctx, "hits", 1, time.Minute)
	if n, err := s.Increment(ctx, "hits", 1, time.Minute); n != 2 || err != nil {
		t.Errorf("%d %v", n, err)
	}
	if err := s.Set(ctx, "stats", 4, 0); err != nil {
		t.Error(err)
	}
	if v, _, _ := s.Get(ctx, "stats"); fmt.Sprint(v) != "4" {
		t.Error(v)
	}
	if v, _, _ := shared.Get(ctx, "stats"); fmt.Sprint(v) != "3" {
		t.Errorf("the table changed: %v", v)
	}
	if _, ok, _ := shared.Get(ctx, "hits"); ok {
		t.Error("the counter was written")
	}
}
