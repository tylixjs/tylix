// Package cache is the app cache, as cache from @tylix/core: values kept in
// the app's store (STORE_DRIVER) under cache:<name>, so every server and
// worker, Node or Go, shares them.
//
//	stats, err := cache.Remember(ctx, c.Cache(), "stats:home", time.Minute, func() (Stats, error) {
//		return computeStats(ctx, c.DB())
//	})
//	c.Cache().Forget(ctx, "stats:home")
//	c.Cache().Clear(ctx, "user:")        // every entry starting with user:
//
// Values are JSON. null means "not cached", so caching nil has no effect.
package cache

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"time"

	"go.tylix.dev/ordered"
	"go.tylix.dev/store"
)

// Cache is the app's cache. Safe for concurrent use.
type Cache struct {
	store *store.Store

	// remember() calls computing a key in this process; the others wait
	// for that result instead of computing it again.
	mu        sync.Mutex
	computing map[string]*call
}

type call struct {
	done  chan struct{}
	value any
	err   error
}

// New is a cache in s.
func New(s *store.Store) *Cache {
	return &Cache{store: s, computing: map[string]*call{}}
}

// Store is the store the cache keeps its values in.
func (c *Cache) Store() *store.Store { return c.store }

func key(name string) string { return "cache:" + name }

// Set caches value (anything that marshals to JSON) for ttl (0: until
// forgotten).
func (c *Cache) Set(ctx context.Context, name string, value any, ttl time.Duration) error {
	return c.store.Set(ctx, key(name), value, ttl)
}

// Get is the cached value, decoded as ordered.Decode reads JSON
// (*ordered.Object, []any, json.Number, string, bool), or nil when
// nothing is cached.
func (c *Cache) Get(ctx context.Context, name string) (any, error) {
	v, ok, err := c.store.Get(ctx, key(name))
	if err != nil || !ok {
		return nil, err
	}
	return v, nil
}

// Has is whether something (not null) is cached under name.
func (c *Cache) Has(ctx context.Context, name string) (bool, error) {
	v, err := c.Get(ctx, name)
	return v != nil, err
}

// Forget removes one entry.
func (c *Cache) Forget(ctx context.Context, name string) error {
	if err := c.store.Delete(ctx, key(name)); err != nil {
		return err
	}
	return c.store.Delete(ctx, freshKey(name))
}

// Clear removes every entry whose name starts with prefix ("": all of
// them) and returns how many there were.
func (c *Cache) Clear(ctx context.Context, prefix string) (int64, error) {
	n, err := c.store.DeletePrefix(ctx, key(prefix))
	if err != nil {
		return n, err
	}
	_, err = c.store.DeletePrefix(ctx, freshKey(prefix))
	return n, err
}

// GetAs is the cached value as T (decoded from its JSON), and whether
// there was one.
func GetAs[T any](ctx context.Context, c *Cache, name string) (T, bool, error) {
	var out T
	v, err := c.Get(ctx, name)
	if err != nil || v == nil {
		return out, false, err
	}
	if err := convert(v, &out); err != nil {
		return out, false, fmt.Errorf("cache %s: %w", name, err)
	}
	return out, true, nil
}

// LockTTL is how long a remember() lock lasts: after it, a process that
// died while computing no longer holds the others up.
const LockTTL = 10 * time.Second

const pollEvery = 50 * time.Millisecond

// The lock a process holds while it computes a value, and, with a stale
// time, the mark that the value is still fresh: the same keys as Node and
// Rust.
func lockKey(name string) string  { return "cache-lock:" + name }
func freshKey(name string) string { return "cache-fresh:" + name }

// RememberValue is the cached value, or compute()'s, cached for ttl
// (unless it is nil) and returned. One process computes a missing value
// at a time: concurrent calls in this process, and, with a shared store,
// other workers and servers, wait for its result.
func (c *Cache) RememberValue(ctx context.Context, name string, ttl time.Duration, compute func() (any, error)) (any, error) {
	return c.RememberValueStale(ctx, name, ttl, 0, compute)
}

// RememberValueStale is RememberValue that keeps answering the value for
// stale after ttl, while one process computes the next one in the
// background (stale-while-revalidate), so no request waits for it.
func (c *Cache) RememberValueStale(ctx context.Context, name string, ttl, stale time.Duration, compute func() (any, error)) (any, error) {
	if ttl <= 0 {
		stale = 0
	}
	v, err := c.Get(ctx, name)
	if err != nil {
		return nil, err
	}
	if v != nil {
		if stale > 0 {
			if _, fresh, err := c.store.Get(ctx, freshKey(name)); err == nil && !fresh {
				go c.refresh(context.WithoutCancel(ctx), name, ttl, stale, compute, v) //nolint:errcheck // the next request sees the result
			}
		}
		return v, nil
	}
	return c.refresh(ctx, name, ttl, stale, compute, nil)
}

