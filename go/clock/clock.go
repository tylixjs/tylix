// Package clock is the time Tylix reads for what an app's data depends on:
// timestamps, token and session expiry, store TTLs, rate limits, when a
// queued job is due, expiring permissions. Tests move it
// (tylixtest.FreezeTime); everything else uses the real time.
//
// Request timing, network deadlines and other durations stay on the real
// clock.
package clock

import (
	"sync/atomic"
	"time"
)

var override atomic.Pointer[func() time.Time]

// Now is the current time: time.Now, unless a test set another clock.
func Now() time.Time {
	if f := override.Load(); f != nil {
		return (*f)()
	}
	return time.Now()
}

// Set makes Now call f until the returned function restores the previous
// clock. Meant for tests; the clock is shared by the whole process, so
// tests that set it shouldn't run in parallel.
func Set(f func() time.Time) (restore func()) {
	previous := override.Swap(&f)
	return func() { override.Store(previous) }
}
