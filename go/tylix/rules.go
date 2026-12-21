package tylix

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"sync"
	"time"

	"go.tylix.dev/env"
	"go.tylix.dev/ordered"
	"go.tylix.dev/router"
)

// router.rules on the Go server (contract/router/README.md, "Route rules"):
// read from .tylix/config.json (config.router.rules, which tylix build
// normalized), matched by go.tylix.dev/router, with an in-process
// sliding-window count per rule and client address.

// rulesFromConfig reads config.router.rules; none there means no rules.
func rulesFromConfig(config *env.Config) (*router.RouteRules, error) {
	if config == nil {
		return router.NewRouteRules(nil), nil
	}
	value, ok := config.Get("router.rules")
	if !ok || value == nil {
		return router.NewRouteRules(nil), nil
	}
	data, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	var rules []router.RouteRule
	if err := json.Unmarshal(data, &rules); err != nil {
		return nil, fmt.Errorf(".tylix/config.json router.rules: %w. Run `tylix build` again", err)
	}
	kept := rules[:0]
	for _, r := range rules {
		if r.RateLimit != nil && (r.RateLimit.Max < 1 || r.RateLimit.WindowMs < 1) {
			r.RateLimit = nil
		}
		kept = append(kept, r)
	}
	return router.NewRouteRules(kept), nil
}

type ruleKey struct {
	rule   int
	client string
}

// ruleCounts is the requests per rule and client, in this process.
// ruleHits is one client's recent hits on one rule, and the rule's window.
type ruleHits struct {
	window time.Duration
	times  []time.Time
}

type ruleCounts struct {
	mu        sync.Mutex
	hits      map[ruleKey]*ruleHits
	lastSweep time.Time
}

// check reports whether the request may go on; when not, the seconds to
// send in Retry-After (at least 1).
func (c *ruleCounts) check(rule int, limit router.RateLimit, client string) (bool, int64) {
	now := time.Now()
	window := time.Duration(limit.WindowMs) * time.Millisecond
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.hits == nil {
		c.hits = map[ruleKey]*ruleHits{}
	}
	// Drop clients that have gone quiet, so the map can't grow without
	// bound: each entry by its own rule's window, so a short-window rule
	// can't wipe a long one's counts.
	if now.Sub(c.lastSweep) > window {
		for k, h := range c.hits {
			if len(h.times) == 0 || now.Sub(h.times[len(h.times)-1]) >= h.window {
				delete(c.hits, k)
			}
		}
		c.lastSweep = now
	}
	key := ruleKey{rule, client}
	h := c.hits[key]
	if h == nil {
		h = &ruleHits{window: window}
		c.hits[key] = h
	}
	start := 0
	for start < len(h.times) && now.Sub(h.times[start]) >= window {
		start++
	}
	h.times = h.times[start:]
	if int64(len(h.times)) >= limit.Max {
		wait := h.times[0].Add(window).Sub(now)
		return false, max(1, int64(math.Ceil(wait.Seconds())))
	}
	h.times = append(h.times, now)
	return true, 0
}

func tooManyRequests(retryAfter int64) *response {
	res := jsonResponse(429, ordered.New("error", "Too many requests"))
	res.header.Set("Retry-After", strconv.FormatInt(retryAfter, 10))
	res.header.Set("Cache-Control", "no-store")
	return res
}

// allowedByRule counts the request against its rule's rate limit, if any.
// With a shared store (database or redis) every worker and server counts
// together, in fixed windows, under the same keys as the Node and Rust
// servers; with the memory store, in this process (a sliding window).
func (s *server) allowedByRule(ctx context.Context, applied router.Applied, info *RequestInfo) (bool, int64) {
	if applied.RateLimit == nil {
		return true, 0
	}
	if s.services != nil && s.services.store != nil && s.services.store.IsShared() {
		return s.sharedRuleCheck(ctx, applied.RateIndex, *applied.RateLimit, info.IP)
	}
	return s.ruleCounts.check(applied.RateIndex, *applied.RateLimit, info.IP)
}

// sharedRuleCheck counts in the store: ratelimit:rule:<index>:<ip>:<window
// start in ms>. A store that can't be reached lets the request through.
func (s *server) sharedRuleCheck(ctx context.Context, rule int, limit router.RateLimit, client string) (bool, int64) {
	window := max(limit.WindowMs, 1)
	now := time.Now().UnixMilli()
	start := now / window * window
	key := fmt.Sprintf("ratelimit:rule:%d:%s:%d", rule, client, start)
	count, err := s.services.store.Increment(ctx, key, 1, time.Duration(window)*time.Millisecond)
	if err != nil {
		s.log.Warn("A route rule's rate limit could not be checked; the request goes through", "error", err.Error())
		return true, 0
	}
	if count > limit.Max {
		return false, max(1, (start+window-now+999)/1000)
	}
	return true, 0
}