// refresh computes the value once in this process and, with a shared
// store, once across processes: the one that takes the lock computes, the
// others wait for the value (or compute it themselves when the lock runs
// out). A background refresh (staleHit set) leaves it to the lock's
// holder.
func (c *Cache) refresh(ctx context.Context, name string, ttl, stale time.Duration, compute func() (any, error), staleHit any) (any, error) {
	c.mu.Lock()
	if running, ok := c.computing[name]; ok {
		c.mu.Unlock()
		select {
		case <-running.done:
			return running.value, running.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	run := &call{done: make(chan struct{})}
	c.computing[name] = run
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		delete(c.computing, name)
		c.mu.Unlock()
		close(run.done)
	}()
	run.value, run.err = c.computeLocked(ctx, name, ttl, stale, compute, staleHit)
	return run.value, run.err
}

func (c *Cache) computeLocked(ctx context.Context, name string, ttl, stale time.Duration, compute func() (any, error), staleHit any) (any, error) {
	locked := false
	if c.store.IsShared() {
		n, err := c.store.Increment(ctx, lockKey(name), 1, LockTTL)
		if err != nil {
			return nil, err
		}
		locked = n == 1
		if !locked && staleHit != nil {
			return staleHit, nil
		}
		if !locked {
			if v, err := c.waitFor(ctx, name, stale); err != nil || v != nil {
				return v, err
			}
		}
	}
	if locked {
		defer c.store.Delete(context.WithoutCancel(ctx), lockKey(name)) //nolint:errcheck // it expires anyway
	}
	value, err := compute()
	if err != nil {
		return nil, err
	}
	// The value as JSON reads it back, so every caller sees the same thing.
	text, err := ordered.Marshal(value)
	if err != nil {
		return nil, err
	}
	decoded, err := ordered.Decode(text)
	if err != nil {
		return nil, err
	}
	if decoded != nil {
		if err := c.store.Set(ctx, key(name), decoded, ttl+stale); err != nil {
			return nil, err
		}
		if stale > 0 {
			if err := c.store.Set(ctx, freshKey(name), 1, ttl); err != nil {
				return nil, err
			}
		}
	}
	return decoded, nil
}

// waitFor is the value another process is computing, once written; nil
// when its lock is let go (or runs out) without one.
func (c *Cache) waitFor(ctx context.Context, name string, stale time.Duration) (any, error) {
	until := time.Now().Add(LockTTL)
	for time.Now().Before(until) {
		v, err := c.Get(ctx, name)
		if err != nil {
			return nil, err
		}
		if v != nil {
			if stale <= 0 {
				return v, nil
			}
			if _, fresh, err := c.store.Get(ctx, freshKey(name)); err != nil || fresh {
				return v, err
			}
		}
		if _, held, err := c.store.Get(ctx, lockKey(name)); err != nil || !held {
			return v, err
		}
		select {
		case <-time.After(pollEvery):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	return nil, nil
}

// Remember is RememberValue with a typed value: the cached JSON decoded
// into T, or compute()'s result.
func Remember[T any](ctx context.Context, c *Cache, name string, ttl time.Duration, compute func() (T, error)) (T, error) {
	return RememberStale(ctx, c, name, ttl, 0, compute)
}

// RememberStale is RememberValueStale with a typed value.
func RememberStale[T any](ctx context.Context, c *Cache, name string, ttl, stale time.Duration, compute func() (T, error)) (T, error) {
	var out T
	v, err := c.RememberValueStale(ctx, name, ttl, stale, func() (any, error) { return compute() })
	if err != nil || v == nil {
		return out, err
	}
	if err := convert(v, &out); err != nil {
		return out, fmt.Errorf("cache %s: %w", name, err)
	}
	return out, nil
}

// convert puts a decoded JSON value into out (through JSON, as the value
// came from it). A value that already has out's type is used as it is.
func convert(v any, out any) error {
	if p, ok := out.(*any); ok {
		*p = v
		return nil
	}
	text, err := ordered.Marshal(v)
	if err != nil {
		return err
	}
	return json.Unmarshal(text, out)
}
