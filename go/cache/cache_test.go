package cache

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tylixjs/tylix/go/ordered"
	"github.com/tylixjs/tylix/go/store"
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
