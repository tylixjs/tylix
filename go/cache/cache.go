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

	"github.com/tylixjs/tylix/go/ordered"
	"github.com/tylixjs/tylix/go/store"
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
	return c.store.Delete(ctx, key(name))
}

// Clear removes every entry whose name starts with prefix ("": all of
// them) and returns how many there were.
func (c *Cache) Clear(ctx context.Context, prefix string) (int64, error) {
	return c.store.DeletePrefix(ctx, key(prefix))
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

// RememberValue is the cached value, or compute()'s, cached for ttl
// (unless it is nil) and returned. Concurrent calls for one name in this
// process compute it once.
func (c *Cache) RememberValue(ctx context.Context, name string, ttl time.Duration, compute func() (any, error)) (any, error) {
	if v, err := c.Get(ctx, name); err != nil || v != nil {
		return v, err
	}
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
	value, err := compute()
	if err != nil {
		run.err = err
		return nil, err
	}
	// The value as JSON reads it back, so every caller sees the same thing.
	text, err := ordered.Marshal(value)
	if err != nil {
		run.err = err
		return nil, err
	}
	decoded, err := ordered.Decode(text)
	if err != nil {
		run.err = err
		return nil, err
	}
	if decoded != nil {
		if err := c.store.Set(ctx, key(name), decoded, ttl); err != nil {
			run.err = err
			return nil, err
		}
	}
	run.value = decoded
	return decoded, nil
}

// Remember is RememberValue with a typed value: the cached JSON decoded
// into T, or compute()'s result.
func Remember[T any](ctx context.Context, c *Cache, name string, ttl time.Duration, compute func() (T, error)) (T, error) {
	var out T
	v, err := c.RememberValue(ctx, name, ttl, func() (any, error) { return compute() })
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
