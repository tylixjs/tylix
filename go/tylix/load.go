package tylix

import (
	"sync/atomic"
	"time"

	"go.tylix.dev/ordered"
)

// overloadedRetryAfter is how many seconds a client is asked to wait when
// the server is overloaded, as on Node and Rust.
const overloadedRetryAfter = "2"

// load is the requests in progress (MAX_IN_FLIGHT) and whether the server is
// shutting down.
type load struct {
	inFlight atomic.Int64
	shed     atomic.Int64
	// warned is when the last overload warning was logged (Unix ms).
	warned   atomic.Int64
	draining atomic.Bool
}

// add counts a request until the function it returns is called.
func (l *load) add() func() {
	l.inFlight.Add(1)
	return func() { l.inFlight.Add(-1) }
}

// over is whether more than limit requests are in progress (0: no limit).
func (l *load) over(limit int64) bool {
	return limit > 0 && l.inFlight.Load() > limit
}

// overloaded is the 503 for a request above MAX_IN_FLIGHT.
func (s *server) overloaded(info *RequestInfo) *response {
	shed := s.load.shed.Add(1)
	// One line now and then, not one per request.
	now := time.Now().UnixMilli()
	if last := s.load.warned.Load(); now-last > 10_000 && s.load.warned.CompareAndSwap(last, now) {
		s.log.Warn("Overloaded: answering some requests 503", "shed", shed, "limit", s.config.MaxInFlight)
	}
	var res *response
	if info.WantsHTML {
		title, message := DescribeStatus(503, "", false)
		page := NewStatusPage(title, message)
		page.Code = "503"
		res = htmlResponse(503, "text/html; charset=utf-8", []byte(page.Render()))
	} else {
		res = jsonResponse(503, ordered.New("error", "The server is busy. Try again shortly."))
	}
	res.header.Set("Retry-After", overloadedRetryAfter)
	res.header.Set("Cache-Control", "no-store")
	return res
}
