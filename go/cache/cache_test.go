package cache

import (
	"context"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"go.tylix.dev/db"
	"go.tylix.dev/ordered"
	"go.tylix.dev/store"
)

func TestRemembersOnceWithNodesKeys(t *testing.T) {
	ctx := context.Background()
	s := store.Memory("app:")
	c := New(s)
	var calls atomic.Int32
	var wg sync.WaitGroup
	results := make([][]int, 2)
	for i := range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			v, err := Remember(ctx, c, "stats", time.Minute, func() ([]int, error) {
				calls.Add(1)
				time.Sleep(30 * time.Millisecond)
				return []int{1, 2, 3}, nil
			})
			if err != nil {
				t.Error(err)
			}
			results[i] = v
		}()
	}
	wg.Wait()
	if calls.Load() != 1 || len(results[0]) != 3 || len(results[1]) != 3 {
		t.Errorf("calls %d, results %v", calls.Load(), results)
	}
	// Node's key: <prefix>cache:<name>
	if v, ok, _ := s.Get(ctx, "cache:stats"); !ok {
		t.Error("not in the store")
	} else if text, _ := ordered.MarshalString(v); text != "[1,2,3]" {
		t.Error(text)
	}
	_ = c.Set(ctx, "user:1", "a", 0)
	_ = c.Set(ctx, "user:2", "b", 0)
	if n, _ := c.Clear(ctx, "user:"); n != 2 {
		t.Errorf("cleared %d", n)
	}
	if has, _ := c.Has(ctx, "user:1"); has {
		t.Error("cleared")
	}
	type stats struct{ N int }
	none, err := Remember(ctx, c, "nothing", 0, func() (*stats, error) { return nil, nil })
	if err != nil || none != nil {
		t.Error(none, err)
	}
	if has, _ := c.Has(ctx, "nothing"); has {
		t.Error("nil isn't cached")
	}
	got, err := Remember(ctx, c, "typed", 0, func() (stats, error) { return stats{N: 4}, nil })
	if err != nil || got.N != 4 {
		t.Error(got, err)
	}
	again, ok, _ := GetAs[stats](ctx, c, "typed")
	if !ok || again.N != 4 {
		t.Error(again)
	}
	_ = c.Set(ctx, "short", 1, 30*time.Millisecond)
	time.Sleep(60 * time.Millisecond)
	if v, _ := c.Get(ctx, "short"); v != nil {
		t.Error("expired")
	}
}

// Two caches on one database store: two workers or servers.
func sharedCaches(t *testing.T) (*store.Store, *Cache, *Cache) {
	t.Helper()
	d, err := db.OpenSQLite(filepath.Join(t.TempDir(), "s.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.Close() })
	s := store.Database(d, "app:")
	return s, New(s), New(s)
}

func TestRememberWaitsForAnotherProcess(t *testing.T) {
	ctx := context.Background()
	s, one, two := sharedCaches(t)
	started := make(chan struct{})
	var calls atomic.Int32
	done := make(chan any)
	go func() {
		v, err := one.RememberValue(ctx, "stats", time.Minute, func() (any, error) {
			calls.Add(1)
			close(started)
			time.Sleep(150 * time.Millisecond)
			return "from one", nil
		})
		if err != nil {
			t.Error(err)
		}
		done <- v
	}()
	<-started
	if _, held, _ := s.Get(ctx, "cache-lock:stats"); !held {
		t.Fatal("no lock while computing")
	}
	v, err := two.RememberValue(ctx, "stats", time.Minute, func() (any, error) {
		calls.Add(1)
		return "from two", nil
	})
	if err != nil || v != "from one" {
		t.Fatalf("two got %v, %v", v, err)
	}
	if <-done != "from one" || calls.Load() != 1 {
		t.Fatalf("calls %d", calls.Load())
	}
	if _, held, _ := s.Get(ctx, "cache-lock:stats"); held {
		t.Fatal("lock not let go")
	}
}

func TestRememberComputesWhenTheLockRunsOut(t *testing.T) {
	ctx := context.Background()
	s, one, _ := sharedCaches(t)
	if _, err := s.Increment(ctx, "cache-lock:gone", 1, 150*time.Millisecond); err != nil {
		t.Fatal(err)
	}
	v, err := one.RememberValue(ctx, "gone", time.Minute, func() (any, error) { return "mine", nil })
	if err != nil || v != "mine" {
		t.Fatalf("%v %v", v, err)
	}
}

func TestRememberStaleAnswersAtOnceAndRefreshes(t *testing.T) {
	ctx := context.Background()
	s, one, two := sharedCaches(t)
	var n atomic.Int64
	compute := func() (int64, error) {
		time.Sleep(30 * time.Millisecond)
		return n.Add(1), nil
	}
	if v, _ := RememberStale(ctx, one, "count", time.Minute, 30*time.Second, compute); v != 1 {
		t.Fatalf("first %d", v)
	}
	if v, _ := RememberStale(ctx, two, "count", time.Minute, 30*time.Second, compute); v != 1 || n.Load() != 1 {
		t.Fatalf("fresh %d (calls %d)", v, n.Load())
	}
	// Past its ttl: the old value at once, the next computed meanwhile.
	if err := s.Delete(ctx, "cache-fresh:count"); err != nil {
		t.Fatal(err)
	}
	if v, _ := RememberStale(ctx, two, "count", time.Minute, 30*time.Second, compute); v != 1 {
		t.Fatalf("stale %d", v)
	}
	deadline := time.Now().Add(2 * time.Second)
	for n.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(50 * time.Millisecond)
	if v, _, _ := GetAs[int64](ctx, one, "count"); v != 2 {
		t.Fatalf("refreshed %d", v)
	}
	if _, fresh, _ := s.Get(ctx, "cache-fresh:count"); !fresh {
		t.Fatal("no fresh mark")
	}
	_ = one.Forget(ctx, "count")
	if _, fresh, _ := s.Get(ctx, "cache-fresh:count"); fresh {
		t.Fatal("Forget left the fresh mark")
	}
}
