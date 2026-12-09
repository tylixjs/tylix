package store

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/tylixjs/tylix/go/db"
	"github.com/tylixjs/tylix/go/env"
	"github.com/tylixjs/tylix/go/ordered"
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
	for _, bad := range []map[string]string{{}, {"STORE_DRIVER": "redis"}, {"STORE_DRIVER": "nope"}} {
		if _, err := FromEnv(env.FromMap(bad), nil); err == nil {
			t.Errorf("%v should fail", bad)
		}
	}
}
