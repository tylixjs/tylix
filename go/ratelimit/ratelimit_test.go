package ratelimit

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"go.tylix.dev/store"
)

func TestThrottleBlocksAfterFiveFailures(t *testing.T) {
	ctx := context.Background()
	s := store.Memory("t:")
	th := NewLoginThrottle("login")
	for range 5 {
		if v, _ := th.Check(ctx, s, "Ann@x.io", "1.2.3.4"); !v.Allowed {
			t.Fatal("blocked too early")
		}
		_ = th.Fail(ctx, s, " ann@x.io", "1.2.3.4")
	}
	v, _ := th.Check(ctx, s, "ann@x.io", "1.2.3.4")
	if v.Allowed || v.RetryAfter <= 0 {
		t.Errorf("%+v", v)
	}
	if v, _ := th.Check(ctx, s, "ann@x.io", "5.6.7.8"); !v.Allowed {
		t.Error("another address is not blocked by this pair")
	}
	_ = th.Succeed(ctx, s, "ann@x.io", "1.2.3.4")
	if v, _ := th.Check(ctx, s, "ann@x.io", "1.2.3.4"); !v.Allowed {
		t.Error("success clears the pair")
	}
}

func TestThrottleHoldsForGuessesAtTheSameMoment(t *testing.T) {
	ctx := context.Background()
	s := store.Memory("t:")
	th := NewLoginThrottle("login")
	var checked atomic.Int64
	var wg sync.WaitGroup
	for range 200 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if v, _ := th.Check(ctx, s, "ann@x.io", "1.2.3.4"); !v.Allowed {
				return
			}
			checked.Add(1)
			time.Sleep(5 * time.Millisecond) // the password hash
			_ = th.Fail(ctx, s, "ann@x.io", "1.2.3.4")
		}()
	}
	wg.Wait()
	if n := checked.Load(); n != 5 {
		t.Errorf("%d passwords were checked, want 5", n)
	}
	if o := &th.attempts; len(o.open) != 0 || len(o.byKey) != 0 || len(o.reading) != 0 {
		t.Errorf("places left behind: %d, %v, %d", len(o.open), o.byKey, len(o.reading))
	}
}

func TestThrottleForgetsUnansweredAttempts(t *testing.T) {
	ctx := context.Background()
	s := store.Memory("t:")
	th := NewLoginThrottle("login")
	check := func() Verdict {
		v, err := th.Check(ctx, s, "ann@x.io", "ip")
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	for range 5 {
		if !check().Allowed {
			t.Fatal("blocked too early")
		}
	}
	if v := check(); v.Allowed || v.RetryAfter != 1 {
		t.Errorf("%+v", v)
	}
	// The right password gives its place back.
	_ = th.Succeed(ctx, s, "ann@x.io", "ip")
	if !check().Allowed {
		t.Error("success gives the place back")
	}
	for _, a := range th.attempts.open {
		a.end = time.Time{}
	}
	if !check().Allowed || len(th.attempts.open) != 1 {
		t.Error("old attempts are forgotten")
	}
}

func TestLimiterCountsHits(t *testing.T) {
	ctx := context.Background()
	s := store.Memory("t:")
	l := Limiter{"register", 2, time.Minute}
	for range 2 {
		if v, _ := l.Hit(ctx, s, "ip"); !v.Allowed {
			t.Fatal("blocked too early")
		}
	}
	v, _ := l.Hit(ctx, s, "ip")
	if v.Allowed || v.RetryAfter < 1 || v.RetryAfter > 60 {
		t.Errorf("%+v", v)
	}
}
