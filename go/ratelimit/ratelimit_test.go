package ratelimit

import (
	"context"
	"testing"
	"time"

	"github.com/tylixjs/tylix/go/store"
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
