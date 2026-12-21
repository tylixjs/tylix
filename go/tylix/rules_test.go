package tylix

import (
	"context"
	"fmt"
	"log/slog"
	"path/filepath"
	"testing"
	"time"

	"go.tylix.dev/db"
	"go.tylix.dev/router"
	"go.tylix.dev/store"
)

func TestRuleCountsPerRuleAndClient(t *testing.T) {
	var c ruleCounts
	limit := router.RateLimit{Max: 2, WindowMs: 60_000}
	if ok, _ := c.check(0, limit, "a"); !ok {
		t.Fatal("first hit refused")
	}
	if ok, _ := c.check(0, limit, "a"); !ok {
		t.Fatal("second hit refused")
	}
	if ok, wait := c.check(0, limit, "a"); ok || wait != 60 {
		t.Fatalf("third hit: ok %v, wait %d", ok, wait)
	}
	if ok, _ := c.check(0, limit, "b"); !ok {
		t.Fatal("another client refused")
	}
	if ok, _ := c.check(1, limit, "a"); !ok {
		t.Fatal("another rule refused")
	}
}

// A sweep run by a short-window rule must not drop a long one's counts.
func TestRuleCountsShortWindowKeepsLongCounts(t *testing.T) {
	var c ruleCounts
	long := router.RateLimit{Max: 1, WindowMs: 3_600_000}
	short := router.RateLimit{Max: 100, WindowMs: 1}
	if ok, _ := c.check(0, long, "a"); !ok {
		t.Fatal("first hit refused")
	}
	time.Sleep(5 * time.Millisecond)
	c.check(1, short, "b") // sweeps with the 1 ms window
	if ok, _ := c.check(0, long, "a"); ok {
		t.Fatal("the hourly limit was forgotten")
	}
}

// With a shared store, two servers (two workers or machines) count a
// rule together, under the same keys as Node and Rust.
func TestRuleCountsInTheSharedStore(t *testing.T) {
	d, err := db.OpenSQLite(filepath.Join(t.TempDir(), "s.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	shared := store.Database(d, "app:")
	one := &server{services: &services{store: shared}, log: slog.Default()}
	two := &server{services: &services{store: shared}, log: slog.Default()}
	limit := router.RateLimit{Max: 2, WindowMs: 60_000}
	applied := router.Applied{RateLimit: &limit, RateIndex: 3}
	info := &RequestInfo{IP: "1.2.3.4"}
	ctx := context.Background()
	if ok, _ := one.allowedByRule(ctx, applied, info); !ok {
		t.Fatal("first hit refused")
	}
	if ok, _ := two.allowedByRule(ctx, applied, info); !ok {
		t.Fatal("second hit refused")
	}
	ok, wait := one.allowedByRule(ctx, applied, info)
	if ok || wait < 1 || wait > 60 {
		t.Fatalf("third hit: ok %v, wait %d", ok, wait)
	}
	start := time.Now().UnixMilli() / 60_000 * 60_000
	n, _, err := shared.Get(ctx, fmt.Sprintf("ratelimit:rule:3:1.2.3.4:%d", start))
	if err != nil || n == nil {
		t.Fatalf("count not under the shared key: %v %v", n, err)
	}
	if ok, _ := two.allowedByRule(ctx, applied, &RequestInfo{IP: "5.6.7.8"}); !ok {
		t.Fatal("another client refused")
	}
}
