package metrics

import (
	"sync"
	"testing"
)

func TestRender(t *testing.T) {
	r := NewRegistry()
	requests := r.Counter("http_requests_total", "HTTP requests", "method", "status")
	var wait sync.WaitGroup
	for range 10 {
		wait.Go(func() {
			for range 100 {
				requests.Inc("GET", "200")
			}
		})
	}
	wait.Wait()
	r.Counter("http_requests_total", "again", "method", "status").Inc("POST", "a\"b\\\n")
	h := r.Histogram("took_seconds", "Time", []float64{0.1, 1}, "route")
	for _, v := range []float64{0.1, 0.5, 3} {
		h.Observe(v, "/posts/:id")
	}
	r.Gauge("size", "Size").Set(1.5)
	r.GaugeFunc("pool", "Pool", []string{"state"}, func(set func(float64, ...string)) { set(2, "idle") })
	want := `# HELP http_requests_total HTTP requests
# TYPE http_requests_total counter
http_requests_total{method="GET",status="200"} 1000
http_requests_total{method="POST",status="a\"b\\\n"} 1
# HELP took_seconds Time
# TYPE took_seconds histogram
took_seconds_bucket{route="/posts/:id",le="0.1"} 1
took_seconds_bucket{route="/posts/:id",le="1"} 2
took_seconds_bucket{route="/posts/:id",le="+Inf"} 3
took_seconds_sum{route="/posts/:id"} 3.6
took_seconds_count{route="/posts/:id"} 3
# HELP size Size
# TYPE size gauge
size 1.5
# HELP pool Pool
# TYPE pool gauge
pool{state="idle"} 2
`
	if got := r.Render(); got != want {
		t.Errorf("got\n%s\nwant\n%s", got, want)
	}
	defer func() {
		if recover() == nil {
			t.Error("a name for two kinds should panic")
		}
	}()
	r.Gauge("http_requests_total", "")
}
