package tylix

import (
	"testing"
	"time"

	"go.tylix.dev/router"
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
