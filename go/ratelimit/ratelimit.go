// Package ratelimit is rate limits over the app's store, with the Node
// backend's keys and windows, so every backend counts together:
//
//   - Limiter: createRateLimiter({ name, max, windowMs, store: 'shared' })
//     from @tylix/core (fixed window, key ratelimit:<name>:<key>:<start>).
//   - LoginThrottle: createLoginThrottle() from @tylix/auth (per
//     account+IP, per account and per IP; only failures count).
package ratelimit

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"time"

	"github.com/tylixjs/tylix/go/clock"
	"github.com/tylixjs/tylix/go/db"
	"github.com/tylixjs/tylix/go/internal/jsstr"
	"github.com/tylixjs/tylix/go/store"
)

// Verdict is the answer of a limit check.
type Verdict struct {
	Allowed bool
	// RetryAfter is the seconds until the window ends (0 when allowed).
	RetryAfter int64
}

func windowStart(now, window int64) int64 {
	start := now / window * window
	if now < 0 && now%window != 0 {
		start -= window
	}
	return start
}

// Math.max(1, Math.ceil((start + windowMs - now) / 1000))
func retryAfter(start, window, now int64) int64 {
	ms := start + window - now
	return max((ms+999)/1000, 1)
}

// Limiter is a fixed-window limit counted in the app's store.
type Limiter struct {
	Name   string
	Max    int64
	Window time.Duration
}

// Hit counts a hit for key (an IP, an email) and says whether it is within
// the limit.
func (l Limiter) Hit(ctx context.Context, s *store.Store, key string) (Verdict, error) {
	now := clock.Now().UnixMilli()
	window := l.Window.Milliseconds()
	start := windowStart(now, window)
	count, err := s.Increment(ctx, fmt.Sprintf("ratelimit:%s:%s:%d", l.Name, key, start), 1, l.Window)
	if err != nil {
		return Verdict{}, err
	}
	if count > l.Max {
		return Verdict{false, retryAfter(start, window, now)}, nil
	}
	return Verdict{Allowed: true}, nil
}

// hashed is @tylix/auth's createRateLimiter: identifiers are hashed into
// the key, so the store never holds a list of who tried to log in.
type hashed struct {
	name   string
	max    int64
	window int64 // ms
}

func (h hashed) slot(identifier string) (string, int64) {
	now := clock.Now().UnixMilli()
	start := windowStart(now, h.window)
	sum := sha256.Sum256([]byte(jsstr.Lower(jsstr.Trim(identifier))))
	return fmt.Sprintf("rl:%s:%s:%d", h.name, hex.EncodeToString(sum[:])[:32], start), retryAfter(start, h.window, now)
}

func (h hashed) check(ctx context.Context, s *store.Store, identifier string) (Verdict, error) {
	key, retry := h.slot(identifier)
	count, err := s.Increment(ctx, key, 1, time.Duration(h.window)*time.Millisecond)
	if err != nil || count <= h.max {
		return Verdict{Allowed: true}, err
	}
	return Verdict{false, retry}, nil
}

func (h hashed) peek(ctx context.Context, s *store.Store, identifier string) (Verdict, error) {
	key, retry := h.slot(identifier)
	v, _, err := s.Get(ctx, key)
	if err != nil {
		return Verdict{}, err
	}
	count, _ := db.Int64(v)
	if count < h.max {
		return Verdict{Allowed: true}, nil
	}
	return Verdict{false, retry}, nil
}

// LoginThrottle is brute-force protection for logins that can't be turned
// into a way to lock someone else out: 5 failures per account+IP in 15
// minutes, 50 per account and 100 per IP in an hour.
type LoginThrottle struct {
	pair, account, ip hashed
}

// NewLoginThrottle is createLoginThrottle({ name }) ("login" in the
// generated AuthController).
func NewLoginThrottle(name string) *LoginThrottle {
	return &LoginThrottle{
		pair:    hashed{name + ":pair", 5, 15 * 60_000},
		account: hashed{name + ":account", 50, 3_600_000},
		ip:      hashed{name + ":ip", 100, 3_600_000},
	}
}

func pairKey(identifier, ip string) string {
	return jsstr.Lower(jsstr.Trim(identifier)) + "|" + ip
}

// Check is asked before the password is checked.
func (t *LoginThrottle) Check(ctx context.Context, s *store.Store, identifier, ip string) (Verdict, error) {
	out := Verdict{Allowed: true}
	for _, c := range []struct {
		h  hashed
		id string
	}{{t.pair, pairKey(identifier, ip)}, {t.account, identifier}, {t.ip, ip}} {
		v, err := c.h.peek(ctx, s, c.id)
		if err != nil {
			return Verdict{}, err
		}
		if !v.Allowed {
			out.Allowed = false
			out.RetryAfter = max(out.RetryAfter, v.RetryAfter)
		}
	}
	return out, nil
}

// Fail counts a wrong password (or an unknown account).
func (t *LoginThrottle) Fail(ctx context.Context, s *store.Store, identifier, ip string) error {
	if _, err := t.pair.check(ctx, s, pairKey(identifier, ip)); err != nil {
		return err
	}
	if _, err := t.account.check(ctx, s, identifier); err != nil {
		return err
	}
	_, err := t.ip.check(ctx, s, ip)
	return err
}

// Succeed clears this account+IP's failures after a successful login.
func (t *LoginThrottle) Succeed(ctx context.Context, s *store.Store, identifier, ip string) error {
	key, _ := t.pair.slot(pairKey(identifier, ip))
	return s.Delete(ctx, key)
}
